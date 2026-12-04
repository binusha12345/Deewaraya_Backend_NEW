// Driver damage report, delivery completion report, buyer verification and the manager's
// final damage assessment (which generates the invoice and completes the delivery).
const {
  TransportOrder, Truck, DriverProfile, DeliveryAssignment, DeliveryRecord, LoadingRecord, GpsPoint,
  DriverDamageReport, BuyerVerification, DamageAssessment, Invoice, BuyerProfile, LossAssessment,
} = require("../../models/transport");
const User = require("../../models/User");
const { calculateTripDistanceKm } = require("../../utils/tripDistance");
const h = require("../../services/transport/helpers");
const calc = require("../../services/transport/calculations");
const { audit } = require("../../services/transport/audit");
const { notify, notifyManagers, emitDelivery } = require("../../services/transport/notify");
const { getSettings } = require("../../services/transport/inventory");
const { loadDelivery, assertNotLocked } = require("../../services/transport/access");
const {
  ORDER_STATUS: OS, DELIVERY_STATUS: DS, ROLES, DAMAGE_REASONS, ASSESSMENT_STATUS: AS, RESPONSIBILITY_PARTIES,
} = require("../../services/transport/constants");

const loadingFor = async (deliveryId, session) => {
  const loading = await LoadingRecord.findOne({ delivery: deliveryId }).session(session || null);
  if (!loading) throw h.conflict("No loading record exists for this delivery");
  return loading;
};

// ---------- Driver ----------
exports.submitDriverDamageReport = async (req, res) => {
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.DRIVER] });
  if (String(d.driver) !== String(req.user._id)) throw h.forbidden("Only the assigned driver can report damage");
  if (d.status !== DS.ARRIVED) throw h.conflict("Damage can be recorded once the truck has arrived at the destination");
  if (await DriverDamageReport.exists({ delivery: d._id })) throw h.conflict("A damage report was already submitted for this delivery");
  const loading = await loadingFor(d._id);
  const raw = h.parseJson(req.body.items, "items") || [];
  const items = loading.items.map((li) => {
    const r = raw.find((x) => String(x.fishType) === String(li.fishType)) || { damagedKg: 0 };
    return {
      fishType: li.fishType,
      fishName: li.fishName,
      loadedKg: li.loadedKg,
      damagedKg: h.num(r.damagedKg, `${li.fishName} damagedKg`, { max: li.loadedKg }),
    };
  });
  const totalDamagedKg = h.sum(items, (i) => i.damagedKg);
  const photos = h.photoPaths(req);
  if (totalDamagedKg > 0 && !photos.length) throw h.badRequest("Photographs are required when damaged fish are reported");
  const report = await DriverDamageReport.create({
    delivery: d._id,
    driver: req.user._id,
    items,
    totalLoadedKg: loading.totalLoadedKg,
    totalDamagedKg,
    reason: totalDamagedKg > 0 ? h.str(req.body.reason, "reason", { oneOf: DAMAGE_REASONS }) : h.str(req.body.reason, "reason", { required: false, oneOf: DAMAGE_REASONS }) || "Unknown reasons",
    description: h.str(req.body.description, "description", { required: totalDamagedKg > 0, max: 2000 }) || "",
    photos,
    observedAt: h.date(req.body.observedAt, "observedAt", { required: false }) || new Date(),
  });
  await DamageAssessment.updateOne({ delivery: d._id, status: AS.AWAITING_DRIVER }, { status: AS.AWAITING_BUYER });
  await audit(req, { action: "damage.driverReport", entityType: "DriverDamageReport", entityId: report._id, after: report });
  if (totalDamagedKg > 0) {
    notifyManagers({
      type: "driver_damage_report",
      title: "Driver damage report",
      message: `${d.deliveryNumber}: driver reported ${totalDamagedKg} kg damaged (${report.reason}).`,
      data: { deliveryId: d._id },
    });
  }
  res.status(201).json({ success: true, data: report });
};

