// Boat messages — mounted at /api/messages. Boat owners and boat drivers only.
const express = require("express");
const multer = require("multer");
const { protect } = require("../middleware/authMiddleware");
const authorize = require("../middleware/authorize");
const upload = require("../middleware/messageUpload");
const fileUpload = require("../middleware/boatFileUpload");
const c = require("../controllers/messageController");

const router = express.Router();
router.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});
router.use(protect, authorize("owner", "driver"));

router.get("/threads", c.listThreads);
router.get("/unread-count", c.unreadCount);
router.post("/broadcast", c.broadcast);
router.post("/translate", c.translateBatch);
router.get("/threads/:threadId/messages", c.listMessages);
router.post("/threads/:threadId/messages", upload, c.sendMessage);
router.post("/threads/:threadId/read", c.markRead);
router.get("/threads/:threadId/export", c.exportThread);
router.get("/threads/:threadId/scheduled", c.listScheduled);
router.post("/threads/:threadId/schedule", c.scheduleMessage);
router.delete("/scheduled/:id", c.cancelScheduled);
router.get("/threads/:threadId/files", c.listFiles);
router.post("/threads/:threadId/files", fileUpload, c.uploadFile);
router.delete("/files/:id", c.deleteFile);
router.patch("/:id/pin", c.togglePin);
router.post("/:id/react", c.react);
router.delete("/:id", c.deleteMessage);
router.post("/:id/translate", c.translate);
router.post("/:id/finance", c.addCatchToFinance);

// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (req.file) require("fs").promises.unlink(req.file.path).catch(() => {});
  if (err instanceof multer.MulterError || err.status === 400) return res.status(400).json({ success: false, message: err.message });
  if (err.name === "CastError") return res.status(400).json({ success: false, message: "Invalid id" });
  console.error("❌ Messages error:", err);
  res.status(500).json({ success: false, message: "Server error" });
});

module.exports = router;
