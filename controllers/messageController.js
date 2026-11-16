// Boat messages API (owner <-> driver chat, broadcasts, system/admin messages).
const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const Message = require("../models/Message");
const Boat = require("../models/Boat");
const DailyFinance = require("../models/Finance");
const svc = require("../services/messageService");

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isId = (v) => mongoose.isValidObjectId(v);
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const POP = { path: "sender", select: "name role profilePicture" };

// Which messages a user may see in a thread.
const threadFilter = (user, threadId) => {
  if (threadId === "admin") return { recipient: user._id };
  const side = user.role === "owner" ? { owner: user._id } : { driver: user._id };
  return { boat: threadId, ...side };
};

const loadBoatFor = async (user, boatId) => {
  if (!isId(boatId)) return null;
  const q = user.role === "owner" ? { _id: boatId, owner: user._id } : { _id: boatId, driver: user._id };
  return Boat.findOne(q).populate("owner", "name phone profilePicture").populate("driver", "name phone profilePicture");
};

const removeUpload = (file) => {
  if (file) fs.promises.unlink(file.path).catch(() => {});
};

// ---------- threads ----------
exports.listThreads = async (req, res) => {
  const me = req.user;
  const boats =
    me.role === "owner"
      ? await Boat.find({ owner: me._id }).select("boatName registrationNumber imageUrl driver").populate("driver", "name phone profilePicture").lean()
      : await Boat.find({ driver: me._id }).select("boatName registrationNumber imageUrl owner").populate("owner", "name phone profilePicture").lean();

  const threads = await Promise.all(
    boats.map(async (b) => {
      const filter = threadFilter(me, String(b._id));
      const [lastMessage, unread] = await Promise.all([
        Message.findOne(filter).sort({ createdAt: -1 }).populate(POP).lean(),
        Message.countDocuments({ ...filter, sender: { $ne: me._id }, readBy: { $ne: me._id }, deletedAt: null }),
      ]);
      const other = me.role === "owner" ? b.driver : b.owner;
      return {
        id: String(b._id),
        type: "boat",
        boat: { _id: b._id, boatName: b.boatName, registrationNumber: b.registrationNumber, imageUrl: b.imageUrl },
        counterpart: other ? { _id: other._id, name: other.name, phone: other.phone, profilePicture: other.profilePicture, online: svc.isOnline(other._id), lastSeen: svc.getLastSeen(other._id) } : null,
        lastMessage: lastMessage ? { ...lastMessage, preview: svc.preview(lastMessage) } : null,
        unread,
      };
    })
  );

  const adminFilter = threadFilter(me, "admin");
  const adminLast = await Message.findOne(adminFilter).sort({ createdAt: -1 }).lean();
  if (adminLast) {
    threads.push({
      id: "admin",
      type: "admin",
      boat: null,
      counterpart: { name: "Deewaraya Admin", online: false },
      lastMessage: { ...adminLast, preview: svc.preview(adminLast) },
      unread: await Message.countDocuments({ ...adminFilter, readBy: { $ne: me._id } }),
    });
  }
  threads.sort((a, b) => new Date(b.lastMessage?.createdAt || 0) - new Date(a.lastMessage?.createdAt || 0));
  res.json({ success: true, data: threads });
};