// Driver's final handover report. Completion itself still requires buyer verification + manager approval.
exports.submitCompletionReport = async (req, res) => {
  const result = await h.withTransaction(async (session) => {
    const d = await loadDelivery(req, req.params.id, { session, allow: [ROLES.DRIVER] });
    if (String(d.driver) !== String(req.user._id)) throw h.forbidden("Only the assigned driver can submit this");
    if (d.status !== DS.ARRIVED) throw h.conflict("The truck must be marked as arrived first");
    if (!(await DriverDamageReport.exists({ delivery: d._id }).session(session))) throw h.conflict("Submit the fish condition / damage report first");
    const record = await DeliveryRecord.findOne({ delivery: d._id }).session(session);
    if (record.handover.submittedAt) throw h.conflict("The completion report was already submitted");
    const truck = await Truck.findById(d.truck).session(session);
    const b = req.body;
    if (b.endFuelL !== undefined) {
      record.endFuelL = h.num(b.endFuelL, "endFuelL", { max: truck.fuelTankCapacityL });
      truck.currentFuelL = record.endFuelL;
    }
    if (b.endOdometerKm !== undefined) {
      record.endOdometerKm = h.num(b.endOdometerKm, "endOdometerKm");
      if (record.startOdometerKm != null && record.endOdometerKm < record.startOdometerKm) throw h.badRequest("endOdometerKm is less than the starting odometer");
      truck.odometerKm = record.endOdometerKm;
    }
    // Distance: driver-entered > odometer difference > GPS track (existing tripDistance utility).
    if (b.actualDistanceKm !== undefined) record.actualDistanceKm = h.num(b.actualDistanceKm, "actualDistanceKm");
    else if (record.startOdometerKm != null && record.endOdometerKm != null) record.actualDistanceKm = h.round2(record.endOdometerKm - record.startOdometerKm);
    else {
      const pts = await GpsPoint.find({ delivery: d._id }).sort("recordedAt").select("latitude longitude recordedAt").lean();
      record.actualDistanceKm = pts.length > 1 ? h.round2(calculateTripDistanceKm(pts)) : null;
    }
    record.handover = {
      submittedAt: new Date(),
      receiverName: h.str(b.receiverName, "receiverName", { required: false, max: 100 }) || "",
      notes: h.str(b.notes, "notes", { required: false, max: 1000 }) || "",
    };
    await record.save({ session });
    truck.availability = "available";
    await truck.save({ session });
    await DriverProfile.updateOne({ user: d.driver }, { availability: "available" }, { session: session || undefined });
    const order = await TransportOrder.findById(d.order).session(session);
    if (order.status === OS.ARRIVED) {
      order.status = OS.AWAITING_VERIFICATION;
      order.statusHistory.push({ status: OS.AWAITING_VERIFICATION, by: req.user._id, note: "Driver handover submitted" });
      await order.save({ session });
    }
    await audit(req, { action: "delivery.handover", entityType: "DeliveryRecord", entityId: record._id, after: record }, session);
    return { d, record };
  });
  notify([result.d.buyer], { type: "verification_required", title: "Please verify your delivery", message: `Check the fish from ${result.d.deliveryNumber} and confirm the quantities.`, data: { deliveryId: result.d._id } });
  res.json({ success: true, data: result.record });
};

