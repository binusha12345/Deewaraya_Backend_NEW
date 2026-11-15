// Expenses, transport cost breakdowns, financial loss, invoices, payments and settings.
const {
  ExpenseRecord, ReturnRequest, ReturnRecord, DamageAssessment, DeliveryAssignment, DeliveryRecord, LoadingRecord,
  LossAssessment, Invoice, PaymentRecord, TransportSetting,
} = require("../../models/transport");
const h = require("../../services/transport/helpers");
const calc = require("../../services/transport/calculations");
const { audit } = require("../../services/transport/audit");
const { notify, notifyManagers } = require("../../services/transport/notify");
const { getSettings } = require("../../services/transport/inventory");
const { loadDelivery } = require("../../services/transport/access");
const { ROLES, EXPENSE_CATEGORIES, EXPENSE_SCOPES, ASSESSMENT_STATUS: AS, RETURN_STATUS: RS } = require("../../services/transport/constants");

// Journey costs that a shared-journey return must never be charged for again.
const JOURNEY_CATEGORIES = ["fuel", "driver_payment", "vehicle_operating", "maintenance_allocation", "ferry", "toll"];

const assertLossOpen = async (deliveryId, session) => {
  const loss = await LossAssessment.findOne({ delivery: deliveryId }).session(session || null).lean();
  if (loss?.status === "finalized") throw h.conflict("The financial loss for this delivery is finalized; expenses are locked");
};

// ---------- Expenses ----------
exports.addExpense = async (req, res) => {
  const key = h.idempotencyKey(req);
  if (key) {
    const existing = await ExpenseRecord.findOne({ idempotencyKey: key });
    if (existing) return res.json({ success: true, data: existing, duplicate: true });
  }
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.DRIVER, ROLES.MANAGER] });
  if (req.user.role === ROLES.DRIVER && String(d.driver) !== String(req.user._id)) throw h.forbidden();
  if (d.status === "Cancelled") throw h.conflict("Can't add expenses to a cancelled delivery");
  await assertLossOpen(d._id);
  const b = req.body;
  const scope = h.str(b.scope, "scope", { required: false, oneOf: EXPENSE_SCOPES }) || "delivery";
  const category = h.str(b.category, "category", { oneOf: EXPENSE_CATEGORIES });
  if (req.user.role === ROLES.DRIVER && ["driver_payment", "maintenance_allocation"].includes(category)) {
    throw h.forbidden("Only a manager can record driver payments or maintenance allocations");
  }

  let returnRequest = null;
  if (scope === "return") {
    returnRequest = await ReturnRequest.findOne({ _id: h.objectId(b.returnRequest, "returnRequest"), delivery: d._id });
    if (!returnRequest) throw h.notFound("Return for this delivery");
    if (returnRequest.sharedJourney && JOURNEY_CATEGORIES.includes(category)) {
      throw h.conflict(
        `This return rides on the original truck's journey, so "${category}" is already covered as a shared delivery expense. Record only extra handling costs (loading, unloading, harbour, other).`
      );
    }
  }

  let amount;
  let fuel;
  if (category === "fuel") {
    const fuelIn = h.parseJson(b.fuel, "fuel") || {}; // JSON string when sent as multipart with receipts
    fuel = {
      startL: h.num(fuelIn.startL, "fuel.startL"),
      purchasedL: h.num(fuelIn.purchasedL, "fuel.purchasedL", { required: false }) || 0,
      endL: h.num(fuelIn.endL, "fuel.endL"),
      pricePerLitre: h.num(fuelIn.pricePerLitre, "fuel.pricePerLitre", { allowZero: false }),
    };
    try {
      const f = calc.computeFuel(fuel);
      fuel.consumedL = f.consumedL;
      amount = f.cost;
    } catch (e) {
      throw h.badRequest(e.message);
    }
    // One fuel calculation per journey scope to avoid double-counting fuel.
    const dupFuel = await ExpenseRecord.exists({ delivery: d._id, category: "fuel", scope, returnRequest: returnRequest?._id || null, status: { $ne: "rejected" } });
    if (dupFuel) throw h.conflict("A fuel calculation already exists for this journey. Ask a manager to reject it before submitting a new one.");
  } else {
    amount = h.num(b.amount, "amount", { allowZero: false, max: 100000000 });
  }
  const description = h.str(b.description, "description", { required: category === "other", max: 500 }) || "";

  // Duplicate guard: same person, delivery, category, amount within 10 minutes.
  const dup = await ExpenseRecord.exists({
    delivery: d._id,
    category,
    amount,
    recordedBy: req.user._id,
    createdAt: { $gte: new Date(Date.now() - 10 * 60000) },
  });
  if (dup) throw h.conflict("This expense looks like a duplicate of one you just recorded");

  const isManager = req.user.role === ROLES.MANAGER;
  const expense = await ExpenseRecord.create({
    delivery: d._id,
    returnRequest: returnRequest?._id || null,
    scope,
    category,
    amount,
    description,
    fuel,
    photos: h.photoPaths(req),
    status: isManager ? "approved" : "submitted",
    recordedBy: req.user._id,
    reviewedBy: isManager ? req.user._id : null,
    reviewedAt: isManager ? new Date() : null,
    incurredAt: h.date(b.incurredAt, "incurredAt", { required: false }) || new Date(),
    idempotencyKey: key,
  });
  await audit(req, { action: "expense.create", entityType: "ExpenseRecord", entityId: expense._id, after: expense });
  if (!isManager) notifyManagers({ type: "expense_submitted", title: "Expense submitted", message: `${d.deliveryNumber}: ${category} LKR ${amount.toLocaleString()}`, data: { deliveryId: d._id, expenseId: expense._id } });
  res.status(201).json({ success: true, data: expense });
};

