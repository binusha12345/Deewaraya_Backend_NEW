// Fish Transportation & Delivery module — mounted at /api/transport.
// Auth: existing JWT (`protect`) + role checks. Roles: buyer, truck_driver, transport_manager (+ owner for catch publishing).
const express = require("express");
const multer = require("multer");
const { protect } = require("../middleware/authMiddleware");
const adminAuth = require("../middleware/adminAuth");
const authorize = require("../middleware/authorize");
const photos = require("../middleware/transportUpload");
const { ApiError } = require("../services/transport/helpers");

const catalog = require("../controllers/transport/catalogController");
const people = require("../controllers/transport/peopleController");
const orders = require("../controllers/transport/orderController");
const fleet = require("../controllers/transport/fleetController");
const delivery = require("../controllers/transport/deliveryController");
const damage = require("../controllers/transport/damageController");
const returns = require("../controllers/transport/returnController");
const finance = require("../controllers/transport/financeController");
const dash = require("../controllers/transport/dashboardController");

const router = express.Router();

// Express 5 leaves req.body undefined when a request has no body; handlers expect an object.
router.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

const BUYER = "buyer";
const DRIVER = "truck_driver";
const MANAGER = "transport_manager";
const OWNER = "owner";
const TRANSPORT = [BUYER, DRIVER, MANAGER];

// ---------- Admin (existing admin login) creates manager accounts ----------
router.post("/admin/managers", adminAuth, people.createManager);
router.get("/admin/managers", adminAuth, people.listManagers);

router.use(protect);

// ---------- Meta & profile ----------
router.get("/meta/enums", dash.meta);
router.get("/me", authorize(...TRANSPORT), people.getMe);
router.put("/me", authorize(BUYER), people.updateMe);
router.get("/me/summary", authorize(BUYER, DRIVER), dash.mySummary);
router.post("/me/device-tokens", authorize(...TRANSPORT), people.registerDeviceToken);
router.delete("/me/device-tokens", authorize(...TRANSPORT), people.removeDeviceToken);
router.patch("/me/availability", authorize(DRIVER), people.setMyAvailability);

// ---------- Harbours, fish types, inventory ----------
router.get("/harbours", catalog.listHarbours);
router.post("/harbours", authorize(MANAGER), catalog.createHarbour);
router.put("/harbours/:id", authorize(MANAGER), catalog.updateHarbour);

router.get("/fish-types", catalog.listFishTypes);
router.post("/fish-types", authorize(MANAGER), catalog.createFishType);
router.post("/fish-types/sync", authorize(MANAGER), catalog.syncFishTypesFromFeed);
router.put("/fish-types/:id", authorize(MANAGER), catalog.updateFishType);

router.get("/inventory/availability", catalog.availability);
router.get("/inventory", authorize(MANAGER, OWNER), catalog.listInventory);
router.post("/inventory", authorize(MANAGER), catalog.addInventory);
router.post("/inventory/from-finance/:financeId", authorize(OWNER), catalog.publishFromFinance);
router.patch("/inventory/:id", authorize(MANAGER), catalog.adjustInventory);

// ---------- Orders ----------
router.post("/orders", authorize(BUYER), orders.createOrder);
router.get("/orders", authorize(BUYER, MANAGER), orders.listOrders);
router.get("/orders/:id", authorize(BUYER, MANAGER), orders.getOrder);
router.patch("/orders/:id", authorize(BUYER, MANAGER), orders.updateOrder);
router.post("/orders/:id/approve", authorize(MANAGER), orders.approveOrder);
router.post("/orders/:id/reject", authorize(MANAGER), orders.rejectOrder);
router.post("/orders/:id/status", authorize(MANAGER), orders.setOrderStatus);
router.post("/orders/:id/cancel", authorize(BUYER, MANAGER), orders.cancelOrder);
router.get("/orders/:orderId/recommendations", authorize(MANAGER), delivery.recommendations);

// ---------- Trucks & drivers ----------
router.get("/trucks", authorize(MANAGER), fleet.listTrucks);
router.post("/trucks", authorize(MANAGER), fleet.createTruck);
router.get("/trucks/:id", authorize(MANAGER, DRIVER), fleet.getTruck);
router.put("/trucks/:id", authorize(MANAGER), fleet.updateTruck);
router.post("/trucks/:id/maintenance", authorize(MANAGER), fleet.addMaintenance);
router.post("/trucks/:id/fuel", authorize(MANAGER, DRIVER), photos, fleet.addFuelRecord);

router.get("/drivers", authorize(MANAGER), people.listDrivers);
router.post("/drivers", authorize(MANAGER), people.createDriver);
router.get("/drivers/:userId", authorize(MANAGER), people.getDriver);
router.put("/drivers/:userId", authorize(MANAGER), people.updateDriver);
router.get("/buyers", authorize(MANAGER), people.listBuyers);

// ---------- Deliveries ----------
router.post("/deliveries", authorize(MANAGER), delivery.assign);
router.get("/deliveries", authorize(...TRANSPORT), delivery.listDeliveries);
router.get("/deliveries/:id", authorize(...TRANSPORT), delivery.getDelivery);
router.patch("/deliveries/:id", authorize(MANAGER), delivery.updateAssignment);
router.post("/deliveries/:id/cancel", authorize(MANAGER), delivery.cancelDelivery);
router.get("/deliveries/:id/track", authorize(...TRANSPORT), delivery.track);

