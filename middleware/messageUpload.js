// Photo and voice-note uploads for boat messages (field name "file").
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const dir = path.join(__dirname, "..", "uploads", "messages");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

const EXT = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/aac": ".aac",
};
const baseType = (m) => String(m || "").split(";")[0].trim();

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, dir),
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${EXT[baseType(file.mimetype)]}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (EXT[baseType(file.mimetype)]) return cb(null, true);
    const err = new Error("Only photos (JPG, PNG, WEBP) and voice notes are allowed");
    err.status = 400;
    cb(err);
  },
});

module.exports = upload.single("file");
