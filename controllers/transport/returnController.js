// Return management. Nothing is returned automatically: a manager decides what happens to damaged fish.
const {
  ReturnRequest, ReturnRecord, DamageAssessment, DeliveryAssignment, Truck, DriverProfile, Harbour, FishInventory, TransportOrder, LossAssessment,
} = require("../../models/transport");
const User = require("../../models/User");
const h = require("../../services/transport/helpers");
const { audit } = require("../../services/transport/audit");
const { notify, notifyManagers } = require("../../services/transport/notify");
const { loadDelivery } = require("../../services/transport/access");
const { overlappingFilter } = require("../../services/transport/recommendation");
const { ROLES, RETURN_DECISIONS, RETURN_STATUS: RS, ASSESSMENT_STATUS: AS, BLOCKED_TRUCK_CONDITIONS } = require("../../services/transport/constants");

const TRANSITIONS = {
  [RS.REQUESTED]: [RS.AWAITING_APPROVAL, RS.REJECTED],
  [RS.AWAITING_APPROVAL]: [RS.APPROVED, RS.REJECTED],
  [RS.APPROVED]: [RS.TRUCK_ASSIGNED, RS.QUALITY_INSPECTION, RS.DISPOSED],
  [RS.TRUCK_ASSIGNED]: [RS.IN_PROGRESS],
  [RS.IN_PROGRESS]: [RS.RETURNED_TO_HARBOUR, RS.QUALITY_INSPECTION, RS.DISPOSED],
  [RS.RETURNED_TO_HARBOUR]: [RS.QUALITY_INSPECTION, RS.DISPOSED],
  [RS.QUALITY_INSPECTION]: [RS.RETURNED_TO_HARBOUR, RS.DISPOSED],
  [RS.DISPOSED]: [],
};
const COMPLETABLE = [RS.APPROVED, RS.RETURNED_TO_HARBOUR, RS.QUALITY_INSPECTION, RS.DISPOSED];

const push = (r, status, user, note = "") => {
  r.status = status;
  r.statusHistory.push({ status, by: user._id, at: new Date(), note });
};

const lossNotFinal = async (deliveryId) => {
  const loss = await LossAssessment.findOne({ delivery: deliveryId }).lean();
  if (loss?.status === "finalized") throw h.conflict("The financial loss for this delivery is finalized; returns can no longer change");
};