exports.listExpenses = async (req, res) => {
  const filter = {};
  if (req.user.role === ROLES.DRIVER) filter.recordedBy = req.user._id;
  if (req.query.delivery) filter.delivery = h.objectId(req.query.delivery, "delivery");
  if (req.query.status) filter.status = h.str(req.query.status, "status", { oneOf: ["submitted", "approved", "rejected"] });
  if (req.query.category) filter.category = h.str(req.query.category, "category", { oneOf: EXPENSE_CATEGORIES });
  if (req.query.scope) filter.scope = h.str(req.query.scope, "scope", { oneOf: EXPENSE_SCOPES });
  if (req.query.from || req.query.to) {
    filter.incurredAt = {};
    if (req.query.from) filter.incurredAt.$gte = h.date(req.query.from, "from");
    if (req.query.to) filter.incurredAt.$lte = h.date(req.query.to, "to");
  }
  const p = h.paginate(req.query, { sortable: ["createdAt", "amount", "incurredAt"] });
  const [items, total] = await Promise.all([
    ExpenseRecord.find(filter).populate({ path: "delivery", select: "deliveryNumber truck", populate: { path: "truck", select: "registrationNumber" } }).populate("recordedBy", "name role").sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    ExpenseRecord.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

exports.reviewExpense = async (req, res) => {
  const status = h.str(req.body.status, "status", { oneOf: ["approved", "rejected"] });
  const expense = await ExpenseRecord.findById(h.objectId(req.params.expenseId, "expenseId"));
  if (!expense) throw h.notFound("Expense");
  await assertLossOpen(expense.delivery);
  if (expense.status === status) return res.json({ success: true, data: expense });
  const before = expense.toObject();
  expense.status = status;
  expense.reviewedBy = req.user._id;
  expense.reviewedAt = new Date();
  expense.reviewNote = h.str(req.body.note, "note", { required: status === "rejected", max: 500 }) || "";
  await expense.save();
  await audit(req, { action: `expense.${status}`, entityType: "ExpenseRecord", entityId: expense._id, before, after: expense, reason: expense.reviewNote });
  notify([expense.recordedBy], { type: "expense_reviewed", title: `Expense ${status}`, message: `${expense.category} LKR ${expense.amount.toLocaleString()} was ${status}.`, data: { expenseId: expense._id } });
  res.json({ success: true, data: expense });
};

const costBreakdown = async (deliveryId) => {
  const [expenses, loading, record, d] = await Promise.all([
    ExpenseRecord.find({ delivery: deliveryId }).lean(),
    LoadingRecord.findOne({ delivery: deliveryId }).lean(),
    DeliveryRecord.findOne({ delivery: deliveryId }).lean(),
    DeliveryAssignment.findById(deliveryId).lean(),
  ]);
  const distanceKm = record?.actualDistanceKm ?? null;
  return {
    ...calc.computeCosts(expenses, { loadedKg: loading?.totalLoadedKg || 0, distanceKm: distanceKm || 0 }),
    loadedKg: loading?.totalLoadedKg || 0,
    distanceKm,
    distanceSource: distanceKm != null ? "actual" : null,
    estimatedDistanceKm: d?.estimatedDistanceKm ?? null,
  };
};

exports.getCosts = async (req, res) => {
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.MANAGER, ROLES.DRIVER] });
  res.json({ success: true, data: await costBreakdown(d._id) });
};

