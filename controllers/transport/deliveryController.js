// Truck assignment, loading, live tracking and delivery progress.
const models = require("../../models/transport");
const {
  TransportOrder, Truck, DriverProfile, DeliveryAssignment, DeliveryRecord, LoadingRecord, GpsPoint,
  DriverDamageReport, BuyerVerification, DamageAssessment, Invoice, ExpenseRecord, ReturnRequest, LossAssessment, Harbour,
} = models;
const User = require("../../models/User");
const h = require("../../services/transport/helpers");
const { audit } = require("../../services/transport/audit");
const { notify, notifyManagers, emitDelivery } = require("../../services/transport/notify");
const { getSettings, consumeOnLoading } = require("../../services/transport/inventory");
const { recommendForOrder, overlappingFilter } = require("../../services/transport/recommendation");
const { loadDelivery, assertNotLocked } = require("../../services/transport/access");
const {
  ORDER_STATUS: OS, DELIVERY_STATUS: DS, BLOCKED_TRUCK_CONDITIONS, ROLES, DELIVERY_EVENT_TYPES, ASSESSMENT_STATUS,
} = require("../../services/transport/constants");

const ASSIGNABLE_ORDER = [OS.APPROVED, OS.PREPARING, OS.WAITING_TRUCK];
const APPROACHING_KM = 5;

// Works out the delivery window from explicit end, duration, or configured average speed.
const resolveWindow = (b, distanceKm, settings) => {
  const scheduledStart = h.date(b.scheduledStart, "scheduledStart");
  let scheduledEnd = h.date(b.scheduledEnd, "scheduledEnd", { required: false });
  if (!scheduledEnd && b.durationHours !== undefined) {
    scheduledEnd = new Date(scheduledStart.getTime() + h.num(b.durationHours, "durationHours", { allowZero: false, max: 240 }) * 3600 * 1000);
  }
  if (!scheduledEnd && distanceKm && settings.averageSpeedKmh) {
    scheduledEnd = new Date(scheduledStart.getTime() + (distanceKm / settings.averageSpeedKmh) * 3600 * 1000);
  }
  if (!scheduledEnd) throw h.badRequest("Provide scheduledEnd or durationHours (or configure averageSpeedKmh in settings)");
  if (scheduledEnd <= scheduledStart) throw h.badRequest("scheduledEnd must be after scheduledStart");
  return { scheduledStart, scheduledEnd };
};

// Enforces every assignment business rule. Throws with a clear reason.
const validateAssignment = async ({ order, truckId, driverId, scheduledStart, scheduledEnd, excludeDeliveryId, session }) => {
  const truck = await Truck.findById(h.objectId(truckId, "truckId")).session(session);
  if (!truck) throw h.notFound("Truck");
  if (BLOCKED_TRUCK_CONDITIONS.includes(truck.condition)) throw h.conflict(`Truck can't be assigned: condition is "${truck.condition}"`);
  if (["unavailable", "maintenance"].includes(truck.availability)) throw h.conflict(`Truck can't be assigned: it is ${truck.availability}`);
  if (truck.maxCapacityKg < order.totalQuantityKg) {
    throw h.conflict(`Truck capacity (${truck.maxCapacityKg} kg) is less than the order quantity (${order.totalQuantityKg} kg)`);
  }
  const driverUser = await User.findOne({ _id: h.objectId(driverId, "driverId"), role: ROLES.DRIVER }).session(session);
  if (!driverUser) throw h.notFound("Truck driver");
  const profile = await DriverProfile.findOne({ user: driverUser._id }).session(session);
  if (!profile) throw h.notFound("Driver profile");
  if (profile.availability === "unavailable") throw h.conflict("Driver is marked unavailable");
  if (new Date(profile.licenceExpiry) < scheduledEnd) throw h.conflict("Driver's licence expires before the delivery ends");

  const overlap = overlappingFilter(scheduledStart, scheduledEnd, excludeDeliveryId);
  if (await DeliveryAssignment.exists({ ...overlap, truck: truck._id }).session(session)) {
    throw h.conflict("This truck already has a delivery in that time window");
  }
  if (await DeliveryAssignment.exists({ ...overlap, driver: driverUser._id }).session(session)) {
    throw h.conflict("This driver already has a delivery in that time window");
  }
  // Touch both documents so concurrent transactions assigning the same truck/driver conflict.
  await Truck.updateOne({ _id: truck._id }, { $set: { updatedAt: new Date() } }, { session: session || undefined });
  await DriverProfile.updateOne({ _id: profile._id }, { $set: { updatedAt: new Date() } }, { session: session || undefined });
  return { truck, driverUser, profile };
};

