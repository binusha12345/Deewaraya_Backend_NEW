// Manager dashboard KPIs & charts, user summaries, notifications, audit logs and enum metadata.
const {
  TransportOrder, DeliveryAssignment, Truck, DriverProfile, DamageAssessment, ReturnRequest, ReturnRecord, ExpenseRecord,
  LossAssessment, Invoice, TransportNotification, AuditLog,
} = require("../../models/transport");
const h = require("../../services/transport/helpers");
const C = require("../../services/transport/constants");

const { ORDER_STATUS: OS, DELIVERY_STATUS: DS } = C;
const ACTIVE = [DS.LOADING, DS.STARTED, DS.IN_TRANSIT, DS.DELAYED, DS.ARRIVED];

const total = async (Model, match, field) => {
  const [r] = await Model.aggregate([{ $match: match }, { $group: { _id: null, v: { $sum: field } } }]);
  return h.round2(r?.v || 0);
};

exports.overview = async (req, res) => {
  const [
    totalOrders, pendingOrders, activeDeliveries, completedDeliveries, availableTrucks, availableDrivers,
    damagedKg, missingKg, returnedKg, deliveryExpenses, returnExpenses, financialLoss, pendingPayments, flaggedReports, pendingExpenses,
  ] = await Promise.all([
    TransportOrder.countDocuments(),
    TransportOrder.countDocuments({ status: OS.PENDING }),
    DeliveryAssignment.countDocuments({ status: { $in: ACTIVE } }),
    DeliveryAssignment.countDocuments({ status: DS.COMPLETED }),
    Truck.countDocuments({ availability: "available", condition: { $nin: C.BLOCKED_TRUCK_CONDITIONS } }),
    DriverProfile.countDocuments({ availability: "available" }),
    total(DamageAssessment, { status: "approved" }, "$totals.damagedKg"),
    total(DamageAssessment, { status: "approved" }, "$totals.missingKg"),
    total(ReturnRecord, {}, "$returnedKg"),
    total(ExpenseRecord, { status: "approved", scope: { $in: ["delivery", "shared"] } }, "$amount"),
    total(ExpenseRecord, { status: "approved", scope: "return" }, "$amount"),
    total(LossAssessment, { status: "finalized" }, "$snapshot.figures.netLoss"),
    total(Invoice, { paymentStatus: { $in: ["Pending", "Partially Paid", "Overdue"] } }, { $subtract: ["$totals.finalPayable", { $subtract: ["$amountPaid", "$amountRefunded"] }] }),
    DamageAssessment.countDocuments({ status: "flagged_for_review" }),
    ExpenseRecord.countDocuments({ status: "submitted" }),
  ]);
  res.json({
    success: true,
    data: {
      totalOrders, pendingOrders, activeDeliveries, completedDeliveries, availableTrucks, availableDrivers,
      damagedFishKg: damagedKg, missingFishKg: missingKg, returnedFishKg: returnedKg,
      totalDeliveryExpenses: deliveryExpenses, totalReturnExpenses: returnExpenses,
      totalFinancialLoss: financialLoss, pendingPaymentsAmount: pendingPayments,
      flaggedDamageReports: flaggedReports, pendingExpenseApprovals: pendingExpenses,
    },
  });
};

const monthKey = (field) => ({ $dateToString: { format: "%Y-%m", date: field } });

