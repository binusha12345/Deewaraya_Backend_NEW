// Harbours, fish types and harbour fish inventory.
const mongoose = require("mongoose");
const { Schema } = mongoose;

const geoPoint = new Schema(
  { latitude: { type: Number, default: null }, longitude: { type: Number, default: null } },
  { _id: false }
);

const harbourSchema = new Schema(
  {
    name: { type: String, required: true, unique: true, trim: true },
    code: { type: String, required: true, unique: true, trim: true, uppercase: true },
    island: { type: String, default: "", trim: true },
    address: { type: String, default: "", trim: true },
    location: { type: geoPoint, default: () => ({}) },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const fishTypeSchema = new Schema(
  {
    // Matches Finance.fishEntries[].fishName and the CFHC price feed names.
    name: { type: String, required: true, unique: true, trim: true },
    localName: { type: String, default: "", trim: true },
    category: { type: String, default: "", trim: true },
    imageUrl: { type: String, default: "" },
    // Reference market price (from CFHC feed or set by a manager). Orders store their own agreed price.
    marketPricePerKg: { type: Number, default: null, min: 0 },
    priceSource: { type: String, default: "" },
    priceUpdatedAt: { type: Date, default: null },
    requiresRefrigeration: { type: Boolean, default: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

// One inventory lot = fish of one type available at one harbour from one source.
const fishInventorySchema = new Schema(
  {
    fishType: { type: Schema.Types.ObjectId, ref: "FishType", required: true, index: true },
    harbour: { type: Schema.Types.ObjectId, ref: "Harbour", required: true, index: true },
    availableKg: { type: Number, required: true, min: 0 },
    reservedKg: { type: Number, default: 0, min: 0 },
    soldKg: { type: Number, default: 0, min: 0 },
    pricePerKg: { type: Number, required: true, min: 0 },
    catchDate: { type: Date, default: Date.now },
    // Link to the existing boat system when the lot came from an owner's daily catch record.
    source: { type: String, enum: ["finance_record", "manual", "return"], default: "manual" },
    sourceFinance: { type: Schema.Types.ObjectId, ref: "DailyFinance", default: null },
    sourceOwner: { type: Schema.Types.ObjectId, ref: "User", default: null },
    sourceBoat: { type: Schema.Types.ObjectId, ref: "Boat", default: null },
    status: { type: String, enum: ["available", "depleted", "withdrawn"], default: "available" },
    notes: { type: String, default: "" },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);
// A finance record's fish entry can be published to inventory only once.
fishInventorySchema.index(
  { sourceFinance: 1, fishType: 1 },
  { unique: true, partialFilterExpression: { sourceFinance: { $type: "objectId" } } }
);

module.exports = {
  geoPoint,
  Harbour: mongoose.models.Harbour || mongoose.model("Harbour", harbourSchema),
  FishType: mongoose.models.FishType || mongoose.model("FishType", fishTypeSchema),
  FishInventory: mongoose.models.FishInventory || mongoose.model("FishInventory", fishInventorySchema),
};