const deliveryPopulate = (q) =>
  q
    .populate("order", "orderNumber destination deliveryDate items totalQuantityKg totalValue status instructions")
    .populate("truck", "registrationNumber model truckType maxCapacityKg refrigerated condition")
    .populate("driver", "name phone email profilePicture")
    .populate("buyer", "name phone email address")
    .populate("harbour", "name code island location");

// ---------- Recommendations & assignment (manager) ----------
exports.recommendations = async (req, res) => {
  const order = await TransportOrder.findById(h.objectId(req.params.orderId, "orderId")).lean();
  if (!order) throw h.notFound("Order");
  const settings = await getSettings();
  const distanceKm = req.query.distanceKm ? h.num(req.query.distanceKm, "distanceKm") : order.estimatedDistanceKm;
  const window = resolveWindow(
    { scheduledStart: req.query.scheduledStart || order.deliveryDate, scheduledEnd: req.query.scheduledEnd, durationHours: req.query.durationHours },
    distanceKm,
    settings
  );
  const data = await recommendForOrder({ order, ...window, distanceKm, models, settings });
  res.json({ success: true, data });
};

exports.assign = async (req, res) => {
  const key = h.idempotencyKey(req);
  if (key) {
    const existing = await DeliveryAssignment.findOne({ idempotencyKey: key });
    if (existing) return res.json({ success: true, data: existing, duplicate: true });
  }
  const settings = await getSettings();
  const b = req.body;
  const delivery = await h.withTransaction(async (session) => {
    const order = await TransportOrder.findById(h.objectId(b.orderId, "orderId")).session(session);
    if (!order) throw h.notFound("Order");
    if (!ASSIGNABLE_ORDER.includes(order.status)) throw h.conflict(`Order must be approved before assignment (current: ${order.status})`);
    if (order.delivery) {
      const prev = await DeliveryAssignment.findById(order.delivery).session(session);
      if (prev && prev.status !== DS.CANCELLED) throw h.conflict("This order already has a delivery");
    }
    const distanceKm = b.estimatedDistanceKm !== undefined ? h.num(b.estimatedDistanceKm, "estimatedDistanceKm") : order.estimatedDistanceKm;
    const { scheduledStart, scheduledEnd } = resolveWindow(b, distanceKm, settings);
    const { truck, driverUser } = await validateAssignment({ order, truckId: b.truckId, driverId: b.driverId, scheduledStart, scheduledEnd, session });

    const [d] = await DeliveryAssignment.create(
      [
        {
          deliveryNumber: await h.nextNumber("DEL", session),
          order: order._id,
          buyer: order.buyer,
          truck: truck._id,
          driver: driverUser._id,
          manager: req.user._id,
          harbour: order.harbour,
          scheduledStart,
          scheduledEnd,
          estimatedDistanceKm: distanceKm ?? null,
          recommendation: b.recommendation || null,
          idempotencyKey: key,
        },
      ],
      { session: session || undefined }
    );
    await DeliveryRecord.create([{ delivery: d._id }], { session: session || undefined });
    await DamageAssessment.create([{ delivery: d._id, order: order._id }], { session: session || undefined });
    order.delivery = d._id;
    if (distanceKm != null) order.estimatedDistanceKm = distanceKm;
    order.status = OS.TRUCK_ASSIGNED;
    order.statusHistory.push({ status: OS.TRUCK_ASSIGNED, by: req.user._id, note: `${truck.registrationNumber} / ${driverUser.name}` });
    await order.save({ session });
    await audit(req, { action: "delivery.assign", entityType: "DeliveryAssignment", entityId: d._id, after: d }, session);
    return d;
  });
  const order = await TransportOrder.findById(delivery.order).lean();
  notify([delivery.driver], { type: "new_assignment", title: "New delivery assignment", message: `${delivery.deliveryNumber}: ${order.totalQuantityKg} kg to ${order.destination.address}`, data: { deliveryId: delivery._id } });
  notify([delivery.buyer], { type: "truck_assigned", title: "Truck assigned", message: `A truck has been assigned to order ${order.orderNumber}.`, data: { orderId: order._id, deliveryId: delivery._id } });
  res.status(201).json({ success: true, data: delivery });
};

