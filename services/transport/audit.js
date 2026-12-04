const { AuditLog } = require("../../models/transport");

// Strip big/sensitive fields before storing a snapshot.
const snap = (doc) => {
  if (!doc) return null;
  const o = typeof doc.toObject === "function" ? doc.toObject({ depopulate: true }) : { ...doc };
  delete o.password;
  delete o.__v;
  return o;
};

// Records an important action. Pass the session when inside a transaction so it commits atomically.
const audit = async (req, { action, entityType, entityId, before = null, after = null, reason = "" }, session) => {
  await AuditLog.create(
    [
      {
        actor: req?.user?._id || null,
        actorRole: req?.user?.role || "system",
        action,
        entityType,
        entityId,
        before: snap(before),
        after: snap(after),
        reason,
        ip: req?.ip || "",
      },
    ],
    { session: session || undefined }
  );
};

module.exports = { audit, snap };
