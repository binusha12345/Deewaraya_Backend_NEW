// Documents shared between a boat's owner and driver (licences, permits, insurance, boat papers).
const mongoose = require("mongoose");

const boatFileSchema = new mongoose.Schema(
  {
    boat: { type: mongoose.Schema.Types.ObjectId, ref: "Boat", required: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, required: true, maxlength: 120 },
    category: { type: String, enum: ["licence", "permit", "insurance", "boat_document", "other"], default: "other" },
    expiresAt: { type: Date, default: null },
    url: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, default: 0 },
  },
  { timestamps: true }
);

module.exports = mongoose.models.BoatFile || mongoose.model("BoatFile", boatFileSchema);