// Manager changes the schedule, truck or driver before the delivery starts.
exports.updateAssignment = async (req, res) => {
  const settings = await getSettings();
  const reason = h.str(req.body.reason, "reason", { max: 500 });
  const { delivery, changes } = await h.withTransaction(async (session) => {
    const d = await DeliveryAssignment.findById(h.objectId(req.params.id, "id")).session(session);
    if (!d) throw h.notFound("Delivery");
    if (d.status !== DS.NOT_STARTED) throw h.conflict("Only deliveries that have not started can be changed");
    const order = await TransportOrder.findById(d.order).session(session);
    const before = d.toObject();
    const b = req.body;
    const window = b.scheduledStart
      ? resolveWindow(b, d.estimatedDistanceKm, settings)
      : { scheduledStart: d.scheduledStart, scheduledEnd: b.scheduledEnd ? h.date(b.scheduledEnd, "scheduledEnd") : d.scheduledEnd };
    const { truck, driverUser } = await validateAssignment({
      order,
      truckId: b.truckId || d.truck,
      driverId: b.driverId || d.driver,
      ...window,
      excludeDeliveryId: d._id,
      session,
    });
    const oldDriver = d.driver;
    d.set({ truck: truck._id, driver: driverUser._id, ...window });
    if (b.estimatedDistanceKm !== undefined) d.estimatedDistanceKm = h.num(b.estimatedDistanceKm, "estimatedDistanceKm");
    await d.save({ session });
    await audit(req, { action: "delivery.update", entityType: "DeliveryAssignment", entityId: d._id, before, after: d, reason }, session);
    return { delivery: d, changes: { oldDriver } };
  });
  if (String(changes.oldDriver) !== String(delivery.driver)) {
    notify([changes.oldDriver], { type: "assignment_removed", title: "Delivery reassigned", message: `${delivery.deliveryNumber} was reassigned to another driver.`, data: { deliveryId: delivery._id } });
    notify([delivery.driver], { type: "new_assignment", title: "New delivery assignment", message: `${delivery.deliveryNumber} has been assigned to you.`, data: { deliveryId: delivery._id } });
  } else {
    notify([delivery.driver], { type: "schedule_changed", title: "Delivery schedule changed", message: `${delivery.deliveryNumber}: ${reason}`, data: { deliveryId: delivery._id } });
  }
  notify([delivery.buyer], { type: "delivery_updated", title: "Delivery updated", message: `Your delivery ${delivery.deliveryNumber} was rescheduled or reassigned.`, data: { deliveryId: delivery._id } });
  res.json({ success: true, data: delivery });
};

