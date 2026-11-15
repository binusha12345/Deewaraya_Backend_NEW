// Role profiles that extend the existing User collection (name/email/phone/NIC/password stay in User).
const mongoose = require("mongoose");
const { Schema } = mongoose;
const { geoPoint } = require("./catalog");
const { DRIVER_AVAILABILITY } = require("../../services/transport/constants");

const addressSchema = new Schema({
  label: { type: String, default: "Main", trim: true },
  address: { type: String, required: true, trim: true },
  island: { type: String, default: "", trim: true },
  location: { type: geoPoint, default: () => ({}) },
  isDefault: { type: Boolean, default: false },
});

const buyerProfileSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    businessName: { type: String, default: "", trim: true },
    addresses: [addressSchema],
  },
  { timestamps: true }
);

const driverProfileSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    licenceNumber: { type: String, required: true, unique: true, trim: true, uppercase: true },
    licenceExpiry: { type: Date, required: true },
    assignedTruck: { type: Schema.Types.ObjectId, ref: "Truck", default: null },
    availability: { type: String, enum: DRIVER_AVAILABILITY, default: "available" },
    online: { type: Boolean, default: false },
    createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

const managerProfileSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    employeeCode: { type: String, default: "", trim: true },
    harbours: [{ type: Schema.Types.ObjectId, ref: "Harbour" }],
  },
  { timestamps: true }
);

// Expo / FCM push tokens registered by the mobile apps.
const deviceTokenSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    token: { type: String, required: true, unique: true },
    platform: { type: String, enum: ["ios", "android", "web"], default: "android" },
    app: { type: String, enum: ["buyer", "driver", "web"], default: "buyer" },
  },
  { timestamps: true }
);

module.exports = {
  BuyerProfile: mongoose.models.BuyerProfile || mongoose.model("BuyerProfile", buyerProfileSchema),
  DriverProfile: mongoose.models.DriverProfile || mongoose.model("DriverProfile", driverProfileSchema),
  ManagerProfile: mongoose.models.ManagerProfile || mongoose.model("ManagerProfile", managerProfileSchema),
  DeviceToken: mongoose.models.DeviceToken || mongoose.model("DeviceToken", deviceTokenSchema),
};
