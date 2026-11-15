// Role-based authorization. Use after `protect` from authMiddleware.js.
//   router.get("/x", protect, authorize("transport_manager"), handler)
const authorize = (...roles) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: "Not authenticated" });
  }
  if (!roles.includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      message: `Access denied. Allowed roles: ${roles.join(", ")}`,
    });
  }
  next();
};

module.exports = authorize;