exports.cancelDelivery = async (req, res) => {
  const reason = h.str(req.body.reason, "reason", { max: 500 });
  const delivery = await h.withTransaction(async (session) => {
    const d = await DeliveryAssignment.findById(h.objectId(req.params.id, "id")).session(session);
    if (!d) throw h.notFound("Delivery");
    if (d.status !== DS.NOT_STARTED) throw h.conflict("Only deliveries that have not started can be cancelled");
    const before = d.toObject();
    d.status = DS.CANCELLED;
    d.cancelReason = reason;
    await d.save({ session });
    // The order keeps its stock reservation and goes back to the assignment queue.
    await TransportOrder.updateOne(
      { _id: d.order },
      { status: OS.WAITING_TRUCK, delivery: null, $push: { statusHistory: { status: OS.WAITING_TRUCK, by: req.user._id, note: `Delivery cancelled: ${reason}` } } },
      { session: session || undefined }
    );
    await audit(req, { action: "delivery.cancel", entityType: "DeliveryAssignment", entityId: d._id, before, after: d, reason }, session);
    return d;
  });
  notify([delivery.driver], { type: "delivery_cancelled", title: "Delivery cancelled", message: `${delivery.deliveryNumber} was cancelled: ${reason}`, data: { deliveryId: delivery._id } });
  res.json({ success: true, data: delivery });
};

// ---------- Reading ----------
exports.listDeliveries = async (req, res) => {
  const filter = {};
  if (req.user.role === ROLES.DRIVER) filter.driver = req.user._id;
  if (req.user.role === ROLES.BUYER) filter.buyer = req.user._id;
  if (req.query.status) filter.status = { $in: String(req.query.status).split(",").filter((s) => Object.values(DS).includes(s)) };
  if (req.query.active === "true") filter.status = { $in: [DS.LOADING, DS.STARTED, DS.IN_TRANSIT, DS.DELAYED, DS.ARRIVED] };
  if (req.query.truck) filter.truck = h.objectId(req.query.truck, "truck");
  if (req.query.driver && req.user.role === ROLES.MANAGER) filter.driver = h.objectId(req.query.driver, "driver");
  if (req.query.from || req.query.to) {
    filter.scheduledStart = {};
    if (req.query.from) filter.scheduledStart.$gte = h.date(req.query.from, "from");
    if (req.query.to) filter.scheduledStart.$lte = h.date(req.query.to, "to");
  }
  if (req.query.search) filter.deliveryNumber = { $regex: String(req.query.search).replace(/[^\w-]/g, ""), $options: "i" };
  const p = h.paginate(req.query, { sortable: ["scheduledStart", "createdAt", "status"], defaultSort: "-scheduledStart" });
  const [items, total] = await Promise.all([
    deliveryPopulate(DeliveryAssignment.find(filter)).sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    DeliveryAssignment.countDocuments(filter),
  ]);
  const records = await DeliveryRecord.find({ delivery: { $in: items.map((i) => i._id) } }).select("delivery lastLocation departureTime arrivalTime").lean();
  const byId = new Map(records.map((r) => [String(r.delivery), r]));
  res.json(h.pageResult(items.map((i) => ({ ...i, record: byId.get(String(i._id)) || null })), total, p));
};

// Everything about one delivery in a single call (used by all three apps).
exports.getDelivery = async (req, res) => {
  const base = await loadDelivery(req, req.params.id);
  const id = base._id;
  const [delivery, record, loading, driverReport, verification, assessment, invoice, returns, expenses, loss] = await Promise.all([
    deliveryPopulate(DeliveryAssignment.findById(id)).populate("manager", "name phone").lean(),
    DeliveryRecord.findOne({ delivery: id }).lean(),
    LoadingRecord.findOne({ delivery: id }).lean(),
    DriverDamageReport.findOne({ delivery: id }).lean(),
    BuyerVerification.findOne({ delivery: id }).lean(),
    DamageAssessment.findOne({ delivery: id }).lean(),
    Invoice.findOne({ delivery: id }).lean(),
    ReturnRequest.find({ delivery: id }).lean(),
    req.user.role === ROLES.BUYER ? [] : ExpenseRecord.find({ delivery: id }).sort("-createdAt").lean(),
    req.user.role === ROLES.MANAGER ? LossAssessment.findOne({ delivery: id }).lean() : null,
  ]);
  const isBuyer = req.user.role === ROLES.BUYER;
  const isDriver = req.user.role === ROLES.DRIVER;
  res.json({
    success: true,
    data: {
      ...delivery,
      record,
      loading,
      // Each party sees its own report; the other party's raw report is manager-only.
      driverReport: isBuyer ? null : driverReport,
      buyerVerification: isDriver ? (verification ? { submittedAt: verification.submittedAt, decision: verification.decision } : null) : verification,
      assessment: isDriver ? (assessment ? { status: assessment.status } : null) : assessment,
      invoice: isDriver ? null : invoice,
      returns,
      expenses,
      loss,
    },
  });
};

