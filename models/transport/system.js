// Notifications, audit log, ID counters and configurable settings.
const mongoose = require("mongoose");
const { Schema } = mongoose;

const transportNotificationSchema = new Schema(
  {
    recipient: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: { type: String, required: true },
    title: { type: String, required: true, maxlength: 120 },
    message: { type: String, required: true, maxlength: 500 },
    data: { type: Schema.Types.Mixed, default: {} },
    readAt: { type: Date, default: null },
  },
  { timestamps: true }
);
transportNotificationSchema.index({ recipient: 1, createdAt: -1 });

const auditLogSchema = new Schema(
  {
    actor: { type: Schema.Types.ObjectId, ref: "User", default: null },
    actorRole: { type: String, default: "" },
    action: { type: String, required: true, index: true },
    entityType: { type: String, required: true, index: true },
    entityId: { type: Schema.Types.ObjectId, required: true, index: true },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
    reason: { type: String, default: "" },
    ip: { type: String, default: "" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
// Audit rows are append-only.
auditLogSchema.pre(["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete"], function () {
  throw new Error("Audit logs are append-only");
});

const counterSchema = new Schema({ _id: String, seq: { type: Number, default: 0 } }, { versionKey: false });

// Single settings document (key = "default"). Nothing here is a price: it's thresholds and options.
const transportSettingSchema = new Schema(
  {
    key: { type: String, default: "default", unique: true },
    longDistanceKm: { type: Number, default: 100 },
    discrepancyToleranceKg: { type: Number, default: 0 },
    // false = a manager must approve every damage assessment (recommended).
    // true  = assessments where driver and buyer agree are approved automatically.
    autoApproveMatchingReports: { type: Boolean, default: false },
    averageSpeedKmh: { type: Number, default: null }, // if set, used to estimate delivery duration
    paymentDueDays: { type: Number, default: 7 },
    paymentMethods: { type: [String], default: ["Cash", "Bank Transfer", "Cheque"] },
    defaultFuelPricePerLitre: { type: Number, default: null }, // optional; drivers normally enter the pump price
  },
  { timestamps: true }
);

const m = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
module.exports = {
  TransportNotification: m("TransportNotification", transportNotificationSchema),
  AuditLog: m("AuditLog", auditLogSchema),
  TransportCounter: m("TransportCounter", counterSchema),
  TransportSetting: m("TransportSetting", transportSettingSchema),
};
