// Expenses, invoices, payments and loss assessments. All figures are actual recorded values (LKR).
const mongoose = require("mongoose");
const { Schema } = mongoose;
const {
  EXPENSE_CATEGORIES,
  EXPENSE_SCOPES,
  PAYMENT_STATUS,
  RESPONSIBILITY_PARTIES,
} = require("../../services/transport/constants");

const expenseRecordSchema = new Schema(
  {
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, index: true },
    returnRequest: { type: Schema.Types.ObjectId, ref: "ReturnRequest", default: null },
    scope: { type: String, enum: EXPENSE_SCOPES, required: true },
    category: { type: String, enum: EXPENSE_CATEGORIES, required: true },
    amount: { type: Number, required: true, min: 0 },
    description: { type: String, default: "", maxlength: 500 },
    // Only for category "fuel": Fuel Consumed = start + purchased - end; amount = consumed x price.
    fuel: {
      startL: { type: Number, default: null },
      purchasedL: { type: Number, default: null },
      endL: { type: Number, default: null },
      consumedL: { type: Number, default: null },
      pricePerLitre: { type: Number, default: null },
    },
    photos: [String],
    status: { type: String, enum: ["submitted", "approved", "rejected"], default: "submitted", index: true },
    recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, default: "" },
    incurredAt: { type: Date, default: Date.now },
    idempotencyKey: { type: String, default: undefined },
  },
  { timestamps: true }
);
expenseRecordSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

const invoiceLineSchema = new Schema(
  {
    fishType: { type: Schema.Types.ObjectId, ref: "FishType" },
    fishName: String,
    pricePerKg: Number,
    loadedKg: Number,
    acceptedKg: Number,
    damagedKg: Number,
    missingKg: Number,
    rejectedKg: Number,
    acceptedValue: Number,
  },
  { _id: false }
);

const adjustmentSchema = new Schema({
  kind: { type: String, enum: ["charge", "discount", "refund"], required: true },
  label: { type: String, required: true },
  amount: { type: Number, required: true, min: 0 },
  approved: { type: Boolean, default: true },
  reason: { type: String, default: "" },
  by: { type: Schema.Types.ObjectId, ref: "User" },
  at: { type: Date, default: Date.now },
});

const invoiceSchema = new Schema(
  {
    invoiceNumber: { type: String, required: true, unique: true },
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, unique: true },
    order: { type: Schema.Types.ObjectId, ref: "TransportOrder", required: true },
    buyer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    buyerSnapshot: { name: String, email: String, phone: String, businessName: String, address: String },
    lines: [invoiceLineSchema],
    adjustments: [adjustmentSchema],
    totals: {
      loadedKg: Number,
      acceptedKg: Number,
      damagedKg: Number,
      missingKg: Number,
      acceptedValue: Number,
      additionalCharges: Number,
      discounts: Number,
      refunds: Number,
      finalPayable: Number,
    },
    amountPaid: { type: Number, default: 0 },
    amountRefunded: { type: Number, default: 0 },
    paymentStatus: { type: String, enum: PAYMENT_STATUS, default: "Pending", index: true },
    currency: { type: String, default: "LKR" },
    issuedAt: { type: Date, default: Date.now },
    dueDate: { type: Date, default: null },
    version: { type: Number, default: 1 },
  },
  { timestamps: true }
);

const paymentRecordSchema = new Schema(
  {
    invoice: { type: Schema.Types.ObjectId, ref: "Invoice", required: true, index: true },
    buyer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    kind: { type: String, enum: ["payment", "refund"], default: "payment" },
    amount: { type: Number, required: true, min: 0.01 },
    method: { type: String, required: true },
    reference: { type: String, default: "" },
    paidAt: { type: Date, default: Date.now },
    note: { type: String, default: "" },
    recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    idempotencyKey: { type: String, default: undefined },
  },
  { timestamps: true }
);
paymentRecordSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
// Same transaction reference cannot be recorded twice against one invoice.
paymentRecordSchema.index(
  { invoice: 1, kind: 1, reference: 1 },
  { unique: true, partialFilterExpression: { reference: { $gt: "" } } }
);

const lossAssessmentSchema = new Schema(
  {
    delivery: { type: Schema.Types.ObjectId, ref: "DeliveryAssignment", required: true, unique: true },
    // Manager-entered recoveries (everything else is pulled from recorded data).
    otherApprovedLosses: { type: Number, default: 0, min: 0 },
    recoveries: { type: Number, default: 0, min: 0 }, // in addition to ReturnRecord.recoveryValue
    insuranceCompensation: { type: Number, default: 0, min: 0 },
    supplierCompensation: { type: Number, default: 0, min: 0 },
    notes: { type: String, default: "" },
    status: { type: String, enum: ["draft", "finalized"], default: "draft" },
    snapshot: { type: Schema.Types.Mixed, default: null }, // frozen figures at finalization
    allocation: [{ party: { type: String, enum: RESPONSIBILITY_PARTIES }, percent: Number, amount: Number, _id: false }],
    finalizedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    finalizedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const m = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
module.exports = {
  ExpenseRecord: m("ExpenseRecord", expenseRecordSchema),
  Invoice: m("Invoice", invoiceSchema),
  PaymentRecord: m("PaymentRecord", paymentRecordSchema),
  LossAssessment: m("LossAssessment", lossAssessmentSchema),
};
