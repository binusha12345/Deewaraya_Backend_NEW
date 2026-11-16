// Sends scheduled messages when their time comes (checked every 30 seconds).
const ScheduledMessage = require("../models/ScheduledMessage");

const CHECK_EVERY_MS = 30 * 1000;

const sendDue = async () => {
  const { deliverScheduled } = require("../controllers/messageController");
  const due = await ScheduledMessage.find({ status: "scheduled", scheduledFor: { $lte: new Date() } }).sort({ scheduledFor: 1 }).limit(50);
  for (const s of due) {
    // Claim it first so two server processes never send the same message twice.
    const claimed = await ScheduledMessage.findOneAndUpdate({ _id: s._id, status: "scheduled" }, { status: "sending" }, { returnDocument: "after" });
    if (!claimed) continue;
    try {
      const message = await deliverScheduled(claimed);
      await ScheduledMessage.updateOne({ _id: s._id }, { status: "sent", sentMessage: message._id });
    } catch (err) {
      await ScheduledMessage.updateOne({ _id: s._id }, { status: "failed", error: err.message.slice(0, 300) });
    }
  }
};

const startScheduledMessageJob = () => {
  const run = () => sendDue().catch((e) => console.warn("Scheduled message job:", e.message));
  setTimeout(run, 15 * 1000);
  setInterval(run, CHECK_EVERY_MS);
};

module.exports = { startScheduledMessageJob, sendDue };
