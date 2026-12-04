// Boat messages API: owner <-> driver chat per boat, owner group chat with all drivers,
// broadcasts, system/admin messages, reactions, scheduled messages, boat files and export.
const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const Message = require("../models/Message");
const ScheduledMessage = require("../models/ScheduledMessage");
const BoatFile = require("../models/BoatFile");
const Boat = require("../models/Boat");
const User = require("../models/User");
const DailyFinance = require("../models/Finance");
const svc = require("../services/messageService");

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const isId = (v) => mongoose.isValidObjectId(v);
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const POP = { path: "sender", select: "name role profilePicture" };
const REACTIONS = ["👍", "✅", "❤️", "😂", "😮", "🙏"];

const removeUpload = (file) => {
  if (file) fs.promises.unlink(file.path).catch(() => {});
};

const loadBoatFor = async (user, boatId) => {
  if (!isId(boatId)) return null;
  const q = user.role === "owner" ? { _id: boatId, owner: user._id } : { _id: boatId, driver: user._id };
  return Boat.findOne(q).populate("owner", "name phone profilePicture").populate("driver", "name phone profilePicture");
};

// Who may see what in a boat thread.
const boatFilter = (user, boatId) => ({ boat: boatId, ...(user.role === "owner" ? { owner: user._id } : { driver: user._id }) });

/**
 * Resolves a thread id into: what the user may read (filter) and what new messages carry (base).
 *   "admin"            -> admin inbox (read-only)
 *   "group:<ownerId>"  -> owner + all drivers of the owner's boats
 *   "<boatId>"         -> owner <-> driver of that boat
 */
const resolveThread = async (me, threadId) => {
  threadId = String(threadId || "");
  if (threadId === "admin") return { type: "admin", filter: { recipient: me._id }, base: null };

  if (threadId.startsWith("group:")) {
    const ownerId = threadId.slice(6);
    if (!isId(ownerId)) return null;
    const allowed = me.role === "owner" ? String(me._id) === ownerId : await Boat.exists({ owner: ownerId, driver: me._id });
    if (!allowed) return null;
    const boats = await Boat.find({ owner: ownerId, driver: { $ne: null } }).select("driver").populate("driver", "name phone profilePicture").lean();
    const drivers = [...new Map(boats.filter((b) => b.driver).map((b) => [String(b.driver._id), b.driver])).values()];
    const owner = await User.findById(ownerId).select("name phone profilePicture").lean();
    return {
      type: "group",
      ownerId,
      owner,
      drivers,
      filter: { group: ownerId, members: me._id },
      base: drivers.length ? { group: ownerId, owner: ownerId, members: [ownerId, ...drivers.map((d) => d._id)] } : null,
    };
  }

  const boat = await loadBoatFor(me, threadId);
  if (!boat) return null;
  return {
    type: "boat",
    boat,
    filter: boatFilter(me, boat._id),
    base: boat.driver ? { boat: boat._id, owner: boat.owner._id, driver: boat.driver._id } : null,
  };
};

const person = (u) => (u ? { _id: u._id, name: u.name, phone: u.phone, profilePicture: u.profilePicture, online: svc.isOnline(u._id), lastSeen: svc.getLastSeen(u._id) } : null);

// Hide content of deleted messages.
const clean = (m) => (m.deletedAt ? { ...m, text: "", attachment: {}, location: {}, catch: {}, reactions: [] } : m);

const summarize = async (me, filter) => {
  const [lastMessage, unread] = await Promise.all([
    Message.findOne(filter).sort({ createdAt: -1 }).populate(POP).lean(),
    Message.countDocuments({ ...filter, sender: { $ne: me._id }, readBy: { $ne: me._id }, deletedAt: null }),
  ]);
  return { lastMessage: lastMessage ? { ...clean(lastMessage), preview: svc.preview(lastMessage) } : null, unread };
};