exports.track = async (req, res) => {
  const d = await loadDelivery(req, req.params.id);
  const [record, order, harbour, points] = await Promise.all([
    DeliveryRecord.findOne({ delivery: d._id }).select("lastLocation departureTime arrivalTime").lean(),
    TransportOrder.findById(d.order).select("destination").lean(),
    Harbour.findById(d.harbour).select("name location").lean(),
    GpsPoint.find({ delivery: d._id }).sort("-recordedAt").limit(Math.min(2000, parseInt(req.query.limit, 10) || 500)).select("latitude longitude speedKmh recordedAt -_id").lean(),
  ]);
  const last = record?.lastLocation?.latitude != null ? record.lastLocation : null;
  const dest = order?.destination?.location;
  const remainingKm = last && dest?.latitude != null ? h.haversineKm(last, dest) : null;
  res.json({
    success: true,
    data: {
      status: d.status,
      lastLocation: last,
      origin: harbour,
      destination: order?.destination,
      remainingStraightLineKm: remainingKm,
      departureTime: record?.departureTime,
      arrivalTime: record?.arrivalTime,
      scheduledEnd: d.scheduledEnd,
      path: points.reverse(),
    },
  });
};

// ---------- Driver execution ----------
const driverOnly = (req, d) => {
  if (String(d.driver) !== String(req.user._id)) throw h.forbidden("Only the assigned driver can do this");
};

const recordEvent = (record, req, ev) => record.events.push({ ...ev, by: req.user._id, at: new Date() });

