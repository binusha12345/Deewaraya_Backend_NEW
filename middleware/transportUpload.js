// Evidence photo uploads for the transport module (loading, damage, verification, expenses, returns).
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const dir = path.join(__dirname, "..", "uploads", "transport");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

const MIME_EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/heic": ".heic" };

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, dir),
  // Random name; never trust the client's filename or extension.
  filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${MIME_EXT[file.mimetype]}`),
});

const transportUpload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024, files: 10 },
  fileFilter: (req, file, cb) => {
    if (MIME_EXT[file.mimetype]) return cb(null, true);
    const err = new Error("Only JPEG, PNG, WEBP or HEIC images are allowed");
    err.status = 400;
    cb(err);
  },
});

// All transport forms use the field name "photos".
module.exports = transportUpload.array("photos", 10);