// Driver or manager raises a return. Manager can include a decision (→ Awaiting Approval) or approve at once.
exports.createReturn = async (req, res) => {
  const key = h.idempotencyKey(req);
  if (key) {
    const existing = await ReturnRequest.findOne({ idempotencyKey: key });
    if (existing) return res.json({ success: true, data: existing, duplicate: true });
  }
  const b = req.body;
  const d = await loadDelivery(req, b.deliveryId, { allow: [ROLES.MANAGER, ROLES.DRIVER] });
  await lossNotFinal(d._id);
  const assessment = await DamageAssessment.findOne({ delivery: d._id });
  if (assessment.status !== AS.APPROVED) throw h.conflict("The damage assessment must be approved before a return is requested");
  const fishType = h.objectId(b.fishType, "fishType");
  const line = assessment.items.find((i) => String(i.fishType) === fishType);
  if (!line) throw h.badRequest("This fish type is not part of the delivery");
  const returnable = h.round2(line.damagedKg + line.rejectedKg);
  const already = await ReturnRequest.find({ delivery: d._id, fishType, status: { $ne: RS.REJECTED } }).lean();
  const used = h.sum(already, (r) => r.returnKg);
  const returnKg = h.num(b.returnKg, "returnKg", { allowZero: false, max: h.round2(returnable - used) });

  const isManager = req.user.role === ROLES.MANAGER;
  const decision = h.str(b.decision, "decision", { required: false, oneOf: RETURN_DECISIONS });
  let destination = { kind: "none" };
  const destIn = h.parseJson(b.destination, "destination"); // JSON string when sent as multipart with photos
  if (destIn) {
    destination = {
      kind: h.str(destIn.kind, "destination.kind", { oneOf: ["harbour", "supplier", "disposal_site", "inspection_centre", "none", "other"] }),
      harbour: destIn.harbour ? h.objectId(destIn.harbour, "destination.harbour") : null,
      address: h.str(destIn.address, "destination.address", { required: false, max: 300 }) || "",
    };
    if (destination.harbour && !(await Harbour.exists({ _id: destination.harbour }))) throw h.notFound("Harbour");
  }
  const r = new ReturnRequest({
    returnNumber: await h.nextNumber("RET"),
    delivery: d._id,
    fishType,
    fishName: line.fishName,
    damagedKg: line.damagedKg,
    returnKg,
    decision: decision || "other",
    decisionNote: h.str(b.decisionNote, "decisionNote", { required: false, max: 1000 }) || "",
    destination,
    reason: h.str(b.reason, "reason", { max: 1000 }),
    requestedBy: req.user._id,
    plannedDate: h.date(b.plannedDate, "plannedDate", { required: false }) || null,
    evidencePhotos: h.photoPaths(req),
    idempotencyKey: key,
  });
  push(r, RS.REQUESTED, req.user, r.reason);
  if (isManager && decision) {
    push(r, RS.AWAITING_APPROVAL, req.user, `Decision: ${decision}`);
    if (b.approveNow === true || b.approveNow === "true") {
      r.approvedBy = req.user._id;
      r.approvedAt = new Date();
      push(r, RS.APPROVED, req.user, "Approved");
    }
  }
  await r.save();
  await audit(req, { action: "return.create", entityType: "ReturnRequest", entityId: r._id, after: r });
  if (!isManager) notifyManagers({ type: "return_request", title: "Return request", message: `${d.deliveryNumber}: ${returnKg} kg of ${line.fishName}`, data: { returnId: r._id, deliveryId: d._id } });
  res.status(201).json({ success: true, data: r });
};