// ---------- threads ----------
exports.listThreads = async (req, res) => {
  const me = req.user;
  const boats =
    me.role === "owner"
      ? await Boat.find({ owner: me._id }).select("boatName registrationNumber imageUrl driver").populate("driver", "name phone profilePicture").lean()
      : await Boat.find({ driver: me._id }).select("boatName registrationNumber imageUrl owner").populate("owner", "name phone profilePicture").lean();

  const threads = await Promise.all(
    boats.map(async (b) => ({
      id: String(b._id),
      type: "boat",
      boat: { _id: b._id, boatName: b.boatName, registrationNumber: b.registrationNumber, imageUrl: b.imageUrl },
      counterpart: person(me.role === "owner" ? b.driver : b.owner),
      ...(await summarize(me, boatFilter(me, b._id))),
    }))
  );

  // Group chats: an owner's group (if any boat has a driver), or each owner a driver works for.
  const groupOwners =
    me.role === "owner"
      ? boats.some((b) => b.driver) ? [{ _id: me._id, name: me.name }] : []
      : [...new Map(boats.filter((b) => b.owner).map((b) => [String(b.owner._id), b.owner])).values()];
  for (const o of groupOwners) {
    const members = me.role === "owner" ? new Set(boats.filter((b) => b.driver).map((b) => String(b.driver._id))).size + 1 : null;
    threads.push({
      id: `group:${o._id}`,
      type: "group",
      boat: null,
      counterpart: { name: me.role === "owner" ? "All drivers" : `${o.name} · group`, ownerName: o.name, members, online: false },
      ...(await summarize(me, { group: o._id, members: me._id })),
    });
  }

  const admin = await summarize(me, { recipient: me._id });
  if (admin.lastMessage) threads.push({ id: "admin", type: "admin", boat: null, counterpart: { name: "Deewaraya Admin", online: false }, ...admin });

  threads.sort((a, b) => new Date(b.lastMessage?.createdAt || 0) - new Date(a.lastMessage?.createdAt || 0));
  res.json({ success: true, data: threads });
};

exports.listMessages = async (req, res) => {
  const me = req.user;
  const ctx = await resolveThread(me, req.params.threadId);
  if (!ctx) return fail(res, 404, "Conversation not found");

  const filter = { ...ctx.filter };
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
    filter.createdAt = { ...(filter.createdAt || {}), $gte: start, $lt: new Date(start.getTime() + 86400000) };
  }

  const items = await Message.find(filter).sort({ createdAt: -1 }).limit(limit + 1).populate(POP).lean();
  const hasMore = items.length > limit;
  const page = items.slice(0, limit).reverse();

  // Messages fetched by a recipient count as delivered.
  const undelivered = page.filter((m) => !m.deliveredAt && svc.isRecipient(m, me._id));
  if (undelivered.length) {
    const at = new Date();
    await Message.updateMany({ _id: { $in: undelivered.map((m) => m._id) } }, { deliveredAt: at });
    undelivered.forEach((m) => {
      m.deliveredAt = at;
      if (m.sender) svc.emitTo([m.sender._id || m.sender], "message:status", { ids: [String(m._id)], deliveredAt: at });
    });
  }
  const pinned = ctx.type === "admin" ? [] : await Message.find({ ...ctx.filter, pinned: true, deletedAt: null }).sort({ pinnedAt: -1 }).limit(5).populate(POP).lean();
  const info = ctx.type === "group" ? { owner: ctx.owner, drivers: ctx.drivers.map(person) } : null;
  res.json({ success: true, data: page.map(clean), pinned: pinned.map(clean), hasMore, info });
};

