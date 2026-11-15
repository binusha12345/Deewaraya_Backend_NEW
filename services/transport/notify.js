// Transport notifications: stored in MongoDB, emitted live over Socket.IO (room `user:<id>`),
// and sent as Expo push notifications to any device tokens the mobile apps have registered.
const axios = require("axios");
const User = require("../../models/User");
const { TransportNotification, DeviceToken } = require("../../models/transport");

let ioRef = null;
const setIo = (io) => {
  ioRef = io;
};

const sendExpoPush = async (tokens, { title, message, data }) => {
  const expoTokens = tokens.filter((t) => /^Expo(nent)?PushToken\[/.test(t));
  if (!expoTokens.length) return;
  try {
    await axios.post(
      "https://exp.host/--/api/v2/push/send",
      expoTokens.map((to) => ({ to, title, body: message, data, sound: "default" })),
      { timeout: 8000, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.warn("Push notification failed:", err.message);
  }
};

// recipients: array of user ids, or { role: "transport_manager" }
const notify = async (recipients, { type, title, message, data = {} }) => {
  try {
    let ids = recipients;
    if (recipients && !Array.isArray(recipients) && recipients.role) {
      ids = (await User.find({ role: recipients.role }).select("_id").lean()).map((u) => u._id);
    }
    ids = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!ids.length) return;

    const docs = await TransportNotification.insertMany(
      ids.map((recipient) => ({ recipient, type, title, message, data }))
    );
    if (ioRef) {
      docs.forEach((d) => ioRef.to(`user:${d.recipient}`).emit("transport:notification", d));
    }
    const tokens = await DeviceToken.find({ user: { $in: ids } }).select("token").lean();
    await sendExpoPush(tokens.map((t) => t.token), { title, message, data: { type, ...data } });
  } catch (err) {
    // A notification failure must never roll back a business operation.
    console.warn("notify() failed:", err.message);
  }
};

const notifyManagers = (payload) => notify({ role: "transport_manager" }, payload);

// Live delivery events (status, location) to everyone watching that delivery.
const emitDelivery = (deliveryId, event, payload) => {
  if (ioRef) ioRef.to(`delivery:${deliveryId}`).emit(event, { deliveryId: String(deliveryId), ...payload });
};

module.exports = { setIo, notify, notifyManagers, emitDelivery };