// ---------- Buyer ----------
exports.submitBuyerVerification = async (req, res) => {
  const settings = await getSettings();
  const out = await h.withTransaction(async (session) => {
    const d = await loadDelivery(req, req.params.id, { session, allow: [ROLES.BUYER] });
    if (d.status !== DS.ARRIVED) throw h.conflict("Verification is available once the delivery has arrived");
    if (await BuyerVerification.exists({ delivery: d._id }).session(session)) throw h.conflict("You already verified this delivery");
    const driverReport = await DriverDamageReport.findOne({ delivery: d._id }).session(session);
    if (!driverReport) throw h.conflict("Waiting for the driver to record the fish condition");
    const loading = await loadingFor(d._id, session);
    const order = await TransportOrder.findById(d.order).session(session);

    const decision = h.str(req.body.decision, "decision", { oneOf: ["accept", "partial", "reject"] });
    const raw = h.parseJson(req.body.items, "items");
    if (!Array.isArray(raw)) throw h.badRequest("items are required");
    const errors = [];
    const items = loading.items.map((li) => {
      const r = raw.find((x) => String(x.fishType) === String(li.fishType));
      if (!r) throw h.badRequest(`Verification for ${li.fishName} is required`);
      const it = {
        fishType: li.fishType,
        fishName: li.fishName,
        receivedKg: h.num(r.receivedKg, `${li.fishName} receivedKg`),
        goodKg: h.num(r.goodKg, `${li.fishName} goodKg`),
        damagedKg: h.num(r.damagedKg, `${li.fishName} damagedKg`),
        missingKg: h.num(r.missingKg, `${li.fishName} missingKg`),
        rejectedKg: h.num(r.rejectedKg, `${li.fishName} rejectedKg`, { required: false }) || 0,
      };
      if (decision === "reject") it.rejectedKg = it.goodKg; // rejecting the delivery refuses all good fish
      if (decision === "accept" && it.rejectedKg > 0) errors.push(`${li.fishName}: choose "partial" if you are rejecting some fish`);
      errors.push(...calc.validateVerificationItem(it, li.loadedKg));
      return it;
    });
    if (errors.length) throw h.badRequest("Verification quantities don't add up", { errors });
    const photos = h.photoPaths(req);
    const hasProblem = items.some((i) => i.damagedKg > 0 || i.rejectedKg > 0);
    if (hasProblem && !photos.length) throw h.badRequest("Photographs are required when reporting damaged or rejected fish");

    const [verification] = await BuyerVerification.create(
      [
        {
          delivery: d._id,
          buyer: req.user._id,
          items,
          decision,
          damageReason: h.str(req.body.damageReason, "damageReason", { required: false, oneOf: DAMAGE_REASONS }) || null,
          comments: h.str(req.body.comments, "comments", { required: false, max: 2000 }) || "",
          photos,
        },
      ],
      { session: session || undefined }
    );

    const priceOf = new Map(order.items.map((i) => [String(i.fishType), i.approvedPricePerKg ?? i.expectedPricePerKg]));
    const loadedOf = new Map(loading.items.map((i) => [String(i.fishType), i.loadedKg]));
    const computed = calc.computeAssessment(
      items.map((i) => ({ ...i, loadedKg: loadedOf.get(String(i.fishType)), pricePerKg: priceOf.get(String(i.fishType)) }))
    );
    const discrepancy = calc.detectDiscrepancies({
      loadingItems: loading.items,
      driverItems: driverReport.items,
      buyerItems: items,
      toleranceKg: settings.discrepancyToleranceKg,
    });
    const assessment = await DamageAssessment.findOne({ delivery: d._id }).session(session);
    assessment.set({
      basis: "buyer",
      items: computed.items,
      totals: computed.totals,
      discrepancy,
      status: discrepancy.flagged ? AS.FLAGGED : AS.PENDING_APPROVAL,
    });
    await assessment.save({ session });
    if (order.status === OS.ARRIVED) {
      order.status = OS.AWAITING_VERIFICATION;
      order.statusHistory.push({ status: OS.AWAITING_VERIFICATION, by: req.user._id, note: "Buyer verification submitted" });
      await order.save({ session });
    }
    await audit(req, { action: "damage.buyerVerification", entityType: "BuyerVerification", entityId: verification._id, after: verification }, session);

    let finalized = null;
    if (!discrepancy.flagged && settings.autoApproveMatchingReports) {
      finalized = await finalizeAssessment({ req, delivery: d, assessment, order, session, note: "Auto-approved: driver and buyer reports match" });
    }
    return { d, verification, assessment, finalized };
  });

  const { d, assessment } = out;
  const t = assessment.totals;
  notifyManagers({
    type: assessment.discrepancy.flagged ? "damage_discrepancy" : "buyer_damage_report",
    title: assessment.discrepancy.flagged ? "Damage reports differ — review needed" : "Buyer verification submitted",
    message: `${d.deliveryNumber}: accepted ${t.acceptedKg} kg, damaged ${t.damagedKg} kg, missing ${t.missingKg} kg.`,
    data: { deliveryId: d._id },
  });
  if (out.finalized) afterFinalizeNotifications(d, out.finalized);
  res.status(201).json({ success: true, data: { verification: out.verification, assessment, invoice: out.finalized?.invoice || null } });
};

