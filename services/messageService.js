// Core of the boat messaging feature: create + deliver messages, presence, WhatsApp fallback.
const Message = require("../models/Message");
const Boat = require("../models/Boat");
const User = require("../models/User");

let ioRef = null;
const online = new Map(); // userId -> open socket count
const lastSeen = new Map(); // userId -> Date
const lastWhatsApp = new Map(); // recipientId -> timestamp (throttle)

const OFFLINE_BEFORE_WHATSAPP_MS = 10 * 60 * 1000; // normal messages: recipient away for 10+ minutes
const WHATSAPP_THROTTLE_MS = 10 * 60 * 1000; // at most one fallback per recipient per 10 minutes
const IMPORTANT_THROTTLE_MS = 2 * 60 * 1000;
const DELETE_WINDOW_MS = 5 * 60 * 1000;

const setIo = (io) => {
  ioRef = io;
};
const isOnline = (userId) => (online.get(String(userId)) || 0) > 0;
const getLastSeen = (userId) => lastSeen.get(String(userId)) || null;

// Socket presence + delivery acknowledgements. Called from server.js for every connection.
const attachMessageSocket = (io, socket) => {
  const uid = socket.data.userId;
  if (!uid) return;
  online.set(uid, (online.get(uid) || 0) + 1);
  lastSeen.set(uid, new Date());

  socket.on("message:delivered", async ({ ids } = {}) => {
    if (!Array.isArray(ids) || !ids.length) return;
    try {
      const msgs = await Message.find({ _id: { $in: ids.slice(0, 100) }, deliveredAt: null }).select("sender owner driver recipient boat").lean();
      const mine = msgs.filter((m) => isRecipient(m, uid));
      if (!mine.length) return;
      const at = new Date();
      await Message.updateMany({ _id: { $in: mine.map((m) => m._id) } }, { deliveredAt: at });
      mine.forEach((m) => m.sender && emitTo([m.sender], "message:status", { ids: [String(m._id)], deliveredAt: at }));
    } catch {
      /* ignore */
    }
  });

  socket.on("disconnect", () => {
    const n = (online.get(uid) || 1) - 1;
    if (n <= 0) online.delete(uid);
    else online.set(uid, n);
    lastSeen.set(uid, new Date());
  });
};

const emitTo = (userIds, event, payload) => {
  if (!ioRef) return;
  [...new Set(userIds.filter(Boolean).map(String))].forEach((id) => ioRef.to(`user:${id}`).emit(event, payload));
};

// Who is in a message's conversation (group messages carry their member list).
const participants = (m) => [...new Set((m.members?.length ? m.members : [m.owner, m.driver, m.recipient]).filter(Boolean).map((x) => String(x._id || x)))];
const audience = (m) => [...new Set([...participants(m), m.sender && String(m.sender._id || m.sender)].filter(Boolean))];
const isRecipient = (m, userId) => participants(m).includes(String(userId)) && String(m.sender || "") !== String(userId);
const recipientsOf = (m) => participants(m).filter((id) => id !== String(m.sender || ""));

const canDelete = (m, userId, now = Date.now()) =>
  !!m.sender && String(m.sender) === String(userId) && !m.deletedAt && now - new Date(m.createdAt).getTime() <= DELETE_WINDOW_MS;

const preview = (m) => {
  if (m.deletedAt) return "Message deleted";
  switch (m.kind) {
    case "photo": return "📷 Photo";
    case "voice": return "🎤 Voice note";
    case "location": return `📍 Location${m.location?.placeName ? `: ${m.location.placeName}` : ""}`;
    case "catch": return `🐟 Catch: ${m.catch?.fishName} ${m.catch?.quantityKg} kg`;
    case "sos": return `🆘 SOS${m.text ? `: ${m.text}` : ""}`;
    default: return m.text || "";
  }
};

