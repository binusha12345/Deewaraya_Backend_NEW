// Delivery assignment (the plan), delivery record (the execution), loading, GPS,
// driver damage report, buyer verification and the manager's damage assessment.
// Driver and buyer figures live in separate collections and are never overwritten by each other.
const mongoose = require("mongoose");
const { Schema } = mongoose;
const {
  DELIVERY_STATUS,
  DAMAGE_REASONS,
  DELIVERY_EVENT_TYPES,
  ASSESSMENT_STATUS,
  RESPONSIBILITY_PARTIES,
} = require("../../services/transport/constants");

const deliveryAssignmentSchema = new Schema(
  {
    deliveryNumber: { type: String, required: true, unique: true },
    order: { type: Schema.Types.ObjectId, ref: "TransportOrder", required: true, index: true },
    buyer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    truck: { type: Schema.Types.ObjectId, ref: "Truck", required: true, index: true },
    driver: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    manager: { type: Schema.Types.ObjectId, ref: "User", required: true },
    harbour: { type: Schema.Types.ObjectId, ref: "Harbour", required: true },
    scheduledStart: { type: Date, required: true },
    scheduledEnd: { type: Date, required: true },
    estimatedDistanceKm: { type: Number, default: null },
    status: { type: String, enum: Object.values(DELIVERY_STATUS), default: DELIVERY_STATUS.NOT_STARTED, index: true },
    recommendation: { type: Schema.Types.Mixed, default: null }, // snapshot of why this truck was chosen
    cancelReason: { type: String, default: "" },
    locked: { type: Boolean, default: false }, // true once completed: no silent edits
    idempotencyKey: { type: String, default: undefined },
  },
  { timestamps: true }
);
deliveryAssignmentSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
deliveryAssignmentSchema.index({ truck: 1, scheduledStart: 1, scheduledEnd: 1 });
deliveryAssignmentSchema.index({ driver: 1, scheduledStart: 1, scheduledEnd: 1 });

const eventSchema = new Schema({
  type: { type: String, enum: DELIVERY_EVENT_TYPES, required: true },
  status: { type: String, default: null },
  note: { type: String, default: "" },
  latitude: { type: Number, default: null },
  longitude: { type: Number, default: null },
  photos: [String],
  by: { type: Schema.Types.ObjectId, ref: "User" },
  at: { type: Date, default: Date.now },
});

const deliveryRecordSchema = new Schema(
  {
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, unique: true },
    departureTime: { type: Date, default: null },
    arrivalTime: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    startFuelL: { type: Number, default: null },
    endFuelL: { type: Number, default: null },
    startOdometerKm: { type: Number, default: null },
    endOdometerKm: { type: Number, default: null },
    actualDistanceKm: { type: Number, default: null },
    lastLocation: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      at: { type: Date, default: null },
    },
    approachingNotifiedAt: { type: Date, default: null },
    events: [eventSchema],
    handover: {
      submittedAt: { type: Date, default: null },
      receiverName: { type: String, default: "" },
      notes: { type: String, default: "" },
    },
  },
  { timestamps: true }
);

