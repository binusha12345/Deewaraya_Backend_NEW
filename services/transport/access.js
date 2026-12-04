// Loads a delivery and enforces who may see it: the manager, its driver or its buyer.
const { DeliveryAssignment } = require("../../models/transport");
const { notFound, forbidden, objectId } = require("./helpers");
const { ROLES } = require("./constants");

const isManager = (req) => req.user.role === ROLES.MANAGER;

const canSeeDelivery = (req, delivery) => {
  const uid = String(req.user._id);
  if (isManager(req)) return true;
  if (req.user.role === ROLES.DRIVER) return String(delivery.driver?._id || delivery.driver) === uid;
  if (req.user.role === ROLES.BUYER) return String(delivery.buyer?._id || delivery.buyer) === uid;
  return false;
};

const loadDelivery = async (req, id, { session, allow } = {}) => {
  objectId(id, "deliveryId");
  const delivery = await DeliveryAssignment.findById(id).session(session || null);
  if (!delivery) throw notFound("Delivery");
  if (!canSeeDelivery(req, delivery)) throw notFound("Delivery"); // don't leak existence
  if (allow && !allow.includes(req.user.role)) throw forbidden();
  return delivery;
};

const assertNotLocked = (delivery) => {
  if (delivery.locked) {
    throw forbidden("This delivery is completed and locked. Changes must go through a manager adjustment.");
  }
};

module.exports = { isManager, canSeeDelivery, loadDelivery, assertNotLocked };