exports.listMessages = async (req, res) => {
  const me = req.user;
  const { threadId } = req.params;
  if (threadId !== "admin" && !(await loadBoatFor(me, threadId))) return fail(res, 404, "Conversation not found");

  const filter = threadFilter(me, threadId);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 40));
  if (req.query.before) {
    const d = new Date(req.query.before);
    if (!Number.isNaN(d.getTime())) filter.createdAt = { $lt: d };
  }
  if (req.query.q) {
    const q = String(req.query.q).trim().slice(0, 100);
    if (q) {
      const rx = new RegExp(escapeRx(q), "i");
      filter.$or = [{ text: rx }, { "catch.fishName": rx }, { "location.placeName": rx }];
      filter.deletedAt = null;
    }
  }
  if (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)) {
    const start = new Date(`${req.query.date}T00:00:00`);
    const end = new Date(start.getTime() + 86400000);
    filter.createdAt = { ...(filter.createdAt || {}), $gte: start, $lt: end };
  }

  const items = await Message.find(filter).sort({ createdAt: -1 }).limit(limit + 1).populate(POP).lean();
  const hasMore = items.length > limit;
  const page = items.slice(0, limit).reverse();

  // Messages fetched by the recipient count as delivered.
  const undelivered = page.filter((m) => !m.deliveredAt && svc.isRecipient(m, me._id));
  if (undelivered.length) {
    const at = new Date();
    await Message.updateMany({ _id: { $in: undelivered.map((m) => m._id) } }, { deliveredAt: at });
    undelivered.forEach((m) => {
      m.deliveredAt = at;
      if (m.sender) svc.emitTo([m.sender._id || m.sender], "message:status", { ids: [String(m._id)], deliveredAt: at });
    });
  }
  const pinned = threadId === "admin" ? [] : await Message.find({ ...threadFilter(me, threadId), pinned: true, deletedAt: null }).sort({ pinnedAt: -1 }).limit(5).populate(POP).lean();
  res.json({ success: true, data: page.map(clean), pinned: pinned.map(clean), hasMore });
};

// Hide content of deleted messages.
const clean = (m) => (m.deletedAt ? { ...m, text: "", attachment: {}, location: {}, catch: {} } : m);

