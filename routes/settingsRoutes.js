// /api/settings — the signed-in user's preferences.
const express = require("express");
const { protect } = require("../middleware/authMiddleware");
const UserSettings = require("../models/UserSettings");
const { getSettings, clearCache } = require("../services/userSettingsService");

const router = express.Router();
router.use(protect);

const ENUMS = {
  language: ["en", "si"],
  distanceUnit: ["km", "nm", "mi"],
  temperatureUnit: ["celsius", "fahrenheit"],
  windUnit: ["knots", "kmh"],
};
const FLAGS = {
  alerts: ["severeWeather", "offlineBoat", "maintenance", "tripReminder"],
  messages: ["sound", "popups", "whatsappFallback"],
};

router.get("/", async (req, res) => {
  res.json({ success: true, data: await getSettings(req.user._id) });
});

router.put("/", async (req, res) => {
  const b = req.body || {};
  const set = {};
  for (const [k, allowed] of Object.entries(ENUMS)) {
    if (b[k] === undefined) continue;
    if (!allowed.includes(b[k])) return res.status(400).json({ success: false, message: `${k} must be one of ${allowed.join(", ")}` });
    set[k] = b[k];
  }
  if (b.signalCoverage !== undefined) set.signalCoverage = Boolean(b.signalCoverage);
  for (const [group, keys] of Object.entries(FLAGS)) {
    for (const k of keys) if (b[group]?.[k] !== undefined) set[`${group}.${k}`] = Boolean(b[group][k]);
  }
  await UserSettings.updateOne({ user: req.user._id }, { $set: set, $setOnInsert: { user: req.user._id } }, { upsert: true });
  clearCache(req.user._id);
  res.json({ success: true, data: await getSettings(req.user._id) });
});

module.exports = router;