// ---------- send ----------
const buildContent = (me, kind, b, file, ctxType) => {
  const data = { kind, text: String(b.text || "").trim().slice(0, 2000) };
  if (kind === "text" || kind === "quick") {
    if (!data.text) return { error: "Message is empty" };
    if (kind === "quick") data.quickKey = String(b.quickKey || "").slice(0, 40) || null;
  } else if (kind === "location") {
    const lat = Number(b.latitude);
    const lng = Number(b.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { error: "A valid location is required" };
    data.location = { latitude: lat, longitude: lng, placeName: String(b.placeName || "").slice(0, 200) };
  } else if (kind === "photo" || kind === "voice") {
    if (!file) return { error: kind === "photo" ? "Choose a photo" : "Record a voice note" };
    if ((kind === "voice") !== file.mimetype.startsWith("audio/")) return { error: "File type doesn't match the message type" };
    // For voice notes, `text` holds the speech-to-text transcript (if the browser produced one).
    data.attachment = { url: `/uploads/messages/${file.filename}`, mimeType: file.mimetype, durationSec: kind === "voice" ? Math.min(600, Math.max(0, Number(b.durationSec) || 0)) : null };
  } else if (kind === "catch") {
    if (me.role !== "driver" || ctxType !== "boat") return { error: "Catch reports are sent by the driver in the boat chat", status: 403 };
    const qty = Number(b.quantityKg);
    const fishName = String(b.fishName || "").trim().slice(0, 100);
    if (!fishName || !Number.isFinite(qty) || qty <= 0 || qty > 100000) return { error: "Enter the fish type and a quantity in kg" };
    data.catch = { fishName, quantityKg: Math.round(qty * 100) / 100 };
  } else {
    return { error: "Unsupported message type" };
  }
  return { data };
};

exports.sendMessage = async (req, res) => {
  const me = req.user;
  const ctx = await resolveThread(me, req.params.threadId);
  if (!ctx || ctx.type === "admin") {
    removeUpload(req.file);
    return fail(res, ctx ? 403 : 404, ctx ? "You can't reply to admin messages here" : "Conversation not found");
  }
  if (!ctx.base) {
    removeUpload(req.file);
    return fail(res, 409, ctx.type === "group" ? "None of the boats has a driver yet." : "This boat has no driver assigned yet.");
  }
  const b = req.body || {};
  const built = buildContent(me, String(b.kind || "text"), b, req.file, ctx.type);
  if (built.error) {
    removeUpload(req.file);
    return fail(res, built.status || 400, built.error);
  }
  const { message, duplicate } = await svc.createMessage({
    ...ctx.base,
    ...built.data,
    sender: me._id,
    senderRole: me.role === "owner" ? "owner" : "driver",
    clientId: b.clientId ? String(b.clientId).slice(0, 80) : undefined,
    readBy: [me._id],
  });
  res.status(duplicate ? 200 : 201).json({ success: true, data: message, duplicate: !!duplicate });
};

// ---------- read / pin / delete / react ----------
exports.markRead = async (req, res) => {
  const me = req.user;
  const ctx = await resolveThread(me, req.params.threadId);
  if (!ctx) return fail(res, 404, "Conversation not found");
  const unread = await Message.find({ ...ctx.filter, sender: { $ne: me._id }, readBy: { $ne: me._id } }).select("_id sender readAt").lean();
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

const loadVisibleMessage = async (req) => {
  if (!isId(req.params.id)) return null;
  const m = await Message.findById(req.params.id);
  if (!m) return null;
  return svc.audience(m).includes(String(req.user._id)) ? m : null;
};

const sendUpdate = async (m) => {
  const out = clean(await Message.findById(m._id).populate(POP).lean());
  svc.emitTo(svc.audience(m), "message:updated", out);
  return out;
};

exports.togglePin = async (req, res) => {
  const m = await loadVisibleMessage(req);
  if (!m || !(m.boat || m.group)) return fail(res, 404, "Message not found");
  if (m.deletedAt) return fail(res, 409, "Deleted messages can't be pinned");
  m.pinned = !m.pinned;
  m.pinnedAt = m.pinned ? new Date() : null;
  await m.save();
  res.json({ success: true, data: await sendUpdate(m) });
};

exports.deleteMessage = async (req, res) => {
  const m = await loadVisibleMessage(req);
  if (!m) return fail(res, 404, "Message not found");
  if (!svc.canDelete(m, req.user._id)) return fail(res, 403, "You can only delete your own messages within 5 minutes of sending");
  m.deletedAt = new Date();
  m.pinned = false;
  if (m.attachment?.url) fs.promises.unlink(path.join(__dirname, "..", m.attachment.url)).catch(() => {});
  await m.save();
  res.json({ success: true, data: await sendUpdate(m) });
};

// Toggle my reaction (one emoji per person; picking a different one replaces it).
exports.react = async (req, res) => {
  const emoji = String(req.body?.emoji || "");
  if (!REACTIONS.includes(emoji)) return fail(res, 400, "Unsupported reaction");
  const m = await loadVisibleMessage(req);
  if (!m || m.deletedAt || m.senderRole === "system") return fail(res, 404, "Message not found");
  const uid = String(req.user._id);
  const list = (m.reactions || []).filter((r) => String(r.user) !== uid);
  const had = (m.reactions || []).some((r) => String(r.user) === uid && r.emoji === emoji);
  m.reactions = had ? list : [...list, { user: req.user._id, emoji }];
  await m.save();
  res.json({ success: true, data: await sendUpdate(m) });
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
  const m = await loadVisibleMessage(req);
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
  const me = req.user._id;
  const docs = await Message.find({ _id: { $in: ids }, deletedAt: null, $or: [{ owner: me }, { driver: me }, { recipient: me }, { members: me }] })
    .select("text translations kind quickKey meta")
    .lean();
  const out = {};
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
  const m = await loadVisibleMessage(req);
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
  res.json({ success: true, data: await sendUpdate(m), financeId: record._id });
};

// ---------- owner broadcast to all of their drivers (one copy per boat chat) ----------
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
    $or: [side, { recipient: me._id }, { members: me._id }],
    sender: { $ne: me._id },
    readBy: { $ne: me._id },
    deletedAt: null,
  });
  res.json({ success: true, count });
};