// ---------- send ----------
exports.sendMessage = async (req, res) => {
  const me = req.user;
  const boat = await loadBoatFor(me, req.params.threadId);
  if (!boat) {
    removeUpload(req.file);
    return fail(res, 404, "Conversation not found");
  }
  if (!boat.driver) {
    removeUpload(req.file);
    return fail(res, 409, "This boat has no driver assigned yet.");
  }
  const b = req.body || {};
  const kind = String(b.kind || "text");
  const data = {
    boat: boat._id,
    owner: boat.owner._id,
    driver: boat.driver._id,
    sender: me._id,
    senderRole: me.role === "owner" ? "owner" : "driver",
    kind,
    text: String(b.text || "").trim().slice(0, 2000),
    clientId: b.clientId ? String(b.clientId).slice(0, 80) : undefined,
    readBy: [me._id],
  };

  if (kind === "text" || kind === "quick") {
    if (!data.text) return fail(res, 400, "Message is empty");
    if (kind === "quick") data.quickKey = String(b.quickKey || "").slice(0, 40) || null;
  } else if (kind === "location") {
    const lat = Number(b.latitude);
    const lng = Number(b.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return fail(res, 400, "A valid location is required");
    data.location = { latitude: lat, longitude: lng, placeName: String(b.placeName || "").slice(0, 200) };
  } else if (kind === "photo" || kind === "voice") {
    if (!req.file) return fail(res, 400, kind === "photo" ? "Choose a photo" : "Record a voice note");
    const isAudio = req.file.mimetype.startsWith("audio/");
    if ((kind === "voice") !== isAudio) {
      removeUpload(req.file);
      return fail(res, 400, "File type doesn't match the message type");
    }
    data.attachment = { url: `/uploads/messages/${req.file.filename}`, mimeType: req.file.mimetype, durationSec: kind === "voice" ? Math.min(600, Math.max(0, Number(b.durationSec) || 0)) : null };
  } else if (kind === "catch") {
    if (me.role !== "driver") return fail(res, 403, "Only the driver sends catch reports");
    const qty = Number(b.quantityKg);
    const fishName = String(b.fishName || "").trim().slice(0, 100);
    if (!fishName || !Number.isFinite(qty) || qty <= 0 || qty > 100000) return fail(res, 400, "Enter the fish type and a quantity in kg");
    data.catch = { fishName, quantityKg: Math.round(qty * 100) / 100 };
  } else {
    removeUpload(req.file);
    return fail(res, 400, "Unsupported message type");
  }

  const { message, duplicate } = await svc.createMessage(data);
  res.status(duplicate ? 200 : 201).json({ success: true, data: message, duplicate: !!duplicate });
};

// ---------- read / pin / delete ----------
exports.markRead = async (req, res) => {
  const me = req.user;
  const { threadId } = req.params;
  if (threadId !== "admin" && !(await loadBoatFor(me, threadId))) return fail(res, 404, "Conversation not found");
  const filter = { ...threadFilter(me, threadId), sender: { $ne: me._id }, readBy: { $ne: me._id } };
  const unread = await Message.find(filter).select("_id sender readAt").lean();
  if (!unread.length) return res.json({ success: true, updated: 0 });
  const at = new Date();
  await Message.updateMany({ _id: { $in: unread.map((m) => m._id) } }, { $addToSet: { readBy: me._id } });
  const firstRead = unread.filter((m) => !m.readAt);
  if (firstRead.length) {
    const ids = firstRead.map((m) => m._id);
    await Message.updateMany({ _id: { $in: ids } }, { $set: { readAt: at } });
    await Message.updateMany({ _id: { $in: ids }, deliveredAt: null }, { $set: { deliveredAt: at } });
  }
  const bySender = new Map();
  firstRead.forEach((m) => m.sender && bySender.set(String(m.sender), [...(bySender.get(String(m.sender)) || []), String(m._id)]));
  bySender.forEach((ids, senderId) => svc.emitTo([senderId], "message:status", { ids, readAt: at, deliveredAt: at }));
  svc.emitTo([me._id], "message:unread-changed", {});
  res.json({ success: true, updated: unread.length });
};

const loadOwnMessage = async (req) => {
  if (!isId(req.params.id)) return null;
  const m = await Message.findById(req.params.id);
  if (!m) return null;
  const uid = String(req.user._id);
  const visible = [m.owner, m.driver, m.recipient].filter(Boolean).map(String).includes(uid);
  return visible ? m : null;
};

exports.togglePin = async (req, res) => {
  const m = await loadOwnMessage(req);
  if (!m || !m.boat) return fail(res, 404, "Message not found");
  if (m.deletedAt) return fail(res, 409, "Deleted messages can't be pinned");
  m.pinned = !m.pinned;
  m.pinnedAt = m.pinned ? new Date() : null;
  await m.save();
  const out = await Message.findById(m._id).populate(POP).lean();
  svc.emitTo([m.owner, m.driver], "message:updated", out);
  res.json({ success: true, data: out });
};

exports.deleteMessage = async (req, res) => {
  const m = await loadOwnMessage(req);
  if (!m) return fail(res, 404, "Message not found");
  if (!svc.canDelete(m, req.user._id)) return fail(res, 403, "You can only delete your own messages within 5 minutes of sending");
  m.deletedAt = new Date();
  m.pinned = false;
  if (m.attachment?.url) {
    fs.promises.unlink(path.join(__dirname, "..", m.attachment.url)).catch(() => {});
  }
  await m.save();
  const out = clean(await Message.findById(m._id).populate(POP).lean());
  svc.emitTo([m.owner, m.driver, m.recipient], "message:updated", out);
  res.json({ success: true, data: out });
};

// ---------- translate (English <-> Sinhala), cached on the message ----------
const SINHALA = /[඀-෿]/;
const alreadyIn = (text, to) => (to === "si" ? SINHALA.test(text) : !SINHALA.test(text));

const translateCached = async (m, to) => {
  const text = m.text || "";
  if (!text.trim() || alreadyIn(text, to)) return text;
  const cached = m.translations?.get ? m.translations.get(to) : m.translations?.[to];
  if (cached) return cached;
  const translate = require("google-translate-api-x");
  const r = await translate(text, { to, autoCorrect: false });
  await Message.updateOne({ _id: m._id }, { $set: { [`translations.${to}`]: r.text } });
  return r.text;
};

exports.translate = async (req, res) => {
  const m = await loadOwnMessage(req);
  if (!m || m.deletedAt) return fail(res, 404, "Message not found");
  const to = req.body?.to === "en" ? "en" : "si";
  if (!m.text) return fail(res, 400, "Nothing to translate");
  try {
    res.json({ success: true, data: { text: await translateCached(m, to), to } });
  } catch {
    fail(res, 502, "Translation is unavailable right now");
  }
};

// Translates many messages at once into the viewer's language (used automatically by the chat).
exports.translateBatch = async (req, res) => {
  const to = req.body?.to === "en" ? "en" : "si";
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter(isId).slice(0, 40);
  if (!ids.length) return res.json({ success: true, data: {} });
  const me = String(req.user._id);
  const docs = await Message.find({ _id: { $in: ids }, deletedAt: null, $or: [{ owner: me }, { driver: me }, { recipient: me }] })
    .select("text translations kind quickKey meta")
    .lean();
  const out = {};
  // A few at a time to stay friendly with the translation service.
  for (let i = 0; i < docs.length; i += 5) {
    await Promise.all(
      docs.slice(i, i + 5).map(async (m) => {
        if (m.meta?.key || (m.kind === "quick" && m.quickKey) || !m.text) return;
        try {
          out[String(m._id)] = await translateCached(m, to);
        } catch {
          /* leave untranslated */
        }
      })
    );
  }
  res.json({ success: true, data: out, to });
};

// ---------- catch report -> owner's daily finance ----------
exports.addCatchToFinance = async (req, res) => {
  const me = req.user;
  if (me.role !== "owner") return fail(res, 403, "Only the boat owner can add catch to finance");
  const m = await loadOwnMessage(req);
  if (!m || m.kind !== "catch" || m.deletedAt) return fail(res, 404, "Catch report not found");
  if (m.catch.financeRecord) return fail(res, 409, "This catch is already in your daily finance");
  const price = Number(req.body?.pricePerKg);
  if (!Number.isFinite(price) || price < 0 || price > 1000000) return fail(res, 400, "Enter the price per kg");

  const day = new Date(m.createdAt);
  day.setHours(0, 0, 0, 0);
  const next = new Date(day.getTime() + 86400000);
  let record = await DailyFinance.findOne({ ownerId: me._id, boatId: m.boat, date: { $gte: day, $lt: next } });
  const entry = { fishName: m.catch.fishName, quantity: m.catch.quantityKg, unit: "kg", pricePerUnit: price };
  if (record) record.fishEntries.push(entry);
  else record = new DailyFinance({ ownerId: me._id, boatId: m.boat, date: day, fishEntries: [entry], expenses: [] });
  await record.save();

  m.catch.financeRecord = record._id;
  await m.save();
  const out = await Message.findById(m._id).populate(POP).lean();
  svc.emitTo([m.owner, m.driver], "message:updated", out);
  res.json({ success: true, data: out, financeId: record._id });
};

// ---------- owner broadcast to all of their drivers ----------
exports.broadcast = async (req, res) => {
  const me = req.user;
  if (me.role !== "owner") return fail(res, 403, "Only boat owners can broadcast");
  const text = String(req.body?.text || "").trim().slice(0, 2000);
  if (!text) return fail(res, 400, "Message is empty");
  const boats = await Boat.find({ owner: me._id, driver: { $ne: null } }).select("owner driver").lean();
  if (!boats.length) return fail(res, 409, "None of your boats has a driver assigned");
  const sent = [];
  for (const b of boats) {
    const { message } = await svc.createMessage({ boat: b._id, owner: b.owner, driver: b.driver, sender: me._id, senderRole: "owner", kind: "broadcast", text, important: true, readBy: [me._id] });
    sent.push(message);
  }
  res.status(201).json({ success: true, data: sent, count: sent.length });
};

exports.unreadCount = async (req, res) => {
  const me = req.user;
  const side = me.role === "owner" ? { owner: me._id } : { driver: me._id };
  const count = await Message.countDocuments({
    $or: [side, { recipient: me._id }],
    sender: { $ne: me._id },
    readBy: { $ne: me._id },
    deletedAt: null,
  });
  res.json({ success: true, count });
};
