// Buyer fish orders, connected to harbour inventory.
const mongoose = require("mongoose");
const { TransportOrder, FishType, Harbour, FishInventory, BuyerProfile, DeliveryAssignment, DriverProfile, Truck } = require("../../models/transport");
const h = require("../../services/transport/helpers");
const { audit } = require("../../services/transport/audit");
const { notify, notifyManagers } = require("../../services/transport/notify");
const { reserveForOrder, releaseForOrder } = require("../../services/transport/inventory");
const { ORDER_STATUS: S, ROLES, DELIVERY_STATUS } = require("../../services/transport/constants");

const pushStatus = (order, status, user, note = "") => {
  order.status = status;
  order.statusHistory.push({ status, by: user._id, at: new Date(), note });
};

const availableKg = async (fishTypeId, harbourId, session) => {
  const [row] = await FishInventory.aggregate([
    { $match: { fishType: new mongoose.Types.ObjectId(String(fishTypeId)), harbour: new mongoose.Types.ObjectId(String(harbourId)), status: "available" } },
    { $group: { _id: null, kg: { $sum: "$availableKg" } } },
  ]).session(session || null);
  return h.round2(row?.kg || 0);
};

// Validates and normalises the items array from a request.
const parseItems = async (rawItems, harbourId, { checkStock = true } = {}) => {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw h.badRequest("items must contain at least one fish type");
  if (rawItems.length > 20) throw h.badRequest("An order can contain at most 20 items");
  const seen = new Set();
  const items = [];
  for (const [i, raw] of rawItems.entries()) {
    const id = h.objectId(raw.fishType, `items[${i}].fishType`);
    if (seen.has(id)) throw h.badRequest("Each fish type can appear only once per order");
    seen.add(id);
    const fish = await FishType.findOne({ _id: id, active: true });
    if (!fish) throw h.notFound(`Fish type in items[${i}]`);
    const quantityKg = h.num(raw.quantityKg, `items[${i}].quantityKg`, { allowZero: false, max: 100000 });
    const expectedPricePerKg = h.num(raw.expectedPricePerKg, `items[${i}].expectedPricePerKg`, { max: 1000000 });
    if (checkStock) {
      const avail = await availableKg(fish._id, harbourId);
      if (avail < quantityKg) throw h.conflict(`Only ${avail} kg of ${fish.name} is available at this harbour`, { fishType: fish._id, availableKg: avail });
    }
    items.push({ fishType: fish._id, fishName: fish.name, quantityKg, expectedPricePerKg, ...(raw._id ? { _id: raw._id } : {}) });
  }
  return items;
};

const parseDestination = async (b, user) => {
  // Either a saved address id from the buyer profile, or an inline destination object.
  if (b.addressId) {
    const profile = await BuyerProfile.findOne({ user: user._id });
    const a = profile?.addresses.id(b.addressId);
    if (!a) throw h.notFound("Saved address");
    return { label: a.label, address: a.address, island: a.island, location: a.location };
  }
  const d = b.destination || {};
  return {
    label: h.str(d.label, "destination.label", { required: false, max: 50 }) || "",
    address: h.str(d.address, "destination.address", { max: 300 }),
    island: h.str(d.island, "destination.island", { required: false, max: 100 }) || "",
    location: h.geo(d.location, "destination.location") || {},
  };
};

const parseDeliveryDate = (value) => {
  const d = h.date(value, "deliveryDate");
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  if (d < today) throw h.badRequest("deliveryDate cannot be in the past", { field: "deliveryDate" });
  return d;
};

const populateOrder = (q) =>
  q.populate("buyer", "name email phone address").populate("harbour", "name code island location").populate("items.fishType", "name localName imageUrl");

