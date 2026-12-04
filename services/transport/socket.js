// Socket.IO handlers for the transport module. Attached from server.js inside io.on("connection").
// Rooms: user:<id> (personal notifications), delivery:<id> (live status + location).
const { DeliveryAssignment } = require("../../models/transport");
const { canSeeDelivery } = require("./access");

const attachTransportSocket = (io, socket) => {
  const user = { _id: socket.data.userId, role: socket.data.userRole };
  socket.join(`user:${user._id}`);

  // Buyer / manager / driver subscribes to one delivery's live feed (access checked).
  socket.on("transport:watch", async ({ deliveryId } = {}, ack) => {
    try {
      const d = await DeliveryAssignment.findById(deliveryId).select("driver buyer").lean();
      if (!d || !canSeeDelivery({ user }, d)) throw new Error("Not allowed");
      socket.join(`delivery:${deliveryId}`);
      ack?.({ ok: true });
    } catch (e) {
      ack?.({ ok: false, error: e.message });
    }
  });

  socket.on("transport:unwatch", ({ deliveryId } = {}) => socket.leave(`delivery:${deliveryId}`));

  // Driver streams GPS. Same validation/storage as POST /deliveries/:id/location.
  socket.on("transport:location", async (payload = {}, ack) => {
    if (user.role !== "truck_driver") return ack?.({ ok: false, error: "Drivers only" });
    try {
      // Lazy require avoids a circular import with the controller.
      const { saveLocations } = require("../../controllers/transport/deliveryController");
      const points = Array.isArray(payload.points) ? payload.points : [payload];
      const r = await saveLocations(user._id, payload.deliveryId, points);
      ack?.({ ok: true, saved: r.saved });
    } catch (e) {
      ack?.({ ok: false, error: e.message });
    }
  });
};

module.exports = { attachTransportSocket };
