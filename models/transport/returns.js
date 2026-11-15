// Returns: a manager-approved decision about damaged fish, and the record of what actually happened.
const mongoose = require("mongoose");
const { Schema } = mongoose;
const { RETURN_DECISIONS, RETURN_STATUS } = require("../../services/transport/constants");

const returnRequestSchema = new Schema(
  {
    returnNumber: { type: String, required: true, unique: true },
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, index: true },
    fishType: { type: Schema.Types.ObjectId, ref: "FishType", required: true },
    fishName: String,
    damagedKg: { type: Number, required: true, min: 0 }, // approved damaged qty at time of request
    returnKg: { type: Number, required: true, min: 0 },
    decision: { type: String, enum: RETURN_DECISIONS, required: true },
    decisionNote: { type: String, default: "" },
    destination: {
      kind: { type: String, enum: ["harbour", "supplier", "disposal_site", "inspection_centre", "none", "other"], default: "harbour" },
      harbour: { type: Schema.Types.ObjectId, ref: "Harbour", default: null },
      address: { type: String, default: "" },
    },
    reason: { type: String, required: true },
    status: { type: String, enum: Object.values(RETURN_STATUS), default: RETURN_STATUS.REQUESTED, index: true },
    statusHistory: [{ status: String, by: { type: Schema.Types.ObjectId, ref: "User" }, at: { type: Date, default: Date.now }, note: String, _id: false }],
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt: { type: Date, default: null },
    plannedDate: { type: Date, default: null },
    truck: { type: Schema.Types.ObjectId, ref: "Truck", default: null },
    driver: { type: Schema.Types.ObjectId, ref: "User", default: null },
    // true = fish ride back on the original truck's return leg. Its fuel is already a "shared"
    // delivery expense, so it must not be charged again as a return cost.
    sharedJourney: { type: Boolean, default: false },
    evidencePhotos: [String],
    idempotencyKey: { type: String, default: undefined },
  },
  { timestamps: true }
);
returnRequestSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

const returnRecordSchema = new Schema(
  {
    returnRequest: { type: Schema.Types.ObjectId, ref: "ReturnRequest", required: true, unique: true },
    returnedKg: { type: Number, default: 0, min: 0 },
    disposedKg: { type: Number, default: 0, min: 0 },
    inspectionResult: { type: String, default: "" },
    // Money actually recovered (resale, salvage). Reduces net loss.
    recoveryValue: { type: Number, default: 0, min: 0 },
    completedAt: { type: Date, default: Date.now },
    notes: { type: String, default: "" },
    photos: [String],
    recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

module.exports = {
  ReturnRequest: mongoose.models.ReturnRequest || mongoose.model("ReturnRequest", returnRequestSchema),
  ReturnRecord: mongoose.models.ReturnRecord || mongoose.model("ReturnRecord", returnRecordSchema),
};