// ---------- Financial loss ----------
const lossFigures = async (deliveryId) => {
  const [assessment, costs, loss, returns, invoice] = await Promise.all([
    DamageAssessment.findOne({ delivery: deliveryId }).lean(),
    costBreakdown(deliveryId),
    LossAssessment.findOne({ delivery: deliveryId }).lean(),
    ReturnRequest.find({ delivery: deliveryId }).select("_id status returnNumber").lean(),
    Invoice.findOne({ delivery: deliveryId }).lean(),
  ]);
  const records = await ReturnRecord.find({ returnRequest: { $in: returns.map((r) => r._id) } }).lean();
  const returnRecoveries = h.sum(records, (r) => r.recoveryValue);
  const approved = assessment?.status === AS.APPROVED;
  const t = approved ? assessment.totals : {};
  const figures = calc.computeLoss({
    damagedValue: t.damageValue || 0,
    missingValue: t.missingValue || 0,
    deliveryCost: costs.deliveryCost,
    returnCost: costs.returnCost,
    otherApprovedLosses: loss?.otherApprovedLosses || 0,
    recoveries: h.round2((loss?.recoveries || 0) + returnRecoveries),
    insuranceCompensation: loss?.insuranceCompensation || 0,
    supplierCompensation: loss?.supplierCompensation || 0,
  });
  return {
    assessmentApproved: approved,
    responsibility: assessment?.responsibility || null,
    figures,
    returnRecoveries,
    costs,
    buyerPayment: invoice ? { invoiceId: invoice._id, finalPayable: invoice.totals.finalPayable, amountPaid: invoice.amountPaid, refunds: invoice.totals.refunds, paymentStatus: invoice.paymentStatus } : null,
    openReturns: returns.filter((r) => ![RS.COMPLETED, RS.REJECTED].includes(r.status)).map((r) => r.returnNumber),
    pendingExpenses: costs.pendingApprovalTotal,
    loss,
  };
};

exports.getLoss = async (req, res) => {
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.MANAGER] });
  const data = await lossFigures(d._id);
  // Show the frozen snapshot once finalized, so later edits elsewhere can't silently change it.
  if (data.loss?.status === "finalized") data.figures = data.loss.snapshot.figures;
  res.json({ success: true, data });
};