router.post("/deliveries/:id/loading", authorize(DRIVER), photos, delivery.submitLoading);
router.post("/deliveries/:id/loading/verify", authorize(MANAGER), delivery.verifyLoading);
router.post("/deliveries/:id/start", authorize(DRIVER), delivery.startDelivery);
router.post("/deliveries/:id/status", authorize(DRIVER), delivery.updateStatus);
router.post("/deliveries/:id/events", authorize(DRIVER, MANAGER), photos, delivery.reportEvent);
router.post("/deliveries/:id/location", authorize(DRIVER), delivery.postLocation);
router.post("/deliveries/:id/arrive", authorize(DRIVER), delivery.arrive);

// ---------- Damage & verification ----------
router.post("/deliveries/:id/damage-report", authorize(DRIVER), photos, damage.submitDriverDamageReport);
router.post("/deliveries/:id/completion-report", authorize(DRIVER), damage.submitCompletionReport);
router.post("/deliveries/:id/verification", authorize(BUYER), photos, damage.submitBuyerVerification);
router.get("/deliveries/:id/assessment", authorize(MANAGER, BUYER), damage.getAssessment);
router.post("/deliveries/:id/assessment/approve", authorize(MANAGER), damage.approveAssessment);
router.put("/deliveries/:id/assessment/responsibility", authorize(MANAGER), damage.setResponsibility);
router.get("/damage-reports", authorize(MANAGER), damage.listDamageReports);

// ---------- Expenses, costs, loss ----------
router.post("/deliveries/:id/expenses", authorize(DRIVER, MANAGER), photos, finance.addExpense);
router.get("/deliveries/:id/costs", authorize(MANAGER, DRIVER), finance.getCosts);
router.get("/deliveries/:id/loss", authorize(MANAGER), finance.getLoss);
router.put("/deliveries/:id/loss", authorize(MANAGER), finance.updateLoss);
router.post("/deliveries/:id/loss/finalize", authorize(MANAGER), finance.finalizeLoss);
router.get("/expenses", authorize(MANAGER, DRIVER), finance.listExpenses);
router.get("/losses", authorize(MANAGER), finance.listLosses);
router.post("/expenses/:expenseId/review", authorize(MANAGER), finance.reviewExpense);

// ---------- Returns ----------
router.post("/returns", authorize(MANAGER, DRIVER), photos, returns.createReturn);
router.get("/returns", authorize(MANAGER, DRIVER), returns.listReturns);
router.get("/returns/:id", authorize(MANAGER, DRIVER), returns.getReturn);
router.post("/returns/:id/decide", authorize(MANAGER), returns.decide);
router.post("/returns/:id/approve", authorize(MANAGER), returns.approve);
router.post("/returns/:id/reject", authorize(MANAGER), returns.reject);
router.post("/returns/:id/assign", authorize(MANAGER), returns.assign);
router.post("/returns/:id/status", authorize(MANAGER, DRIVER), returns.updateStatus);
router.post("/returns/:id/complete", authorize(MANAGER), photos, returns.complete);

// ---------- Invoices & payments ----------
router.get("/invoices", authorize(BUYER, MANAGER), finance.listInvoices);
router.get("/invoices/:id", authorize(BUYER, MANAGER), finance.getInvoice);
router.post("/invoices/:id/adjustments", authorize(MANAGER), finance.adjustInvoice);
router.post("/invoices/:id/payments", authorize(MANAGER), finance.recordPayment);
router.get("/payments", authorize(BUYER, MANAGER), finance.listPayments);

// ---------- Dashboard, notifications, audit, settings ----------
router.get("/dashboard/overview", authorize(MANAGER), dash.overview);
router.get("/dashboard/charts", authorize(MANAGER), dash.charts);
router.get("/notifications", authorize(...TRANSPORT), dash.listNotifications);
router.post("/notifications/read-all", authorize(...TRANSPORT), dash.markAllRead);
router.post("/notifications/:id/read", authorize(...TRANSPORT), dash.markRead);
router.get("/audit-logs", authorize(MANAGER), dash.auditLogs);
router.get("/settings", authorize(MANAGER, BUYER, DRIVER), finance.getSettings);
router.put("/settings", authorize(MANAGER), finance.updateSettings);

// ---------- Error handling for this module (proper status codes instead of the global 500) ----------
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ success: false, message: err.message, ...(err.details ? { details: err.details } : {}) });
  }
  if (err instanceof multer.MulterError || err.status === 400) {
    return res.status(400).json({ success: false, message: err.message });
  }
  if (err.name === "ValidationError") {
    return res.status(400).json({ success: false, message: "Validation failed", details: Object.fromEntries(Object.entries(err.errors).map(([k, v]) => [k, v.message])) });
  }
  if (err.name === "CastError") return res.status(400).json({ success: false, message: `Invalid ${err.path}` });
  if (err.code === 11000) {
    return res.status(409).json({ success: false, message: `Duplicate value for ${Object.keys(err.keyPattern || {}).join(", ") || "a unique field"}` });
  }
  console.error("❌ Transport error:", err);
  res.status(500).json({ success: false, message: "Server error" });
});

module.exports = router;
