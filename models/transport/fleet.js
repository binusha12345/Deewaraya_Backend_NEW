// Trucks, maintenance history and fuel records.
const mongoose = require("mongoose");
const { Schema } = mongoose;
const { TRUCK_CONDITIONS, TRUCK_AVAILABILITY, FUEL_TYPES } = require("../../services/transport/constants");

const truckSchema = new Schema(
  {
    registrationNumber: { type: String, required: true, unique: true, trim: true, uppercase: true },
    model: { type: String, required: true, trim: true },
    truckType: { type: String, required: true, trim: true },
    maxCapacityKg: { type: Number, required: true, min: 1 },
    refrigerated: { type: Boolean, default: false },
    condition: { type: String, enum: TRUCK_CONDITIONS, default: "Good" },
    fuelType: { type: String, enum: FUEL_TYPES, required: true },
    fuelTankCapacityL: { type: Number, required: true, min: 1 },
    currentFuelL: { type: Number, default: 0, min: 0 },
    // Measured efficiency, used to check fuel sufficiency. Left null until recorded.
    fuelEfficiencyKmPerL: { type: Number, default: null, min: 0 },
    odometerKm: { type: Number, default: null, min: 0 },
    lastMaintenanceDate: { type: Date, default: null },
    nextMaintenanceDate: { type: Date, default: null },
    availability: { type: String, enum: TRUCK_AVAILABILITY, default: "available" },
    homeHarbour: { type: Schema.Types.ObjectId, ref: "Harbour", default: null },
    notes: { type: String, default: "" },
  },
  { timestamps: true }
);

const truckMaintenanceSchema = new Schema(
  {
    truck: { type: Schema.Types.ObjectId, ref: "Truck", required: true, index: true },
    type: { type: String, enum: ["service", "repair", "inspection", "breakdown", "other"], required: true },
    description: { type: String, required: true },
    cost: { type: Number, default: 0, min: 0 },
    performedAt: { type: Date, required: true },
    nextDueDate: { type: Date, default: null },
    conditionAfter: { type: String, enum: TRUCK_CONDITIONS, default: null },
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", default: null },
    recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

const truckFuelRecordSchema = new Schema(
  {
    truck: { type: Schema.Types.ObjectId, ref: "Truck", required: true, index: true },
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", default: null, index: true },
    returnRequest: { type: Schema.Types.ObjectId, ref: "ReturnRequest", default: null },
    kind: { type: String, enum: ["start_reading", "purchase", "end_reading", "manual_reading"], required: true },
    litres: { type: Number, required: true, min: 0 }, // purchased litres, or the gauge reading
    pricePerLitre: { type: Number, default: null, min: 0 },
    totalCost: { type: Number, default: null, min: 0 },
    odometerKm: { type: Number, default: null, min: 0 },
    photos: [String],
    recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    recordedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = {
  Truck: mongoose.models.Truck || mongoose.model("Truck", truckSchema),
  TruckMaintenance: mongoose.models.TruckMaintenance || mongoose.model("TruckMaintenance", truckMaintenanceSchema),
  TruckFuelRecord: mongoose.models.TruckFuelRecord || mongoose.model("TruckFuelRecord", truckFuelRecordSchema),
};
