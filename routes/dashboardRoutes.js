// /api/dashboard — real data for the boat owner and boat driver dashboards.
const express = require("express");
const { protect } = require("../middleware/authMiddleware");
const authorize = require("../middleware/authorize");
const c = require("../controllers/dashboardController");

const router = express.Router();
router.get("/owner", protect, authorize("owner"), c.owner);
router.get("/driver", protect, authorize("driver"), c.driver);

// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  console.error("❌ Dashboard error:", err);
  res.status(500).json({ success: false, message: "Could not load the dashboard" });
});

module.exports = router;
