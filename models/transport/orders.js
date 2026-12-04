// Buyer fish orders. Order items are an embedded array (each with its own _id) because an item
// never exists outside its order; inventory allocations reference FishInventory lots.
const mongoose = require("mongoose");
const { Schema } = mongoose;
const { geoPoint } = require("./catalog");
const { ORDER_STATUS } = require("../../services/transport/constants");

const allocationSchema = new Schema(
  { lot: { type: Schema.Types.ObjectId, ref: "FishInventory", required: true }, kg: { type: Number, required: true } },
  { _id: false }
);

const orderItemSchema = new Schema({
  fishType: { type: Schema.Types.ObjectId, ref: "FishType", required: true },
  fishName: { type: String, required: true },
  quantityKg: { type: Number, required: true, min: 0.01 },
  expectedPricePerKg: { type: Number, required: true, min: 0 },
  // Price the manager approved; all valuations after approval use this.
  approvedPricePerKg: { type: Number, default: null, min: 0 },
  lineValue: { type: Number, default: 0 },
  allocations: [allocationSchema],
});

const statusEntrySchema = new Schema(
  {
    status: String,
    by: { type: Schema.Types.ObjectId, ref: "User" },
    at: { type: Date, default: Date.now },
    note: String,
  },
  { _id: false }
);

const transportOrderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    buyer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    harbour: { type: Schema.Types.ObjectId, ref: "Harbour", required: true },
    items: { type: [orderItemSchema], validate: [(v) => v.length > 0, "At least one item is required"] },
    totalQuantityKg: { type: Number, default: 0 },
    totalValue: { type: Number, default: 0 },
    destination: {
      label: { type: String, default: "" },
      address: { type: String, required: true },
      island: { type: String, default: "" },
      location: { type: geoPoint, default: () => ({}) },
    },
    estimatedDistanceKm: { type: Number, default: null },
    deliveryDate: { type: Date, required: true },
    instructions: { type: String, default: "", maxlength: 1000 },
    status: { type: String, enum: Object.values(ORDER_STATUS), default: ORDER_STATUS.PENDING, index: true },
    statusHistory: [statusEntrySchema],
    approvedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: "" },
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", default: null },
    idempotencyKey: { type: String, default: undefined },
  },
  { timestamps: true }
);
transportOrderSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
transportOrderSchema.index({ status: 1, deliveryDate: 1 });

// Totals are always derived from items. Before approval the buyer's expected price is used.
transportOrderSchema.pre("validate", function () {
  const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
  let qty = 0;
  let value = 0;
  for (const it of this.items) {
    const price = it.approvedPricePerKg ?? it.expectedPricePerKg;
    it.lineValue = r2(it.quantityKg * price);
    qty += it.quantityKg;
    value += it.lineValue;
  }
  this.totalQuantityKg = r2(qty);
  this.totalValue = r2(value);
});

module.exports = {
  TransportOrder: mongoose.models.TransportOrder || mongoose.model("TransportOrder", transportOrderSchema),
};