exports.updateLoss = async (req, res) => {
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.MANAGER] });
  const loss = (await LossAssessment.findOne({ delivery: d._id })) || new LossAssessment({ delivery: d._id });
  if (loss.status === "finalized") throw h.conflict("Loss is finalized");
  const before = loss.toObject();
  for (const f of ["otherApprovedLosses", "recoveries", "insuranceCompensation", "supplierCompensation"]) {
    if (req.body[f] !== undefined) loss[f] = h.num(req.body[f], f);
  }
  if (req.body.notes !== undefined) loss.notes = h.str(req.body.notes, "notes", { required: false, max: 2000 }) || "";
  await loss.save();
  await audit(req, { action: "loss.update", entityType: "LossAssessment", entityId: loss._id, before, after: loss });
  res.json({ success: true, data: await lossFigures(d._id) });
};

exports.finalizeLoss = async (req, res) => {
  const d = await loadDelivery(req, req.params.id, { allow: [ROLES.MANAGER] });
  const result = await h.withTransaction(async (session) => {
    const data = await lossFigures(d._id);
    if (!data.assessmentApproved) throw h.conflict("Approve the damage assessment first");
    if (!data.responsibility?.approved) throw h.conflict("Approve the financial responsibility first");
    if (data.openReturns.length) throw h.conflict(`Complete or reject open returns first: ${data.openReturns.join(", ")}`);
    if (data.pendingExpenses > 0) throw h.conflict("Approve or reject all submitted expenses first");
    let allocation;
    try {
      allocation = calc.allocateResponsibility(data.figures.netLoss, data.responsibility);
    } catch (e) {
      throw h.badRequest(e.message);
    }
    const loss = await LossAssessment.findOneAndUpdate(
      { delivery: d._id, status: { $ne: "finalized" } },
      {
        status: "finalized",
        snapshot: { figures: data.figures, costs: data.costs, responsibility: data.responsibility, buyerPayment: data.buyerPayment },
        allocation,
        finalizedBy: req.user._id,
        finalizedAt: new Date(),
      },
      { returnDocument: "after", upsert: false, session: session || undefined }
    );
    if (!loss) throw h.conflict("Loss is already finalized");
    await audit(req, { action: "loss.finalize", entityType: "LossAssessment", entityId: loss._id, after: loss }, session);
    return loss;
  });
  res.json({ success: true, data: result });
};

