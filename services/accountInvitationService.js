const crypto = require("crypto");
const sendEmail = require("../utils/sendEmail");

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);

const issueAccountInvitation = async (user) => {
  const clientUrl = process.env.CLIENT_URL;
  if (!clientUrl) throw new Error("CLIENT_URL must be configured to send account invitations");

  const token = crypto.randomBytes(32).toString("hex");
  user.resetPasswordToken = crypto.createHash("sha256").update(token).digest("hex");
  user.resetPasswordExpire = Date.now() + 24 * 60 * 60 * 1000;
  await user.save();

  const activationUrl = `${clientUrl.replace(/\/$/, "")}/reset-password/${token}`;
  try {
    await sendEmail({
      toEmail: user.email,
      subject: "Activate your Deewaraya account",
      htmlContent: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto">
          <h2>Hello ${escapeHtml(user.name)},</h2>
          <p>Your Deewaraya account has been created. Use the secure link below to set your password and activate access.</p>
          <p><a href="${activationUrl}">Set your password</a></p>
          <p>This invitation expires in 24 hours. If it expires, contact your Boat Owner or an Admin for a new invitation.</p>
        </div>
      `,
    });
  } catch (error) {
    user.resetPasswordToken = null;
    user.resetPasswordExpire = null;
    await user.save();
    throw error;
  }
};

module.exports = issueAccountInvitation;