// ---------- export (data for the printable PDF) ----------
exports.exportThread = async (req, res) => {
  const me = req.user;
  const ctx = await resolveThread(me, req.params.threadId);
  if (!ctx) return fail(res, 404, "Conversation not found");
  const filter = { ...ctx.filter };
  const range = {};
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "")) range.$gte = new Date(`${req.query.from}T00:00:00`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "")) range.$lt = new Date(new Date(`${req.query.to}T00:00:00`).getTime() + 86400000);
  if (Object.keys(range).length) filter.createdAt = range;
  const items = await Message.find(filter).sort({ createdAt: 1 }).limit(5000).populate(POP).lean();
  const title =
    ctx.type === "boat"
      ? `${ctx.boat.boatName} (${ctx.boat.registrationNumber}) — ${ctx.boat.owner?.name || ""} & ${ctx.boat.driver?.name || "no driver"}`
      : ctx.type === "group"
        ? `${ctx.owner?.name || ""} — group with all drivers`
        : "Deewaraya Admin messages";
  res.json({ success: true, data: items.map(clean), title, exportedBy: me.name, exportedAt: new Date(), truncated: items.length === 5000 });
};

// ---------- scheduled messages ----------
exports.scheduleMessage = async (req, res) => {
  const me = req.user;
  const ctx = await resolveThread(me, req.params.threadId);
  if (!ctx || ctx.type === "admin") return fail(res, 404, "Conversation not found");
  const b = req.body || {};
  const text = String(b.text || "").trim().slice(0, 2000);
  if (!text) return fail(res, 400, "Message is empty");
  const when = new Date(b.scheduledFor);
  if (Number.isNaN(when.getTime())) return fail(res, 400, "Choose a date and time");
  if (when.getTime() < Date.now() + 60 * 1000) return fail(res, 400, "Choose a time at least 1 minute from now");
  if (when.getTime() > Date.now() + 30 * 86400000) return fail(res, 400, "You can schedule up to 30 days ahead");
  const pending = await ScheduledMessage.countDocuments({ sender: me._id, status: "scheduled" });
  if (pending >= 50) return fail(res, 409, "You have too many scheduled messages");
  const s = await ScheduledMessage.create({ sender: me._id, threadId: req.params.threadId, text, quickKey: b.quickKey || null, kind: b.quickKey ? "quick" : "text", scheduledFor: when });
  res.status(201).json({ success: true, data: s });
};