exports.charts = async (req, res) => {
  const months = Math.min(24, Math.max(1, parseInt(req.query.months, 10) || 6));
  const since = new Date();
  since.setMonth(since.getMonth() - (months - 1), 1);
  since.setHours(0, 0, 0, 0);

  const [deliveries, damage, expenses, losses, truckUse, drivers, destinations] = await Promise.all([
    DeliveryAssignment.aggregate([
      { $match: { scheduledStart: { $gte: since } } },
      { $group: { _id: monthKey("$scheduledStart"), total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ["$status", DS.COMPLETED] }, 1, 0] } }, cancelled: { $sum: { $cond: [{ $eq: ["$status", DS.CANCELLED] }, 1, 0] } } } },
      { $sort: { _id: 1 } },
    ]),
    DamageAssessment.aggregate([
      { $match: { status: "approved", approvedAt: { $gte: since } } },
      { $group: { _id: monthKey("$approvedAt"), loadedKg: { $sum: "$totals.loadedKg" }, damagedKg: { $sum: "$totals.damagedKg" }, missingKg: { $sum: "$totals.missingKg" }, damageValue: { $sum: "$totals.damageValue" } } },
      { $addFields: { damagePercent: { $cond: [{ $gt: ["$loadedKg", 0] }, { $round: [{ $multiply: [{ $divide: ["$damagedKg", "$loadedKg"] }, 100] }, 2] }, 0] } } },
      { $sort: { _id: 1 } },
    ]),
    ExpenseRecord.aggregate([
      { $match: { status: "approved", incurredAt: { $gte: since } } },
      { $group: { _id: monthKey("$incurredAt"), delivery: { $sum: { $cond: [{ $in: ["$scope", ["delivery", "shared"]] }, "$amount", 0] } }, return: { $sum: { $cond: [{ $eq: ["$scope", "return"] }, "$amount", 0] } } } },
      { $sort: { _id: 1 } },
    ]),
    LossAssessment.aggregate([
      { $match: { status: "finalized", finalizedAt: { $gte: since } } },
      { $group: { _id: monthKey("$finalizedAt"), netLoss: { $sum: "$snapshot.figures.netLoss" } } },
      { $sort: { _id: 1 } },
    ]),
    DeliveryAssignment.aggregate([
      { $match: { scheduledStart: { $gte: since }, status: { $ne: DS.CANCELLED } } },
      { $lookup: { from: "transportorders", localField: "order", foreignField: "_id", as: "o" } },
      { $unwind: "$o" },
      { $group: { _id: "$truck", deliveries: { $sum: 1 }, kg: { $sum: "$o.totalQuantityKg" }, hours: { $sum: { $divide: [{ $subtract: ["$scheduledEnd", "$scheduledStart"] }, 3600000] } } } },
      { $lookup: { from: "trucks", localField: "_id", foreignField: "_id", as: "t" } },
      { $unwind: "$t" },
      { $project: { _id: 0, truckId: "$_id", registrationNumber: "$t.registrationNumber", deliveries: 1, kg: { $round: ["$kg", 2] }, hours: { $round: ["$hours", 1] }, avgLoadPercent: { $round: [{ $multiply: [{ $divide: [{ $divide: ["$kg", "$deliveries"] }, "$t.maxCapacityKg"] }, 100] }, 1] } } },
      { $sort: { deliveries: -1 } },
    ]),
    DeliveryAssignment.aggregate([
      { $match: { status: DS.COMPLETED, scheduledStart: { $gte: since } } },
      { $lookup: { from: "deliveryrecords", localField: "_id", foreignField: "delivery", as: "r" } },
      { $lookup: { from: "damageassessments", localField: "_id", foreignField: "delivery", as: "a" } },
      { $unwind: { path: "$r", preserveNullAndEmptyArrays: true } },
      { $unwind: { path: "$a", preserveNullAndEmptyArrays: true } },
      { $group: { _id: "$driver", completed: { $sum: 1 }, onTime: { $sum: { $cond: [{ $and: ["$r.arrivalTime", { $lte: ["$r.arrivalTime", "$scheduledEnd"] }] }, 1, 0] } }, avgDamagePercent: { $avg: "$a.totals.damagePercent" } } },
      { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "u" } },
      { $unwind: "$u" },
      { $project: { _id: 0, driverId: "$_id", name: "$u.name", completed: 1, onTimePercent: { $round: [{ $multiply: [{ $divide: ["$onTime", "$completed"] }, 100] }, 1] }, avgDamagePercent: { $round: [{ $ifNull: ["$avgDamagePercent", 0] }, 2] } } },
      { $sort: { completed: -1 } },
    ]),
    TransportOrder.aggregate([
      { $match: { createdAt: { $gte: since }, status: { $ne: OS.CANCELLED } } },
      { $group: { _id: { $ifNull: [{ $cond: [{ $eq: ["$destination.island", ""] }, null, "$destination.island"] }, "Unspecified"] }, orders: { $sum: 1 }, kg: { $sum: "$totalQuantityKg" }, value: { $sum: "$totalValue" } } },
      { $sort: { orders: -1 } },
      { $limit: 15 },
    ]),
  ]);
  res.json({ success: true, data: { months, since, deliveries, damage, expenses, losses, truckUtilisation: truckUse, driverPerformance: drivers, destinations } });
};