// ---------- Manager ----------
const buildInvoice = async ({ delivery, order, assessment, settings, session }) => {
  const buyer = await User.findById(order.buyer).select("name email phone address").session(session || null).lean();
  const profile = await BuyerProfile.findOne({ user: order.buyer }).session(session || null).lean();
  const lines = assessment.items.map((i) => ({
    fishType: i.fishType,
    fishName: i.fishName,
    pricePerKg: i.pricePerKg,
    loadedKg: i.loadedKg,
    acceptedKg: i.acceptedKg,
    damagedKg: i.damagedKg,
    missingKg: i.missingKg,
    rejectedKg: i.rejectedKg,
    acceptedValue: i.acceptedValue,
  }));
  const totals = calc.computeInvoiceTotals(lines, []);
  const dueDate = new Date(Date.now() + (settings.paymentDueDays || 0) * 86400000);
  const [invoice] = await Invoice.create(
    [
      {
        invoiceNumber: await h.nextNumber("INV", session),
        delivery: delivery._id,
        order: order._id,
        buyer: order.buyer,
        buyerSnapshot: { name: buyer?.name, email: buyer?.email, phone: buyer?.phone, businessName: profile?.businessName || "", address: order.destination.address },
        lines,
        totals,
        paymentStatus: calc.computePaymentStatus({ finalPayable: totals.finalPayable, dueDate }),
        dueDate,
      },
    ],
    { session: session || undefined }
  );
  return invoice;
};

// Approves the final figures, generates the invoice and completes the delivery & order.
const finalizeAssessment = async ({ req, delivery, assessment, order, session, note }) => {
  const settings = await getSettings();
  assessment.status = AS.APPROVED;
  assessment.approvedBy = req.user.role === ROLES.MANAGER ? req.user._id : null;
  assessment.approvedAt = new Date();
  assessment.managerNote = note || "";
  await assessment.save({ session });

  const invoice = await buildInvoice({ delivery, order, assessment, settings, session });
  const t = assessment.totals;
  const finalStatus = t.acceptedKg <= 0 ? OS.REJECTED : t.acceptedKg < t.loadedKg || t.acceptedKg < order.totalQuantityKg ? OS.PARTIALLY_ACCEPTED : OS.COMPLETED;
  order.status = finalStatus;
  order.statusHistory.push({ status: finalStatus, by: req.user._id, note: `Accepted ${t.acceptedKg} kg of ${t.loadedKg} kg loaded` });
  await order.save({ session });

  delivery.status = DS.COMPLETED;
  delivery.locked = true;
  await delivery.save({ session });
  await DeliveryRecord.updateOne({ delivery: delivery._id }, { completedAt: new Date() }, { session: session || undefined });
  // Release truck and driver if the handover report wasn't submitted.
  await Truck.updateOne({ _id: delivery.truck, availability: "in_use" }, { availability: "available" }, { session: session || undefined });
  await DriverProfile.updateOne({ user: delivery.driver, availability: "on_delivery" }, { availability: "available" }, { session: session || undefined });
  await LossAssessment.updateOne({ delivery: delivery._id }, { $setOnInsert: { delivery: delivery._id } }, { upsert: true, session: session || undefined });

  await audit(req, { action: "damage.approve", entityType: "DamageAssessment", entityId: assessment._id, after: assessment, reason: note }, session);
  await audit(req, { action: "invoice.create", entityType: "Invoice", entityId: invoice._id, after: invoice }, session);
  return { invoice, orderStatus: finalStatus };
};

