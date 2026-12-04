// A text message to be sent later (e.g. written at night, delivered at 4:00 am).
const mongoose = require("mongoose");

const scheduledMessageSchema = new mongoose.Schema(
  {
    sender: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    threadId: { type: String, required: true }, // boat id or "group:<ownerId>"
    kind: { type: String, enum: ["text", "quick"], default: "text" },
    text: { type: String, required: true, maxlength: 2000 },
    quickKey: { type: String, default: null },
    scheduledFor: { type: Date, required: true, index: true },
    status: { type: String, enum: ["scheduled", "sending", "sent", "cancelled", "failed"], default: "scheduled", index: true },
    sentMessage: { type: mongoose.Schema.Types.ObjectId, ref: "Message", default: null },
    error: { type: String, default: "" },
  },
  { timestamps: true }
);

module.exports = mongoose.models.ScheduledMessage || mongoose.model("ScheduledMessage", scheduledMessageSchema);
