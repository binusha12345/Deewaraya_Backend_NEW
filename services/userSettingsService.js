// Reads user settings with defaults and a short cache (used by alert senders on every message).
const UserSettings = require("../models/UserSettings");

const DEFAULTS = {
  language: "en",
  distanceUnit: "km",
  temperatureUnit: "celsius",
  windUnit: "knots",
  signalCoverage: false,
  alerts: { severeWeather: true, offlineBoat: true, maintenance: true, tripReminder: true },
  messages: { sound: true, popups: true, whatsappFallback: true },
};

const cache = new Map(); // userId -> { at, value }
const TTL_MS = 60 * 1000;

const merge = (doc) => ({
  ...DEFAULTS,
  ...(doc || {}),
  alerts: { ...DEFAULTS.alerts, ...(doc?.alerts || {}) },
  messages: { ...DEFAULTS.messages, ...(doc?.messages || {}) },
});

const getSettings = async (userId) => {
  const key = String(userId);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const doc = await UserSettings.findOne({ user: userId }).lean().catch(() => null);
  const value = merge(doc);
  cache.set(key, { at: Date.now(), value });
  return value;
};

const clearCache = (userId) => cache.delete(String(userId));

module.exports = { DEFAULTS, getSettings, clearCache, merge };