// WhatsApp fallback when the recipient isn't using the dashboard (feature: offline delivery).
const shouldWhatsApp = (m, recipientId, now = Date.now()) => {
  if (m.kind === "sos") return false; // SOS already goes out through the emergency alert service
  if (isOnline(recipientId)) return false;
  const last = lastWhatsApp.get(String(recipientId)) || 0;
  if (m.important) return now - last >= IMPORTANT_THROTTLE_MS;
  const seen = getLastSeen(recipientId);
  const away = !seen || now - seen.getTime() >= OFFLINE_BEFORE_WHATSAPP_MS;
  return away && now - last >= WHATSAPP_THROTTLE_MS;
};

const whatsappFallback = async (m, senderName) => {
  let sendWhatsAppText;
  try {
    ({ sendWhatsAppText } = require("./whatsappService"));
  } catch {
    return;
  }
  const { getSettings } = require("./userSettingsService");
  const candidates = recipientsOf(m).filter((id) => shouldWhatsApp(m, id));
  const targets = [];
  for (const id of candidates) {
    const s = await getSettings(id);
    if (!s.messages.whatsappFallback) continue;
    if (m.meta?.key === "weather" && !s.alerts.severeWeather) continue;
    targets.push(id);
  }
  if (!targets.length) return;
  const users = await User.find({ _id: { $in: targets } }).select("phone").lean();
  for (const u of users) {
    if (!u.phone) continue;
    try {
      lastWhatsApp.set(String(u._id), Date.now());
      await sendWhatsAppText(u.phone, `📩 Deewaraya — ${senderName}:\n${preview(m)}\n\nOpen the Deewaraya dashboard to reply.`);
      await Message.updateOne({ _id: m._id }, { sentViaWhatsApp: true });
    } catch (err) {
      console.warn("Message WhatsApp fallback failed:", err.message);
    }
  }
};

const populate = (q) => q.populate("sender", "name role profilePicture");

// Creates, delivers (socket) and, if needed, forwards (WhatsApp) a message.
const createMessage = async (data) => {
  let doc;
  try {
    doc = await Message.create(data);
  } catch (err) {
    // Same clientId resent by the offline queue -> return the original instead of duplicating.
    if (err.code === 11000 && data.clientId) {
      doc = await Message.findOne({ sender: data.sender, clientId: data.clientId });
      if (doc) return { message: await populate(Message.findById(doc._id)).lean(), duplicate: true };
    }
    throw err;
  }
  const recips = recipientsOf(doc);
  if (recips.some(isOnline)) {
    doc.deliveredAt = new Date();
    await doc.save();
  }
  const message = await populate(Message.findById(doc._id)).lean();
  emitTo([...recips, doc.sender], "message:new", message);
  const senderName = message.sender?.name || (doc.senderRole === "admin" ? "Deewaraya Admin" : "Deewaraya");
  whatsappFallback(doc, senderName).catch(() => {});
  return { message };
};

// Automatic message in a boat's thread (trip started/ended, weather, safe).
const postSystemMessage = async (boatOrId, text, { important = false, kind = "system", meta = null } = {}) => {
  try {
    const boat = boatOrId && boatOrId.owner ? boatOrId : await Boat.findById(boatOrId).select("owner driver").lean();
    if (!boat) return null;
    const { message } = await createMessage({ boat: boat._id, owner: boat.owner?._id || boat.owner, driver: boat.driver?._id || boat.driver || null, senderRole: "system", kind, text, important, meta });
    return message;
  } catch (err) {
    console.warn("System message failed:", err.message);
    return null;
  }
};

const postAdminMessage = async (userId, text) => {
  try {
    const { message } = await createMessage({ recipient: userId, senderRole: "admin", kind: "admin", text, important: true });
    return message;
  } catch (err) {
    console.warn("Admin inbox message failed:", err.message);
    return null;
  }
};

module.exports = {
  setIo,
  attachMessageSocket,
  emitTo,
  audience,
  participants,
  isOnline,
  getLastSeen,
  isRecipient,
  recipientsOf,
  canDelete,
  preview,
  shouldWhatsApp,
  createMessage,
  postSystemMessage,
  postAdminMessage,
  DELETE_WINDOW_MS,
  _test: { online, lastSeen, lastWhatsApp },
};