// Home-screen numbers for the mobile apps.
exports.mySummary = async (req, res) => {
  const uid = req.user._id;
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(startOfDay.getTime() + 86400000);
  if (req.user.role === C.ROLES.DRIVER) {
    const [today, active, upcoming, completed, profile] = await Promise.all([
      DeliveryAssignment.countDocuments({ driver: uid, scheduledStart: { $gte: startOfDay, $lt: endOfDay }, status: { $ne: DS.CANCELLED } }),
      DeliveryAssignment.findOne({ driver: uid, status: { $in: ACTIVE } }).populate("order", "orderNumber destination totalQuantityKg").lean(),
      DeliveryAssignment.find({ driver: uid, status: DS.NOT_STARTED, scheduledStart: { $gte: startOfDay } }).sort("scheduledStart").limit(5).populate("order", "orderNumber destination totalQuantityKg").lean(),
      DeliveryAssignment.countDocuments({ driver: uid, status: DS.COMPLETED }),
      DriverProfile.findOne({ user: uid }).populate("assignedTruck").lean(),
    ]);
    return res.json({ success: true, data: { todayDeliveries: today, activeDelivery: active, upcoming, completedDeliveries: completed, profile } });
  }
  const [orders, pending, active, unpaid, unread] = await Promise.all([
    TransportOrder.countDocuments({ buyer: uid }),
    TransportOrder.countDocuments({ buyer: uid, status: OS.PENDING }),
    DeliveryAssignment.find({ buyer: uid, status: { $in: [DS.NOT_STARTED, ...ACTIVE] } }).populate("order", "orderNumber totalQuantityKg").populate("truck", "registrationNumber").populate("driver", "name phone").sort("scheduledStart").lean(),
    Invoice.countDocuments({ buyer: uid, paymentStatus: { $in: ["Pending", "Partially Paid", "Overdue"] } }),
    TransportNotification.countDocuments({ recipient: uid, readAt: null }),
  ]);
  res.json({ success: true, data: { totalOrders: orders, pendingOrders: pending, activeDeliveries: active, unpaidInvoices: unpaid, unreadNotifications: unread } });
};

// ---------- Notifications ----------
exports.listNotifications = async (req, res) => {
  const filter = { recipient: req.user._id };
  if (req.query.unread === "true") filter.readAt = null;
  const p = h.paginate(req.query);
  const [items, count, unread] = await Promise.all([
    TransportNotification.find(filter).sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    TransportNotification.countDocuments(filter),
    TransportNotification.countDocuments({ recipient: req.user._id, readAt: null }),
  ]);
  res.json({ ...h.pageResult(items, count, p), unread });
};

exports.markRead = async (req, res) => {
  await TransportNotification.updateOne({ _id: h.objectId(req.params.id, "id"), recipient: req.user._id }, { readAt: new Date() });
  res.json({ success: true });
};

exports.markAllRead = async (req, res) => {
  await TransportNotification.updateMany({ recipient: req.user._id, readAt: null }, { readAt: new Date() });
  res.json({ success: true });
};

// ---------- Audit ----------
exports.auditLogs = async (req, res) => {
  const filter = {};
  if (req.query.entityType) filter.entityType = String(req.query.entityType);
  if (req.query.entityId) filter.entityId = h.objectId(req.query.entityId, "entityId");
  if (req.query.action) filter.action = { $regex: `^${String(req.query.action).replace(/[^\w.]/g, "")}` };
  const p = h.paginate(req.query);
  const [items, count] = await Promise.all([
    AuditLog.find(filter).populate("actor", "name role").sort(p.sort).skip(p.skip).limit(p.limit).lean(),
    AuditLog.countDocuments(filter),
  ]);
  res.json(h.pageResult(items, count, p));
};

exports.meta = (req, res) => {
  res.json({
    success: true,
    data: {
      orderStatuses: Object.values(C.ORDER_STATUS),
      deliveryStatuses: Object.values(C.DELIVERY_STATUS),
      truckConditions: C.TRUCK_CONDITIONS,
      truckAvailability: C.TRUCK_AVAILABILITY,
      driverAvailability: C.DRIVER_AVAILABILITY,
      fuelTypes: C.FUEL_TYPES,
      damageReasons: C.DAMAGE_REASONS,
      eventTypes: C.DELIVERY_EVENT_TYPES,
      responsibilityParties: C.RESPONSIBILITY_PARTIES,
      returnDecisions: C.RETURN_DECISIONS,
      returnStatuses: Object.values(C.RETURN_STATUS),
      expenseCategories: C.EXPENSE_CATEGORIES,
      expenseScopes: C.EXPENSE_SCOPES,
      paymentStatuses: C.PAYMENT_STATUS,
    },
  });
};