// ---------- Buyer ----------
exports.createOrder = async (req, res) => {
  const key = h.idempotencyKey(req);
  if (key) {
    const existing = await TransportOrder.findOne({ idempotencyKey: key });
    if (existing) return res.status(200).json({ success: true, data: existing, duplicate: true });
  }
  const b = req.body;
  const harbour = await Harbour.findOne({ _id: h.objectId(b.harbour, "harbour"), active: true });
  if (!harbour) throw h.notFound("Harbour");
  const items = await parseItems(b.items, harbour._id);
  const destination = await parseDestination(b, req.user);
  const deliveryDate = parseDeliveryDate(b.deliveryDate);

  // Duplicate guard: same buyer, same harbour, same fish+quantities, same date within 2 minutes.
  const recent = await TransportOrder.find({
    buyer: req.user._id,
    harbour: harbour._id,
    deliveryDate,
    createdAt: { $gte: new Date(Date.now() - 2 * 60 * 1000) },
  }).lean();
  const sig = (its) => its.map((i) => `${i.fishType}:${i.quantityKg}`).sort().join("|");
  if (recent.some((o) => sig(o.items) === sig(items))) {
    throw h.conflict("An identical order was just submitted. Check your orders before submitting again.");
  }

  const order = new TransportOrder({
    orderNumber: await h.nextNumber("ORD"),
    buyer: req.user._id,
    harbour: harbour._id,
    items,
    destination,
    estimatedDistanceKm: h.haversineKm(harbour.location, destination.location),
    deliveryDate,
    instructions: h.str(b.instructions, "instructions", { required: false, max: 1000 }) || "",
    idempotencyKey: key,
  });
  pushStatus(order, S.PENDING, req.user, "Order submitted");
  await order.save();
  await audit(req, { action: "order.create", entityType: "TransportOrder", entityId: order._id, after: order });

  notify([req.user._id], { type: "order_submitted", title: "Order submitted", message: `Order ${order.orderNumber} was submitted and is awaiting approval.`, data: { orderId: order._id } });
  notifyManagers({ type: "new_order", title: "New buyer order", message: `${req.user.name} ordered ${order.totalQuantityKg} kg (${order.orderNumber}).`, data: { orderId: order._id } });
  res.status(201).json({ success: true, data: order });
};