const afterFinalizeNotifications = (delivery, { invoice, orderStatus }) => {
  notify([delivery.buyer], { type: "delivery_completed", title: "Delivery completed", message: `${delivery.deliveryNumber} is ${orderStatus.toLowerCase()}.`, data: { deliveryId: delivery._id } });
  notify([delivery.buyer], { type: "payment_updated", title: "Invoice ready", message: `Invoice ${invoice.invoiceNumber}: LKR ${invoice.totals.finalPayable.toLocaleString()} payable.`, data: { invoiceId: invoice._id } });
  notify([delivery.driver], { type: "delivery_completed", title: "Delivery completed", message: `${delivery.deliveryNumber} has been closed.`, data: { deliveryId: delivery._id } });
  emitDelivery(delivery._id, "delivery:status", { status: DS.COMPLETED });
};

exports.getAssessment = async (req, res) => {
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.MANAGER, ROLES.BUYER] });
  const [assessment, driverReport, verification, loading] = await Promise.all([
    DamageAssessment.findOne({ delivery: d._id }).lean(),
    req.user.role === ROLES.MANAGER ? DriverDamageReport.findOne({ delivery: d._id }).lean() : null,
    BuyerVerification.findOne({ delivery: d._id }).lean(),
    LoadingRecord.findOne({ delivery: d._id }).lean(),
  ]);
  res.json({ success: true, data: { assessment, driverReport, buyerVerification: verification, loading } });
};

// Manager picks the final figures: buyer's (default), driver's damage figures, or custom per-item values.
exports.approveAssessment = async (req, res) => {
  const basis = h.str(req.body.basis, "basis", { required: false, oneOf: ["buyer", "driver", "manager"] }) || "buyer";
  const note = h.str(req.body.note, "note", { required: basis !== "buyer", max: 1000 }) || "";
  const out = await h.withTransaction(async (session) => {
    const d = await loadDelivery(req, req.params.id, { session, allow: [ROLES.MANAGER] });
    assertNotLocked(d);
    const assessment = await DamageAssessment.findOne({ delivery: d._id }).session(session);
    if (![AS.FLAGGED, AS.PENDING_APPROVAL].includes(assessment.status)) {
      throw h.conflict(`Assessment can't be approved in status "${assessment.status}" (buyer verification is required first)`);
    }
    const order = await TransportOrder.findById(d.order).session(session);
    const before = assessment.toObject();

    if (basis !== "buyer") {
      const loading = await loadingFor(d._id, session);
      const verification = await BuyerVerification.findOne({ delivery: d._id }).session(session);
      const driverReport = await DriverDamageReport.findOne({ delivery: d._id }).session(session);
      const custom = basis === "manager" ? h.parseJson(req.body.items, "items") : null;
      if (basis === "manager" && !Array.isArray(custom)) throw h.badRequest("items are required for manager figures");
      const errors = [];
      const lines = assessment.items.map((a) => {
        const loadedKg = loading.items.find((l) => String(l.fishType) === String(a.fishType)).loadedKg;
        const v = verification.items.find((x) => String(x.fishType) === String(a.fishType));
        let line;
        if (basis === "driver") {
          const dr = driverReport.items.find((x) => String(x.fishType) === String(a.fishType));
          const damagedKg = dr.damagedKg;
          const missingKg = Math.min(v.missingKg, h.round2(loadedKg - damagedKg));
          const goodKg = h.round2(loadedKg - damagedKg - missingKg);
          line = { damagedKg, missingKg, goodKg, rejectedKg: Math.min(v.rejectedKg, goodKg) };
        } else {
          const c = custom.find((x) => String(x.fishType) === String(a.fishType));
          if (!c) throw h.badRequest(`Figures for ${a.fishName} are required`);
          line = {
            goodKg: h.num(c.goodKg, `${a.fishName} goodKg`),
            damagedKg: h.num(c.damagedKg, `${a.fishName} damagedKg`),
            missingKg: h.num(c.missingKg, `${a.fishName} missingKg`),
            rejectedKg: h.num(c.rejectedKg, `${a.fishName} rejectedKg`, { required: false }) || 0,
          };
          errors.push(...calc.validateVerificationItem({ ...line, fishName: a.fishName, receivedKg: h.round2(line.goodKg + line.damagedKg) }, loadedKg));
        }
        return { fishType: a.fishType, fishName: a.fishName, pricePerKg: a.pricePerKg, loadedKg, ...line };
      });
      if (errors.length) throw h.badRequest("Figures don't add up", { errors });
      const computed = calc.computeAssessment(lines);
      assessment.set({ basis, items: computed.items, totals: computed.totals });
    }
    const finalized = await finalizeAssessment({ req, delivery: d, assessment, order, session, note });
    await audit(req, { action: "damage.approve.figures", entityType: "DamageAssessment", entityId: assessment._id, before, after: assessment, reason: note }, session);
    return { d, assessment, finalized };
  });
  afterFinalizeNotifications(out.d, out.finalized);
  res.json({ success: true, data: { assessment: out.assessment, invoice: out.finalized.invoice } });
};