const loadingItemSchema = new Schema(
  {
    fishType: { type: Schema.Types.ObjectId, ref: "FishType", required: true },
    fishName: String,
    expectedKg: { type: Number, required: true, min: 0 },
    loadedKg: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const loadingRecordSchema = new Schema(
  {
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, unique: true },
    truck: { type: Schema.Types.ObjectId, ref: "Truck", required: true },
    driver: { type: Schema.Types.ObjectId, ref: "User", required: true },
    items: [loadingItemSchema],
    totalExpectedKg: { type: Number, required: true },
    totalLoadedKg: { type: Number, required: true },
    loadedAt: { type: Date, required: true },
    location: {
      name: { type: String, default: "" },
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
    },
    photos: [String],
    notes: { type: String, default: "" },
    verificationStatus: { type: String, enum: ["pending", "verified", "disputed"], default: "pending" },
    verifiedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    verifiedAt: { type: Date, default: null },
    verificationNote: { type: String, default: "" },
  },
  { timestamps: true }
);

const gpsPointSchema = new Schema({
  delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", default: null, index: true },
  returnRequest: { type: Schema.Types.ObjectId, ref: "ReturnRequest", default: null },
  driver: { type: Schema.Types.ObjectId, ref: "User", required: true },
  truck: { type: Schema.Types.ObjectId, ref: "Truck", required: true },
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  speedKmh: { type: Number, default: null },
  heading: { type: Number, default: null },
  accuracy: { type: Number, default: null },
  recordedAt: { type: Date, required: true },
});
gpsPointSchema.index({ delivery: 1, recordedAt: 1 });

const damageItemSchema = new Schema(
  {
    fishType: { type: Schema.Types.ObjectId, ref: "FishType", required: true },
    fishName: String,
    loadedKg: { type: Number, required: true, min: 0 },
    damagedKg: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const driverDamageReportSchema = new Schema(
  {
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, unique: true },
    driver: { type: Schema.Types.ObjectId, ref: "User", required: true },
    items: [damageItemSchema],
    totalLoadedKg: { type: Number, required: true },
    totalDamagedKg: { type: Number, required: true },
    reason: { type: String, enum: DAMAGE_REASONS, default: "Unknown reasons" },
    description: { type: String, default: "", maxlength: 2000 },
    photos: [String],
    observedAt: { type: Date, required: true },
  },
  { timestamps: true }
);

const verificationItemSchema = new Schema(
  {
    fishType: { type: Schema.Types.ObjectId, ref: "FishType", required: true },
    fishName: String,
    receivedKg: { type: Number, required: true, min: 0 },
    goodKg: { type: Number, required: true, min: 0 },
    damagedKg: { type: Number, required: true, min: 0 },
    missingKg: { type: Number, required: true, min: 0 },
    rejectedKg: { type: Number, default: 0, min: 0 }, // good-quality fish the buyer still refused
  },
  { _id: false }
);

const buyerVerificationSchema = new Schema(
  {
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, unique: true },
    buyer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    items: [verificationItemSchema],
    decision: { type: String, enum: ["accept", "partial", "reject"], required: true },
    damageReason: { type: String, enum: DAMAGE_REASONS, default: null },
    comments: { type: String, default: "", maxlength: 2000 },
    photos: [String],
    submittedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

const assessmentItemSchema = new Schema(
  {
    fishType: { type: Schema.Types.ObjectId, ref: "FishType", required: true },
    fishName: String,
    pricePerKg: Number,
    loadedKg: Number,
    goodKg: Number,
    damagedKg: Number,
    missingKg: Number,
    rejectedKg: Number,
    acceptedKg: Number,
    damagePercent: Number,
    missingPercent: Number,
    damageValue: Number,
    missingValue: Number,
    acceptedValue: Number,
    rejectedValue: Number,
  },
  { _id: false }
);

const damageAssessmentSchema = new Schema(
  {
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, unique: true },
    order: { type: Schema.Types.ObjectId, ref: "TransportOrder", required: true },
    status: { type: String, enum: Object.values(ASSESSMENT_STATUS), default: ASSESSMENT_STATUS.AWAITING_DRIVER },
    basis: { type: String, enum: ["buyer", "driver", "manager"], default: "buyer" },
    items: [assessmentItemSchema],
    totals: { type: Schema.Types.Mixed, default: {} },
    discrepancy: {
      flagged: { type: Boolean, default: false },
      details: [{ fishName: String, field: String, driverKg: Number, buyerKg: Number, loadedKg: Number, differenceKg: Number }],
    },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt: { type: Date, default: null },
    managerNote: { type: String, default: "" },
    responsibility: {
      party: { type: String, enum: RESPONSIBILITY_PARTIES, default: "Undetermined" },
      // Used when party is "Shared Responsibility": percentages must total 100.
      shares: [{ party: { type: String, enum: RESPONSIBILITY_PARTIES }, percent: Number, _id: false }],
      approved: { type: Boolean, default: false },
      approvedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      approvedAt: { type: Date, default: null },
      note: { type: String, default: "" },
    },
  },
  { timestamps: true }
);

const m = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
module.exports = {
  DeliveryAssignment: m("DeliveryAssignment", deliveryAssignmentSchema),
  DeliveryRecord: m("DeliveryRecord", deliveryRecordSchema),
  LoadingRecord: m("LoadingRecord", loadingRecordSchema),
  GpsPoint: m("GpsPoint", gpsPointSchema),
  DriverDamageReport: m("DriverDamageReport", driverDamageReportSchema),
  BuyerVerification: m("BuyerVerification", buyerVerificationSchema),
  DamageAssessment: m("DamageAssessment", damageAssessmentSchema),
};