exports.listOrders = async (req, res) => {
  const filter = {};
  if (req.user.role === ROLES.BUYER) filter.buyer = req.user._id;
  if (req.query.status) filter.status = { $in: String(req.query.status).split(",").filter((s) => Object.values(S).includes(s)) };
  if (req.query.search) filter.orderNumber = { $regex: String(req.query.search).replace(/[^\w-]/g, ""), $options: "i" };
  if (req.query.from || req.query.to) {
    filter.deliveryDate = {};
    if (req.query.from) filter.deliveryDate.$gte = h.date(req.query.from, "from");
    if (req.query.to) filter.deliveryDate.$lte = h.date(req.query.to, "to");
  }
  const p = h.paginate(req.query, { sortable: ["createdAt", "deliveryDate", "totalValue", "totalQuantityKg", "status"] });
  const [items, total] = await Promise.all([
    populateOrder(TransportOrder.find(filter)).sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    TransportOrder.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

exports.getOrder = async (req, res) => {
  const order = await populateOrder(TransportOrder.findById(h.objectId(req.params.id, "id")))
    .populate("statusHistory.by", "name role")
    .lean();
  if (!order || (req.user.role === ROLES.BUYER && String(order.buyer._id) !== String(req.user._id))) throw h.notFound("Order");
  const delivery = order.delivery
    ? await DeliveryAssignment.findById(order.delivery).populate("truck", "registrationNumber model refrigerated").populate("driver", "name phone").lean()
    : null;
  res.json({ success: true, data: { ...order, delivery } });
};

// Buyer may edit while Pending. Manager may modify until a truck is assigned (reason required).
exports.updateOrder = async (req, res) => {
  const result = await h.withTransaction(async (session) => {
    const order = await TransportOrder.findById(h.objectId(req.params.id, "id")).session(session);
    if (!order) throw h.notFound("Order");
    const isBuyer = req.user.role === ROLES.BUYER;
    if (isBuyer && String(order.buyer) !== String(req.user._id)) throw h.notFound("Order");
    const editable = isBuyer ? [S.PENDING] : [S.PENDING, S.APPROVED, S.PREPARING, S.WAITING_TRUCK];
    if (!editable.includes(order.status)) throw h.conflict(`Order can't be modified in status "${order.status}"`);
    const reason = isBuyer ? "" : h.str(req.body.reason, "reason", { max: 500 });
    const before = order.toObject();
    const b = req.body;

    if (b.items) {
      const wasReserved = order.status !== S.PENDING;
      if (wasReserved) await releaseForOrder(order, session);
      const items = await parseItems(b.items, order.harbour, { checkStock: !wasReserved });
      // Manager can set the approved price per item.
      if (!isBuyer) {
        items.forEach((it, i) => {
          const ap = b.items[i].approvedPricePerKg;
          it.approvedPricePerKg = ap !== undefined ? h.num(ap, `items[${i}].approvedPricePerKg`) : wasReserved ? it.expectedPricePerKg : null;
        });
      }
      order.items = items;
      if (wasReserved) await reserveForOrder(order, session);
    }
    if (b.destination || b.addressId) {
      order.destination = await parseDestination(b, isBuyer ? req.user : { _id: order.buyer });
      const harbour = await Harbour.findById(order.harbour).session(session);
      order.estimatedDistanceKm = h.haversineKm(harbour?.location, order.destination.location);
    }
    if (b.deliveryDate) order.deliveryDate = parseDeliveryDate(b.deliveryDate);
    if (b.instructions !== undefined) order.instructions = h.str(b.instructions, "instructions", { required: false, max: 1000 }) || "";
    if (!isBuyer && b.estimatedDistanceKm !== undefined) order.estimatedDistanceKm = h.num(b.estimatedDistanceKm, "estimatedDistanceKm", { required: false });
    order.statusHistory.push({ status: order.status, by: req.user._id, note: `Modified${reason ? `: ${reason}` : ""}` });
    await order.save({ session });
    await audit(req, { action: "order.update", entityType: "TransportOrder", entityId: order._id, before, after: order, reason }, session);
    return order;
  });
  if (req.user.role === ROLES.MANAGER) {
    notify([result.buyer], { type: "order_updated", title: "Order updated", message: `Order ${result.orderNumber} was modified by the transport manager.`, data: { orderId: result._id } });
  }
  res.json({ success: true, data: result });
};

// ---------- Manager ----------
exports.approveOrder = async (req, res) => {
  const order = await h.withTransaction(async (session) => {
    const o = await TransportOrder.findById(h.objectId(req.params.id, "id")).session(session);
    if (!o) throw h.notFound("Order");
    if (o.status !== S.PENDING) throw h.conflict(`Only pending orders can be approved (current: ${o.status})`);
    const before = o.toObject();
    const prices = Array.isArray(req.body.items) ? req.body.items : [];
    for (const it of o.items) {
      const p = prices.find((x) => String(x.itemId) === String(it._id) || String(x.fishType) === String(it.fishType));
      it.approvedPricePerKg = p?.approvedPricePerKg !== undefined ? h.num(p.approvedPricePerKg, "approvedPricePerKg") : it.expectedPricePerKg;
    }
    await reserveForOrder(o, session);
    o.approvedBy = req.user._id;
    o.approvedAt = new Date();
    pushStatus(o, S.APPROVED, req.user, h.str(req.body.note, "note", { required: false, max: 500 }) || "Approved");
    await o.save({ session });
    await audit(req, { action: "order.approve", entityType: "TransportOrder", entityId: o._id, before, after: o }, session);
    return o;
  });
  notify([order.buyer], { type: "order_approved", title: "Order approved", message: `Order ${order.orderNumber} was approved. Total LKR ${order.totalValue.toLocaleString()}.`, data: { orderId: order._id } });
  res.json({ success: true, data: order });
};

exports.rejectOrder = async (req, res) => {
  const reason = h.str(req.body.reason, "reason", { max: 500 });
  const order = await TransportOrder.findById(h.objectId(req.params.id, "id"));
  if (!order) throw h.notFound("Order");
  if (order.status !== S.PENDING) throw h.conflict(`Only pending orders can be rejected (current: ${order.status})`);
  const before = order.toObject();
  order.rejectionReason = reason;
  pushStatus(order, S.REJECTED, req.user, reason);
  await order.save();
  await audit(req, { action: "order.reject", entityType: "TransportOrder", entityId: order._id, before, after: order, reason });
  notify([order.buyer], { type: "order_rejected", title: "Order rejected", message: `Order ${order.orderNumber} was rejected: ${reason}`, data: { orderId: order._id } });
  res.json({ success: true, data: order });
};

// Manager moves an approved order through preparation.
exports.setOrderStatus = async (req, res) => {
  const status = h.str(req.body.status, "status", { oneOf: [S.PREPARING, S.WAITING_TRUCK] });
  const order = await TransportOrder.findById(h.objectId(req.params.id, "id"));
  if (!order) throw h.notFound("Order");
  const allowedFrom = { [S.PREPARING]: [S.APPROVED], [S.WAITING_TRUCK]: [S.APPROVED, S.PREPARING] };
  if (!allowedFrom[status].includes(order.status)) throw h.conflict(`Can't move from "${order.status}" to "${status}"`);
  pushStatus(order, status, req.user, h.str(req.body.note, "note", { required: false, max: 500 }) || "");
  await order.save();
  await audit(req, { action: "order.status", entityType: "TransportOrder", entityId: order._id, after: { status } });
  res.json({ success: true, data: order });
};

exports.cancelOrder = async (req, res) => {
  const reason = h.str(req.body.reason, "reason", { required: req.user.role === ROLES.MANAGER, max: 500 }) || "Cancelled by buyer";
  const order = await h.withTransaction(async (session) => {
    const o = await TransportOrder.findById(h.objectId(req.params.id, "id")).session(session);
    if (!o) throw h.notFound("Order");
    const isBuyer = req.user.role === ROLES.BUYER;
    if (isBuyer && String(o.buyer) !== String(req.user._id)) throw h.notFound("Order");
    const cancellable = isBuyer ? [S.PENDING, S.APPROVED, S.PREPARING, S.WAITING_TRUCK] : [S.PENDING, S.APPROVED, S.PREPARING, S.WAITING_TRUCK, S.TRUCK_ASSIGNED];
    if (!cancellable.includes(o.status)) throw h.conflict(`Order can't be cancelled in status "${o.status}"`);
    const before = o.toObject();
    if (o.status !== S.PENDING) await releaseForOrder(o, session);
    if (o.delivery) {
      const d = await DeliveryAssignment.findById(o.delivery).session(session);
      if (d && d.status === DELIVERY_STATUS.NOT_STARTED) {
        d.status = DELIVERY_STATUS.CANCELLED;
        d.cancelReason = reason;
        await d.save({ session });
        await DriverProfile.updateOne({ user: d.driver, availability: "on_delivery" }, { availability: "available" }, { session: session || undefined });
        await Truck.updateOne({ _id: d.truck, availability: "in_use" }, { availability: "available" }, { session: session || undefined });
        notify([d.driver], { type: "delivery_cancelled", title: "Delivery cancelled", message: `Delivery ${d.deliveryNumber} was cancelled.`, data: { deliveryId: d._id } });
      }
    }
    pushStatus(o, S.CANCELLED, req.user, reason);
    await o.save({ session });
    await audit(req, { action: "order.cancel", entityType: "TransportOrder", entityId: o._id, before, after: o, reason }, session);
    return o;
  });
  notify([order.buyer], { type: "order_cancelled", title: "Order cancelled", message: `Order ${order.orderNumber} was cancelled.`, data: { orderId: order._id } });
  if (req.user.role === ROLES.BUYER) {
    notifyManagers({ type: "order_cancelled", title: "Order cancelled by buyer", message: `${order.orderNumber} was cancelled by the buyer.`, data: { orderId: order._id } });
  }
  res.json({ success: true, data: order });
};
