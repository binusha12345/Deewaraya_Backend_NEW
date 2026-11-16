// Boat chat between a boat owner and the boat's driver, plus system / broadcast / admin messages.
// A "thread" is one boat (owner <-> its driver). Admin messages have no boat and target one user.
const mongoose = require("mongoose");

const KINDS = ["text", "quick", "location", "photo", "voice", "catch", "sos", "system", "broadcast", "admin"];

const messageSchema = new mongoose.Schema(
  {
    boat: { type: mongoose.Schema.Types.ObjectId, ref: "Boat", default: null, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    driver: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    recipient: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true }, // admin messages
    // Group chat: owner id of the group + the members at the time of sending (owner + their drivers)
    group: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    members: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }], default: undefined },
    sender: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    senderRole: { type: String, enum: ["owner", "driver", "system", "admin"], required: true },
    kind: { type: String, enum: KINDS, default: "text" },
    text: { type: String, default: "", maxlength: 2000 },
    quickKey: { type: String, default: null },
    location: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      placeName: { type: String, default: "" },
    },
    attachment: {
      url: { type: String, default: null },
      mimeType: { type: String, default: null },
      durationSec: { type: Number, default: null },
    },
    catch: {
      fishName: { type: String, default: null },
      quantityKg: { type: Number, default: null },
      financeRecord: { type: mongoose.Schema.Types.ObjectId, ref: "DailyFinance", default: null },
    },
    // System messages: what happened + values, so each user sees it in their own language.
    meta: {
      key: { type: String, default: null },
      params: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    // Cached machine translations of the text, e.g. { si: "...", en: "..." }
    translations: { type: Map, of: String, default: undefined },
    reactions: { type: [{ user: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, emoji: String, _id: false }], default: undefined },
    important: { type: Boolean, default: false },
    pinned: { type: Boolean, default: false },
    pinnedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null }, // first time the other side read it (for the ✓✓ tick)
    readBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }], // per-user unread tracking
    deletedAt: { type: Date, default: null },
    clientId: { type: String, default: undefined }, // offline queue de-duplication
    sentViaWhatsApp: { type: Boolean, default: false },
  },
  { timestamps: true }
);

messageSchema.index({ boat: 1, createdAt: -1 });
messageSchema.index({ sender: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: "string" } } });

module.exports = mongoose.models.Message || mongoose.model("Message", messageSchema);
module.exports.KINDS = KINDS;
