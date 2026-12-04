const mongoose = require("mongoose");

class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const badRequest = (msg, details) => new ApiError(400, msg, details);
const forbidden = (msg = "You are not allowed to perform this action") => new ApiError(403, msg);
const notFound = (what = "Resource") => new ApiError(404, `${what} not found`);
const conflict = (msg, details) => new ApiError(409, msg, details);

// Money / quantities: round half-away-from-zero to 2 decimals without float drift.
const round2 = (n) => {
  const v = Number(n) || 0;
  return Math.sign(v) * Math.round((Math.abs(v) + Number.EPSILON) * 100) / 100;
};
const sum = (arr, fn = (x) => x) => round2(arr.reduce((t, x) => t + (Number(fn(x)) || 0), 0));

// Straight-line distance. Used only as an *estimate*; managers may override with road distance.
const haversineKm = (a, b) => {
  if (!a || !b || a.latitude == null || b.latitude == null) return null;
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return round2(2 * R * Math.asin(Math.sqrt(h)));
};

// Runs fn inside a MongoDB transaction when the deployment supports it (replica set / Atlas).
// On a standalone mongod it falls back to running without a session so dev setups still work.
let transactionsSupported = null;
const withTransaction = async (fn) => {
  if (transactionsSupported === false) return fn(null);
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    transactionsSupported = true;
    return result;
  } catch (err) {
    const unsupported =
      err && (err.code === 20 || /Transaction numbers are only allowed|replica set/i.test(err.message));
    if (unsupported) {
      transactionsSupported = false;
      console.warn("⚠️  MongoDB transactions unavailable (standalone server). Running without transactions.");
      return fn(null);
    }
    throw err;
  } finally {
    await session.endSession();
  }
};

// Human-readable sequential IDs, e.g. ORD-20261115-0007. Atomic via the counters collection.
const nextNumber = async (prefix, session) => {
  const Counter = mongoose.model("TransportCounter");
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const key = `${prefix}-${day}`;
  const c = await Counter.findOneAndUpdate(
    { _id: key },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after", session: session || undefined }
  );
  return `${key}-${String(c.seq).padStart(4, "0")}`;
};

const paginate = (query, { sortable = ["createdAt"], defaultSort = "-createdAt" } = {}) => {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
  let sort = String(query.sort || defaultSort);
  const field = sort.replace(/^-/, "");
  if (!sortable.includes(field)) sort = defaultSort;
  return { page, limit, skip: (page - 1) * limit, sort };
};

const pageResult = (items, total, { page, limit }) => ({
  success: true,
  data: items,
  pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
});

// ---- input validation ----
const num = (value, field, { min = 0, max = Number.MAX_SAFE_INTEGER, required = true, allowZero = true } = {}) => {
  if (value === undefined || value === null || value === "") {
    if (required) throw badRequest(`${field} is required`, { field });
    return undefined;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw badRequest(`${field} must be a number`, { field });
  if (n < min || n > max) throw badRequest(`${field} must be between ${min} and ${max}`, { field });
  if (!allowZero && n === 0) throw badRequest(`${field} must be greater than 0`, { field });
  return round2(n);
};

const str = (value, field, { required = true, max = 1000, oneOf } = {}) => {
  if (value === undefined || value === null || String(value).trim() === "") {
    if (required) throw badRequest(`${field} is required`, { field });
    return undefined;
  }
  const s = String(value).trim();
  if (s.length > max) throw badRequest(`${field} is too long (max ${max})`, { field });
  if (oneOf && !oneOf.includes(s)) throw badRequest(`${field} must be one of: ${oneOf.join(", ")}`, { field });
  return s;
};

const date = (value, field, { required = true } = {}) => {
  if (!value) {
    if (required) throw badRequest(`${field} is required`, { field });
    return undefined;
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw badRequest(`${field} must be a valid date`, { field });
  return d;
};

const objectId = (value, field, { required = true } = {}) => {
  if (!value) {
    if (required) throw badRequest(`${field} is required`, { field });
    return undefined;
  }
  if (!mongoose.isValidObjectId(value)) throw badRequest(`${field} is not a valid id`, { field });
  return String(value);
};

const geo = (value, field, { required = false } = {}) => {
  if (!value || value.latitude == null || value.longitude == null) {
    if (required) throw badRequest(`${field} latitude/longitude are required`, { field });
    return undefined;
  }
  return {
    latitude: num(value.latitude, `${field}.latitude`, { min: -90, max: 90 }),
    longitude: num(value.longitude, `${field}.longitude`, { min: -180, max: 180 }),
  };
};

// multipart/form-data sends JSON blocks as strings
const parseJson = (value, field) => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw badRequest(`${field} must be valid JSON`, { field });
  }
};

const photoPaths = (req) => (req.files || []).map((f) => `/uploads/transport/${f.filename}`);

const idempotencyKey = (req) => {
  const k = req.get("Idempotency-Key");
  if (!k) return undefined;
  if (k.length > 100) throw badRequest("Idempotency-Key is too long");
  return `${req.user._id}:${k}`;
};

module.exports = {
  ApiError,
  badRequest,
  forbidden,
  notFound,
  conflict,
  round2,
  sum,
  haversineKm,
  withTransaction,
  nextNumber,
  paginate,
  pageResult,
  num,
  str,
  date,
  objectId,
  geo,
  parseJson,
  photoPaths,
  idempotencyKey,
};