exports.submitLoading = async (req, res) => {
  const result = await h.withTransaction(async (session) => {
    const d = await loadDelivery(req, req.params.id, { session, allow: [ROLES.DRIVER] });
    driverOnly(req, d);
    if (![DS.NOT_STARTED, DS.LOADING].includes(d.status)) throw h.conflict(`Loading can't be recorded in status "${d.status}"`);
    if (await LoadingRecord.exists({ delivery: d._id }).session(session)) throw h.conflict("Loading has already been recorded for this delivery");
    const photos = h.photoPaths(req);
    if (!photos.length) throw h.badRequest("At least one loading photograph is required");
    const order = await TransportOrder.findById(d.order).session(session);
    const raw = h.parseJson(req.body.items, "items");
    if (!Array.isArray(raw) || !raw.length) throw h.badRequest("items are required");
    const items = order.items.map((oi) => {
      const r = raw.find((x) => String(x.fishType) === String(oi.fishType));
      if (!r) throw h.badRequest(`Loaded quantity for ${oi.fishName} is required`);
      const loadedKg = h.num(r.loadedKg, `${oi.fishName} loadedKg`, { max: oi.quantityKg });
      return { fishType: oi.fishType, fishName: oi.fishName, expectedKg: oi.quantityKg, loadedKg };
    });
    const totalLoadedKg = h.sum(items, (i) => i.loadedKg);
    if (totalLoadedKg <= 0) throw h.badRequest("Total loaded quantity must be greater than 0");
    const truck = await Truck.findById(d.truck).session(session);
    if (totalLoadedKg > truck.maxCapacityKg) throw h.conflict("Loaded quantity exceeds the truck capacity");
    const loc = h.geo(h.parseJson(req.body.location, "location"), "location") || {};
    const [loading] = await LoadingRecord.create(
      [
        {
          delivery: d._id,
          truck: d.truck,
          driver: req.user._id,
          items,
          totalExpectedKg: order.totalQuantityKg,
          totalLoadedKg,
          loadedAt: h.date(req.body.loadedAt, "loadedAt", { required: false }) || new Date(),
          location: { name: h.str(req.body.locationName, "locationName", { required: false, max: 200 }) || "", ...loc },
          photos,
          notes: h.str(req.body.notes, "notes", { required: false, max: 1000 }) || "",
        },
      ],
      { session: session || undefined }
    );
    await consumeOnLoading(order, new Map(items.map((i) => [String(i.fishType), i.loadedKg])), session);
    d.status = DS.LOADING;
    await d.save({ session });
    order.status = OS.LOADING;
    order.statusHistory.push({ status: OS.LOADING, by: req.user._id, note: `Loaded ${totalLoadedKg} kg` });
    await order.save({ session });
    await audit(req, { action: "delivery.loading", entityType: "LoadingRecord", entityId: loading._id, after: loading }, session);
    return { loading, d, short: h.round2(order.totalQuantityKg - totalLoadedKg) };
  });
  notifyManagers({
    type: "loading_submitted",
    title: "Loading recorded",
    message: `${result.d.deliveryNumber}: ${result.loading.totalLoadedKg} kg loaded${result.short > 0 ? ` (${result.short} kg short of order)` : ""}. Please verify.`,
    data: { deliveryId: result.d._id },
  });
  emitDelivery(result.d._id, "delivery:status", { status: DS.LOADING });
  res.status(201).json({ success: true, data: result.loading });
};

exports.verifyLoading = async (req, res) => {
  const status = h.str(req.body.status, "status", { oneOf: ["verified", "disputed"] });
  const loading = await LoadingRecord.findOne({ delivery: h.objectId(req.params.id, "id") });
  if (!loading) throw h.notFound("Loading record");
  const before = loading.toObject();
  loading.verificationStatus = status;
  loading.verifiedBy = req.user._id;
  loading.verifiedAt = new Date();
  loading.verificationNote = h.str(req.body.note, "note", { required: status === "disputed", max: 500 }) || "";
  await loading.save();
  await audit(req, { action: "loading.verify", entityType: "LoadingRecord", entityId: loading._id, before, after: loading });
  res.json({ success: true, data: loading });
};

exports.startDelivery = async (req, res) => {
  const d = await h.withTransaction(async (session) => {
    const del = await loadDelivery(req, req.params.id, { session, allow: [ROLES.DRIVER] });
    driverOnly(req, del);
    if (del.status !== DS.LOADING) throw h.conflict("Record loading before starting the delivery");
    const record = await DeliveryRecord.findOne({ delivery: del._id }).session(session);
    const truck = await Truck.findById(del.truck).session(session);
    record.departureTime = new Date();
    if (req.body.startFuelL !== undefined) {
      record.startFuelL = h.num(req.body.startFuelL, "startFuelL", { max: truck.fuelTankCapacityL });
      truck.currentFuelL = record.startFuelL;
    }
    if (req.body.startOdometerKm !== undefined) record.startOdometerKm = h.num(req.body.startOdometerKm, "startOdometerKm");
    recordEvent(record, req, { type: "status", status: DS.STARTED, note: "Departed harbour" });
    await record.save({ session });
    truck.availability = "in_use";
    await truck.save({ session });
    await DriverProfile.updateOne({ user: req.user._id }, { availability: "on_delivery", online: true }, { session: session || undefined });
    del.status = DS.STARTED;
    await del.save({ session });
    await TransportOrder.updateOne(
      { _id: del.order },
      { status: OS.IN_TRANSIT, $push: { statusHistory: { status: OS.IN_TRANSIT, by: req.user._id, note: "Delivery started" } } },
      { session: session || undefined }
    );
    await audit(req, { action: "delivery.start", entityType: "DeliveryAssignment", entityId: del._id, after: { status: DS.STARTED } }, session);
    return del;
  });
  notify([d.buyer], { type: "delivery_started", title: "Delivery started", message: `Your fish is on the way (${d.deliveryNumber}).`, data: { deliveryId: d._id } });
  emitDelivery(d._id, "delivery:status", { status: DS.STARTED });
  res.json({ success: true, data: d });
};