exports.listScheduled = async (req, res) => {
  const items = await ScheduledMessage.find({ sender: req.user._id, threadId: req.params.threadId, status: "scheduled" }).sort({ scheduledFor: 1 }).lean();
  res.json({ success: true, data: items });
};

exports.cancelScheduled = async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 404, "Scheduled message not found");
  const s = await ScheduledMessage.findOneAndUpdate({ _id: req.params.id, sender: req.user._id, status: "scheduled" }, { status: "cancelled" }, { returnDocument: "after" });
  if (!s) return fail(res, 404, "Scheduled message not found");
  res.json({ success: true, data: s });
};

// Called by jobs/scheduledMessageJob.js
exports.deliverScheduled = async (s) => {
  const me = await User.findById(s.sender);
  const ctx = me && (await resolveThread(me, s.threadId));
  if (!ctx || !ctx.base) throw new Error("Conversation is no longer available");
  const { message } = await svc.createMessage({
    ...ctx.base,
    kind: s.kind,
    text: s.text,
    quickKey: s.quickKey,
    sender: me._id,
    senderRole: me.role === "owner" ? "owner" : "driver",
    clientId: `sched-${s._id}`,
    readBy: [me._id],
  });
  return message;
};

// ---------- boat files (licences, permits, documents) ----------
const FILE_CATEGORIES = ["licence", "permit", "insurance", "boat_document", "other"];

const boatForFiles = async (me, threadId) => {
  const ctx = await resolveThread(me, threadId);
  return ctx?.type === "boat" ? ctx.boat : null;
};

exports.listFiles = async (req, res) => {
  const boat = await boatForFiles(req.user, req.params.threadId);
  if (!boat) return fail(res, 404, "Files are kept per boat chat");
  const files = await BoatFile.find({ boat: boat._id }).sort({ createdAt: -1 }).populate("uploadedBy", "name role").lean();
  res.json({ success: true, data: files });
};

exports.uploadFile = async (req, res) => {
  const me = req.user;
  const boat = await boatForFiles(me, req.params.threadId);
  if (!boat) {
    removeUpload(req.file);
    return fail(res, 404, "Files are kept per boat chat");
  }
  if (!req.file) return fail(res, 400, "Choose a file");
  const b = req.body || {};
  const name = String(b.name || req.file.originalname || "Document").trim().slice(0, 120);
  const category = FILE_CATEGORIES.includes(b.category) ? b.category : "other";
  const expiresAt = b.expiresAt && !Number.isNaN(new Date(b.expiresAt).getTime()) ? new Date(b.expiresAt) : null;
  const file = await BoatFile.create({
    boat: boat._id,
    owner: boat.owner._id,
    uploadedBy: me._id,
    name,
    category,
    expiresAt,
    url: `/uploads/boat-files/${req.file.filename}`,
    mimeType: req.file.mimetype,
    size: req.file.size,
  });
  if (boat.driver) {
    svc.postSystemMessage(boat, `📄 ${me.name} added "${name}" to Files.`, { meta: { key: "fileAdded", params: { name: me.name, file: name } } });
  }
  res.status(201).json({ success: true, data: await BoatFile.findById(file._id).populate("uploadedBy", "name role").lean() });
};

exports.deleteFile = async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 404, "File not found");
  const f = await BoatFile.findById(req.params.id);
  if (!f) return fail(res, 404, "File not found");
  const uid = String(req.user._id);
  if (String(f.uploadedBy) !== uid && String(f.owner) !== uid) return fail(res, 403, "Only the boat owner or the person who uploaded it can delete this file");
  await f.deleteOne();
  fs.promises.unlink(path.join(__dirname, "..", f.url)).catch(() => {});
  res.json({ success: true });
};

module.exports.REACTIONS = REACTIONS;
module.exports.resolveThread = resolveThread;