exports.listReturns = async (req, res) => {
  const filter = {};
  if (req.user.role === ROLES.DRIVER) filter.driver = req.user._id;
  if (req.query.status) filter.status = { $in: String(req.query.status).split(",") };
  if (req.query.delivery) filter.delivery = h.objectId(req.query.delivery, "delivery");
  if (req.query.decision) filter.decision = h.str(req.query.decision, "decision", { oneOf: RETURN_DECISIONS });
  const p = h.paginate(req.query, { sortable: ["createdAt", "returnKg", "status"] });
  const [items, total] = await Promise.all([
    ReturnRequest.find(filter)
      .populate("delivery", "deliveryNumber buyer")
      .populate("truck", "registrationNumber")
      .populate("driver", "name phone")
      .populate("destination.harbour", "name")
      .sort(p.sort)
      .skip(p.skip)
      .limit(p.limit)
      .lean(),
    ReturnRequest.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

const loadReturn = async (req, id) => {
  const r = await ReturnRequest.findById(h.objectId(id, "id"));
  if (!r) throw h.notFound("Return");
  if (req.user.role === ROLES.DRIVER && String(r.driver) !== String(req.user._id) && String(r.requestedBy) !== String(req.user._id)) throw h.notFound("Return");
  return r;
};

exports.getReturn = async (req, res) => {
  const r = await loadReturn(req, req.params.id);
  await r.populate([{ path: "delivery", select: "deliveryNumber" }, { path: "truck", select: "registrationNumber model" }, { path: "driver", select: "name phone" }, { path: "statusHistory.by", select: "name role" }]);
  const record = await ReturnRecord.findOne({ returnRequest: r._id }).lean();
  res.json({ success: true, data: { ...r.toObject(), record } });
};

// Manager sets/changes the decision and moves Requested → Awaiting Approval.
exports.decide = async (req, res) => {
  const r = await loadReturn(req, req.params.id);
  if (![RS.REQUESTED, RS.AWAITING_APPROVAL].includes(r.status)) throw h.conflict("The decision can only change before approval");
  const before = r.toObject();
  r.decision = h.str(req.body.decision, "decision", { oneOf: RETURN_DECISIONS });
  r.decisionNote = h.str(req.body.decisionNote, "decisionNote", { required: r.decision === "other", max: 1000 }) || "";
  if (req.body.destination) {
    r.destination = {
      kind: h.str(req.body.destination.kind, "destination.kind", { oneOf: ["harbour", "supplier", "disposal_site", "inspection_centre", "none", "other"] }),
      harbour: req.body.destination.harbour ? h.objectId(req.body.destination.harbour, "destination.harbour") : null,
      address: h.str(req.body.destination.address, "destination.address", { required: false, max: 300 }) || "",
    };
  }
  if (r.status === RS.REQUESTED) push(r, RS.AWAITING_APPROVAL, req.user, `Decision: ${r.decision}`);
  await r.save();
  await audit(req, { action: "return.decide", entityType: "ReturnRequest", entityId: r._id, before, after: r });
  res.json({ success: true, data: r });
};

exports.approve = async (req, res) => {
  const r = await loadReturn(req, req.params.id);
  if (r.status !== RS.AWAITING_APPROVAL) throw h.conflict("Set a decision before approving (status must be Awaiting Approval)");
  await lossNotFinal(r.delivery);
  r.approvedBy = req.user._id;
  r.approvedAt = new Date();
  push(r, RS.APPROVED, req.user, h.str(req.body.note, "note", { required: false, max: 500 }) || "Approved");
  await r.save();
  await audit(req, { action: "return.approve", entityType: "ReturnRequest", entityId: r._id, after: r });
  res.json({ success: true, data: r });
};

exports.reject = async (req, res) => {
  const r = await loadReturn(req, req.params.id);
  if (![RS.REQUESTED, RS.AWAITING_APPROVAL].includes(r.status)) throw h.conflict("Only unapproved returns can be rejected");
  const reason = h.str(req.body.reason, "reason", { max: 500 });
  push(r, RS.REJECTED, req.user, reason);
  await r.save();
  await audit(req, { action: "return.reject", entityType: "ReturnRequest", entityId: r._id, after: r, reason });
  res.json({ success: true, data: r });
};

// Assign a truck + driver, or mark it as riding back on the original truck (sharedJourney).
exports.assign = async (req, res) => {
  const r = await loadReturn(req, req.params.id);
  if (r.status !== RS.APPROVED) throw h.conflict("Only approved returns can be assigned");
  const before = r.toObject();
  const shared = req.body.sharedJourney === true;
  const delivery = await DeliveryAssignment.findById(r.delivery);
  if (shared) {
    r.sharedJourney = true;
    r.truck = delivery.truck;
    r.driver = delivery.driver;
  } else {
    const truck = await Truck.findById(h.objectId(req.body.truckId, "truckId"));
    if (!truck) throw h.notFound("Truck");
    if (BLOCKED_TRUCK_CONDITIONS.includes(truck.condition) || ["unavailable", "maintenance"].includes(truck.availability)) throw h.conflict("This truck is not available");
    if (truck.maxCapacityKg < r.returnKg) throw h.conflict("Truck capacity is too small for this return");
    const driver = await User.findOne({ _id: h.objectId(req.body.driverId, "driverId"), role: ROLES.DRIVER });
    if (!driver) throw h.notFound("Truck driver");
    const profile = await DriverProfile.findOne({ user: driver._id });
    if (!profile || profile.availability === "unavailable") throw h.conflict("Driver is unavailable");
    const start = h.date(req.body.plannedDate || r.plannedDate, "plannedDate");
    const end = new Date(start.getTime() + h.num(req.body.durationHours ?? 4, "durationHours", { allowZero: false, max: 240 }) * 3600000);
    const overlap = overlappingFilter(start, end);
    if (await DeliveryAssignment.exists({ ...overlap, $or: [{ truck: truck._id }, { driver: driver._id }] })) {
      throw h.conflict("Truck or driver has a delivery in that time window");
    }
    r.set({ sharedJourney: false, truck: truck._id, driver: driver._id, plannedDate: start });
  }
  push(r, RS.TRUCK_ASSIGNED, req.user, shared ? "Return on the original truck's return leg" : "Truck assigned");
  await r.save();
  await audit(req, { action: "return.assign", entityType: "ReturnRequest", entityId: r._id, before, after: r });
  notify([r.driver], { type: "return_assigned", title: "Return assignment", message: `${r.returnNumber}: carry ${r.returnKg} kg of ${r.fishName} back.`, data: { returnId: r._id } });
  res.json({ success: true, data: r });
};

exports.updateStatus = async (req, res) => {
  const r = await loadReturn(req, req.params.id);
  const status = h.str(req.body.status, "status", { oneOf: Object.values(RS) });
  if (req.user.role === ROLES.DRIVER && ![RS.IN_PROGRESS, RS.RETURNED_TO_HARBOUR].includes(status)) throw h.forbidden("Drivers can only report progress and arrival");
  if (!(TRANSITIONS[r.status] || []).includes(status)) throw h.conflict(`Can't move a return from "${r.status}" to "${status}"`);
  push(r, status, req.user, h.str(req.body.note, "note", { required: false, max: 500 }) || "");
  await r.save();
  await audit(req, { action: "return.status", entityType: "ReturnRequest", entityId: r._id, after: { status } });
  res.json({ success: true, data: r });
};

// Records the outcome. Optionally puts fish that passed inspection back into harbour stock.
exports.complete = async (req, res) => {
  const out = await h.withTransaction(async (session) => {
    const r = await ReturnRequest.findById(h.objectId(req.params.id, "id")).session(session);
    if (!r) throw h.notFound("Return");
    if (!COMPLETABLE.includes(r.status)) throw h.conflict(`A return can't be completed from "${r.status}"`);
    if (r.status === RS.APPROVED && !["dispose", "total_loss", "other"].includes(r.decision)) {
      throw h.conflict("This return needs a truck or inspection step before completion");
    }
    const b = req.body;
    const returnedKg = h.num(b.returnedKg, "returnedKg", { required: false, max: r.returnKg }) || 0;
    const disposedKg = h.num(b.disposedKg, "disposedKg", { required: false, max: r.returnKg }) || 0;
    if (returnedKg + disposedKg > r.returnKg + 0.01) throw h.badRequest("Returned + disposed can't exceed the return quantity");
    const restockKg = h.num(b.restockKg, "restockKg", { required: false, max: returnedKg }) || 0;
    const [record] = await ReturnRecord.create(
      [
        {
          returnRequest: r._id,
          returnedKg,
          disposedKg,
          inspectionResult: h.str(b.inspectionResult, "inspectionResult", { required: false, max: 1000 }) || "",
          recoveryValue: h.num(b.recoveryValue, "recoveryValue", { required: false }) || 0,
          notes: h.str(b.notes, "notes", { required: false, max: 1000 }) || "",
          photos: h.photoPaths(req),
          recordedBy: req.user._id,
        },
      ],
      { session: session || undefined }
    );
    if (restockKg > 0) {
      const harbourId = r.destination.harbour || (await DeliveryAssignment.findById(r.delivery).session(session)).harbour;
      const order = await TransportOrder.findOne({ delivery: r.delivery }).session(session);
      const price = h.num(b.restockPricePerKg, "restockPricePerKg");
      await FishInventory.create(
        [{ fishType: r.fishType, harbour: harbourId, availableKg: restockKg, pricePerKg: price, source: "return", notes: `From return ${r.returnNumber} (order ${order?.orderNumber || ""})`, createdBy: req.user._id }],
        { session: session || undefined }
      );
    }
    push(r, RS.COMPLETED, req.user, "Return completed");
    await r.save({ session });
    await audit(req, { action: "return.complete", entityType: "ReturnRecord", entityId: record._id, after: record }, session);
    return { r, record };
  });
  res.json({ success: true, data: out });
};