// Driver progress updates: In Transit / Delayed.
exports.updateStatus = async (req, res) => {
  const status = h.str(req.body.status, "status", { oneOf: [DS.LOADING, DS.IN_TRANSIT, DS.DELAYED] });
  const note = h.str(req.body.note, "note", { required: status === DS.DELAYED, max: 500 }) || "";
  const allowed = {
    [DS.LOADING]: [DS.NOT_STARTED],
    [DS.IN_TRANSIT]: [DS.STARTED, DS.DELAYED],
    [DS.DELAYED]: [DS.STARTED, DS.IN_TRANSIT],
  };
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.DRIVER] });
  driverOnly(req, d);
  if (!allowed[status].includes(d.status)) throw h.conflict(`Can't change status from "${d.status}" to "${status}"`);
  d.status = status;
  await d.save();
  const record = await DeliveryRecord.findOne({ delivery: d._id });
  recordEvent(record, req, { type: status === DS.DELAYED ? "delay" : "status", status, note });
  await record.save();
  emitDelivery(d._id, "delivery:status", { status, note });
  if (status === DS.DELAYED) {
    notifyManagers({ type: "delivery_delay", title: "Delivery delayed", message: `${d.deliveryNumber}: ${note}`, data: { deliveryId: d._id } });
    notify([d.buyer], { type: "delivery_delay", title: "Delivery delayed", message: `Your delivery is delayed: ${note}`, data: { deliveryId: d._id } });
  }
  res.json({ success: true, data: d });
};

// Breakdowns, accidents and other incidents (with optional photos).
exports.reportEvent = async (req, res) => {
  const type = h.str(req.body.type, "type", { oneOf: DELIVERY_EVENT_TYPES.filter((t) => t !== "status") });
  const note = h.str(req.body.note, "note", { max: 1000 });
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.DRIVER, ROLES.MANAGER] });
  if (req.user.role === ROLES.DRIVER) driverOnly(req, d);
  assertNotLocked(d);
  const loc = h.geo(h.parseJson(req.body.location, "location"), "location") || {};
  const record = await DeliveryRecord.findOne({ delivery: d._id });
  recordEvent(record, req, { type, note, photos: h.photoPaths(req), ...loc });
  await record.save();
  if (["breakdown", "accident", "delay"].includes(type) && [DS.STARTED, DS.IN_TRANSIT].includes(d.status)) {
    d.status = DS.DELAYED;
    await d.save();
    emitDelivery(d._id, "delivery:status", { status: DS.DELAYED, note });
  }
  if (type === "breakdown") await Truck.updateOne({ _id: d.truck }, { condition: "Needs Maintenance" });
  const titles = { breakdown: "Truck breakdown", accident: "Accident reported", delay: "Delivery delay", incident: "Incident reported", note: "Driver note" };
  if (type !== "note") {
    notifyManagers({ type: `delivery_${type}`, title: titles[type], message: `${d.deliveryNumber}: ${note}`, data: { deliveryId: d._id } });
  }
  await audit(req, { action: `delivery.event.${type}`, entityType: "DeliveryAssignment", entityId: d._id, after: { type, note } });
  res.status(201).json({ success: true, data: record.events[record.events.length - 1] });
};

