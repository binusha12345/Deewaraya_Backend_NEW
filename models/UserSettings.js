// Per-account preferences (Settings page). Stored on the server so they follow the user
// to any device and the server can respect them (WhatsApp alerts, etc.).
const mongoose = require("mongoose");

const userSettingsSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    language: { type: String, enum: ["en", "si"], default: "en" },
    distanceUnit: { type: String, enum: ["km", "nm", "mi"], default: "km" },
    temperatureUnit: { type: String, enum: ["celsius", "fahrenheit"], default: "celsius" },
    windUnit: { type: String, enum: ["knots", "kmh"], default: "knots" },
    signalCoverage: { type: Boolean, default: false },
    alerts: {
      severeWeather: { type: Boolean, default: true }, // weather warnings by WhatsApp
      offlineBoat: { type: Boolean, default: true }, // "boat went offline" WhatsApp (owners)
      maintenance: { type: Boolean, default: true }, // dashboard maintenance / document reminders
      tripReminder: { type: Boolean, default: true }, // dashboard reminders before trips (drivers)
    },
    messages: {
      sound: { type: Boolean, default: true },
      popups: { type: Boolean, default: true },
      whatsappFallback: { type: Boolean, default: true },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.models.UserSettings || mongoose.model("UserSettings", userSettingsSchema);