exports.setResponsibility = async (req, res) => {
  const party = h.str(req.body.party, "party", { oneOf: RESPONSIBILITY_PARTIES });
  const note = h.str(req.body.note, "note", { required: false, max: 1000 }) || "";
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.MANAGER] });
  const assessment = await DamageAssessment.findOne({ delivery: d._id });
  if (assessment.status !== AS.APPROVED) throw h.conflict("Approve the damage assessment before setting responsibility");
  const loss = await LossAssessment.findOne({ delivery: d._id });
  if (loss?.status === "finalized") throw h.conflict("The financial loss is already finalized");
  const shares = party === "Shared Responsibility" ? (Array.isArray(req.body.shares) ? req.body.shares : []) : [];
  // Validates the split (throws on bad totals); amount 0 is just a dry run.
  try {
    if (party !== "Undetermined") calc.allocateResponsibility(0, { party, shares: shares.map((s) => ({ party: s.party, percent: Number(s.percent) })) });
  } catch (e) {
    throw h.badRequest(e.message);
  }
  const before = assessment.toObject();
  assessment.responsibility = {
    party,
    shares: shares.map((s) => ({ party: s.party, percent: h.num(s.percent, "percent", { max: 100 }) })),
    approved: party !== "Undetermined",
    approvedBy: party !== "Undetermined" ? req.user._id : null,
    approvedAt: party !== "Undetermined" ? new Date() : null,
    note,
  };
  await assessment.save();
  await audit(req, { action: "damage.responsibility", entityType: "DamageAssessment", entityId: assessment._id, before: before.responsibility, after: assessment.responsibility, reason: note });
  res.json({ success: true, data: assessment });
};

exports.listDamageReports = async (req, res) => {
  const filter = {};
  if (req.query.status) filter.status = { $in: String(req.query.status).split(",") };
  if (req.query.flagged === "true") filter["discrepancy.flagged"] = true;
  if (req.query.withDamage === "true") filter["totals.damagedKg"] = { $gt: 0 };
  const p = h.paginate(req.query, { sortable: ["createdAt", "updatedAt"], defaultSort: "-updatedAt" });
  const [items, total] = await Promise.all([
    DamageAssessment.find(filter)
      .populate({ path: "delivery", select: "deliveryNumber status buyer driver truck", populate: [{ path: "buyer", select: "name" }, { path: "driver", select: "name" }, { path: "truck", select: "registrationNumber" }] })
      .populate("order", "orderNumber destination")
      .sort(p.sort)
      .skip(p.skip)
      .limit(p.limit)
      .lean(),
    DamageAssessment.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

module.exports.finalizeAssessment = finalizeAssessment;