// Finalized loss assessments (for reports).
exports.listLosses = async (req, res) => {
  const filter = { status: req.query.status === "draft" ? "draft" : "finalized" };
  if (req.query.from || req.query.to) {
    filter.finalizedAt = {};
    if (req.query.from) filter.finalizedAt.$gte = h.date(req.query.from, "from");
    if (req.query.to) filter.finalizedAt.$lte = h.date(req.query.to, "to");
  }
  const p = h.paginate(req.query, { sortable: ["finalizedAt", "createdAt"], defaultSort: "-finalizedAt" });
  const [items, total] = await Promise.all([
    LossAssessment.find(filter)
      .populate({ path: "delivery", select: "deliveryNumber order truck driver", populate: [{ path: "order", select: "orderNumber" }, { path: "truck", select: "registrationNumber" }, { path: "driver", select: "name" }] })
      .sort(p.sort)
      .skip(p.skip)
      .limit(p.limit)
      .lean(),
    LossAssessment.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

// ---------- Invoices & payments ----------
const refreshOverdue = () =>
  Invoice.updateMany({ paymentStatus: { $in: ["Pending", "Partially Paid"] }, dueDate: { $lt: new Date() } }, { paymentStatus: "Overdue" });

exports.listInvoices = async (req, res) => {
  await refreshOverdue();
  const filter = {};
  if (req.user.role === ROLES.BUYER) filter.buyer = req.user._id;
  if (req.query.status) filter.paymentStatus = { $in: String(req.query.status).split(",") };
  if (req.query.search) filter.invoiceNumber = { $regex: String(req.query.search).replace(/[^\w-]/g, ""), $options: "i" };
  const p = h.paginate(req.query, { sortable: ["issuedAt", "dueDate", "createdAt"], defaultSort: "-issuedAt" });
  const [items, total] = await Promise.all([
    Invoice.find(filter).populate("order", "orderNumber").populate("delivery", "deliveryNumber").sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    Invoice.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

const loadInvoice = async (req, id, session) => {
  const inv = await Invoice.findById(h.objectId(id, "id")).session(session || null);
  if (!inv || (req.user.role === ROLES.BUYER && String(inv.buyer) !== String(req.user._id))) throw h.notFound("Invoice");
  return inv;
};

exports.getInvoice = async (req, res) => {
  await refreshOverdue();
  const inv = await loadInvoice(req, req.params.id);
  await inv.populate([{ path: "order", select: "orderNumber destination deliveryDate" }, { path: "delivery", select: "deliveryNumber" }]);
  const payments = await PaymentRecord.find({ invoice: inv._id }).sort("-paidAt").populate("recordedBy", "name").lean();
  res.json({ success: true, data: { ...inv.toObject(), payments } });
};

const recompute = (inv) => {
  inv.totals = calc.computeInvoiceTotals(inv.lines, inv.adjustments);
  inv.paymentStatus = calc.computePaymentStatus({
    finalPayable: inv.totals.finalPayable,
    amountPaid: inv.amountPaid,
    amountRefunded: inv.amountRefunded,
    dueDate: inv.dueDate,
  });
};

// Approved charges, discounts or refunds. Each one is versioned and audited.
exports.adjustInvoice = async (req, res) => {
  const inv = await h.withTransaction(async (session) => {
    const i = await loadInvoice(req, req.params.id, session);
    const before = i.toObject();
    const adj = {
      kind: h.str(req.body.kind, "kind", { oneOf: ["charge", "discount", "refund"] }),
      label: h.str(req.body.label, "label", { max: 120 }),
      amount: h.num(req.body.amount, "amount", { allowZero: false }),
      reason: h.str(req.body.reason, "reason", { max: 500 }),
      approved: true,
      by: req.user._id,
    };
    i.adjustments.push(adj);
    try {
      recompute(i);
    } catch (e) {
      throw h.badRequest(e.message);
    }
    if (i.amountPaid - i.amountRefunded > i.totals.finalPayable + 0.01) {
      throw h.conflict("The buyer has already paid more than this new total. Record a refund payment first.");
    }
    i.version += 1;
    await i.save({ session });
    await audit(req, { action: `invoice.${adj.kind}`, entityType: "Invoice", entityId: i._id, before, after: i, reason: adj.reason }, session);
    return i;
  });
  notify([inv.buyer], { type: "payment_updated", title: "Invoice updated", message: `${inv.invoiceNumber} now totals LKR ${inv.totals.finalPayable.toLocaleString()}.`, data: { invoiceId: inv._id } });
  res.json({ success: true, data: inv });
};

// Records a payment/refund that happened outside the system. No money is moved here.
exports.recordPayment = async (req, res) => {
  const key = h.idempotencyKey(req);
  if (key) {
    const existing = await PaymentRecord.findOne({ idempotencyKey: key });
    if (existing) return res.json({ success: true, data: existing, duplicate: true });
  }
  const settings = await getSettings();
  const out = await h.withTransaction(async (session) => {
    const inv = await loadInvoice(req, req.params.id, session);
    const kind = h.str(req.body.kind, "kind", { required: false, oneOf: ["payment", "refund"] }) || "payment";
    const amount = h.num(req.body.amount, "amount", { allowZero: false });
    const method = h.str(req.body.method, "method", { oneOf: settings.paymentMethods });
    const netPaid = h.round2(inv.amountPaid - inv.amountRefunded);
    if (kind === "payment" && amount > h.round2(inv.totals.finalPayable - netPaid) + 0.01) {
      throw h.badRequest(`Payment exceeds the outstanding balance (LKR ${h.round2(inv.totals.finalPayable - netPaid)})`);
    }
    if (kind === "refund" && amount > netPaid + 0.01) throw h.badRequest(`Refund exceeds the amount paid (LKR ${netPaid})`);
    const [payment] = await PaymentRecord.create(
      [
        {
          invoice: inv._id,
          buyer: inv.buyer,
          kind,
          amount,
          method,
          reference: h.str(req.body.reference, "reference", { required: false, max: 100 }) || "",
          paidAt: h.date(req.body.paidAt, "paidAt", { required: false }) || new Date(),
          note: h.str(req.body.note, "note", { required: false, max: 500 }) || "",
          recordedBy: req.user._id,
          idempotencyKey: key,
        },
      ],
      { session: session || undefined }
    );
    const before = inv.toObject();
    if (kind === "payment") inv.amountPaid = h.round2(inv.amountPaid + amount);
    else inv.amountRefunded = h.round2(inv.amountRefunded + amount);
    recompute(inv);
    await inv.save({ session });
    await audit(req, { action: `payment.${kind}`, entityType: "Invoice", entityId: inv._id, before, after: inv }, session);
    return { payment, inv };
  });
  notify([out.inv.buyer], { type: "payment_updated", title: out.payment.kind === "refund" ? "Refund recorded" : "Payment received", message: `${out.inv.invoiceNumber}: LKR ${out.payment.amount.toLocaleString()} (${out.inv.paymentStatus}).`, data: { invoiceId: out.inv._id } });
  res.status(201).json({ success: true, data: out });
};

exports.listPayments = async (req, res) => {
  const filter = {};
  if (req.user.role === ROLES.BUYER) filter.buyer = req.user._id;
  if (req.query.invoice) filter.invoice = h.objectId(req.query.invoice, "invoice");
  const p = h.paginate(req.query, { sortable: ["paidAt", "amount", "createdAt"], defaultSort: "-paidAt" });
  const [items, total] = await Promise.all([
    PaymentRecord.find(filter).populate("invoice", "invoiceNumber").sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    PaymentRecord.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, total, p));
};

// ---------- Settings ----------
exports.getSettings = async (req, res) => res.json({ success: true, data: await getSettings() });

exports.updateSettings = async (req, res) => {
  const s = await getSettings();
  const before = s.toObject();
  const b = req.body;
  if (b.longDistanceKm !== undefined) s.longDistanceKm = h.num(b.longDistanceKm, "longDistanceKm", { allowZero: false });
  if (b.discrepancyToleranceKg !== undefined) s.discrepancyToleranceKg = h.num(b.discrepancyToleranceKg, "discrepancyToleranceKg", { max: 1000 });
  if (b.averageSpeedKmh !== undefined) s.averageSpeedKmh = b.averageSpeedKmh === null ? null : h.num(b.averageSpeedKmh, "averageSpeedKmh", { allowZero: false, max: 150 });
  if (b.paymentDueDays !== undefined) s.paymentDueDays = h.num(b.paymentDueDays, "paymentDueDays", { max: 365 });
  if (b.autoApproveMatchingReports !== undefined) s.autoApproveMatchingReports = Boolean(b.autoApproveMatchingReports);
  if (b.defaultFuelPricePerLitre !== undefined) s.defaultFuelPricePerLitre = b.defaultFuelPricePerLitre === null ? null : h.num(b.defaultFuelPricePerLitre, "defaultFuelPricePerLitre");
  if (b.paymentMethods !== undefined) {
    if (!Array.isArray(b.paymentMethods) || !b.paymentMethods.length) throw h.badRequest("paymentMethods must be a non-empty array");
    s.paymentMethods = [...new Set(b.paymentMethods.map((m, i) => h.str(m, `paymentMethods[${i}]`, { max: 50 })))];
  }
  await s.save();
  await audit(req, { action: "settings.update", entityType: "TransportSetting", entityId: s._id, before, after: s });
  res.json({ success: true, data: s });
};

module.exports.costBreakdown = costBreakdown;
module.exports.lossFigures = lossFigures;