// Saves GPS points (single or batched from the offline queue) and broadcasts the latest position.
const saveLocations = async (driverId, deliveryId, rawPoints) => {
  const d = await DeliveryAssignment.findById(deliveryId);
  if (!d || String(d.driver) !== String(driverId)) throw h.forbidden("Not your delivery");
  if (![DS.STARTED, DS.IN_TRANSIT, DS.DELAYED, DS.ARRIVED].includes(d.status)) throw h.conflict("Location sharing is only accepted during a delivery");
  const points = rawPoints.slice(0, 200).map((p, i) => ({
    delivery: d._id,
    driver: driverId,
    truck: d.truck,
    ...h.geo(p, `points[${i}]`, { required: true }),
    speedKmh: p.speedKmh != null ? h.num(p.speedKmh, "speedKmh", { max: 300 }) : null,
    heading: p.heading != null ? h.num(p.heading, "heading", { max: 360 }) : null,
    accuracy: p.accuracy != null ? h.num(p.accuracy, "accuracy", { max: 100000 }) : null,
    recordedAt: p.recordedAt ? h.date(p.recordedAt, "recordedAt") : new Date(),
  }));
  if (!points.length) throw h.badRequest("No points provided");
  await GpsPoint.insertMany(points);
  const last = points.reduce((a, b) => (a.recordedAt > b.recordedAt ? a : b));
  const record = await DeliveryRecord.findOneAndUpdate(
    { delivery: d._id },
    { lastLocation: { latitude: last.latitude, longitude: last.longitude, at: last.recordedAt } },
    { returnDocument: "after" }
  );
  emitDelivery(d._id, "delivery:location", { latitude: last.latitude, longitude: last.longitude, speedKmh: last.speedKmh, at: last.recordedAt });

  // "Truck approaching" notification (once) when within APPROACHING_KM of the destination.
  if (!record.approachingNotifiedAt) {
    const order = await TransportOrder.findById(d.order).select("destination orderNumber").lean();
    const km = h.haversineKm(last, order?.destination?.location);
    if (km != null && km <= APPROACHING_KM) {
      record.approachingNotifiedAt = new Date();
      await record.save();
      notify([d.buyer], { type: "truck_approaching", title: "Truck approaching", message: `Your delivery is about ${km} km away.`, data: { deliveryId: d._id } });
    }
  }
  return { saved: points.length, last };
};
exports.saveLocations = saveLocations;

exports.postLocation = async (req, res) => {
  await loadDelivery(req, req.params.id, { allow: [ROLES.DRIVER] });
  const points = Array.isArray(req.body.points) ? req.body.points : [req.body];
  res.status(201).json({ success: true, data: await saveLocations(req.user._id, req.params.id, points) });
};

exports.arrive = async (req, res) => {
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.DRIVER] });
  driverOnly(req, d);
  if (![DS.STARTED, DS.IN_TRANSIT, DS.DELAYED].includes(d.status)) throw h.conflict(`Can't mark arrived from "${d.status}"`);
  const record = await DeliveryRecord.findOne({ delivery: d._id });
  record.arrivalTime = new Date();
  recordEvent(record, req, { type: "status", status: DS.ARRIVED, note: "Arrived at destination" });
  await record.save();
  d.status = DS.ARRIVED;
  await d.save();
  await TransportOrder.updateOne(
    { _id: d.order },
    { status: OS.ARRIVED, $push: { statusHistory: { status: OS.ARRIVED, by: req.user._id, note: "Truck arrived" } } }
  );
  await audit(req, { action: "delivery.arrive", entityType: "DeliveryAssignment", entityId: d._id, after: { status: DS.ARRIVED } });
  notify([d.buyer], { type: "delivery_arrived", title: "Delivery arrived", message: `Your delivery ${d.deliveryNumber} has arrived.`, data: { deliveryId: d._id } });
  emitDelivery(d._id, "delivery:status", { status: DS.ARRIVED });
  res.json({ success: true, data: d });
};
