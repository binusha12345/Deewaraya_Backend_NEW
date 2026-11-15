// Profiles for buyers / truck drivers / managers, device tokens, and driver & manager accounts.
const bcrypt = require("bcryptjs");
const User = require("../../models/User");
const { BuyerProfile, DriverProfile, ManagerProfile, DeviceToken, Truck, DeliveryAssignment } = require("../../models/transport");
const h = require("../../services/transport/helpers");
const { audit } = require("../../services/transport/audit");
const { ROLES, DRIVER_AVAILABILITY } = require("../../services/transport/constants");

const publicUser = (u) => ({
  id: u._id,
  name: u.name,
  email: u.email,
  phone: u.phone,
  address: u.address,
  role: u.role,
  profilePicture: u.profilePicture,
});

const ensureProfile = async (user) => {
  if (user.role === ROLES.BUYER) {
    return (await BuyerProfile.findOne({ user: user._id })) || BuyerProfile.create({ user: user._id, addresses: [] });
  }
  if (user.role === ROLES.DRIVER) {
    return DriverProfile.findOne({ user: user._id }).populate("assignedTruck");
  }
  if (user.role === ROLES.MANAGER) {
    return (await ManagerProfile.findOne({ user: user._id })) || ManagerProfile.create({ user: user._id });
  }
  return null;
};

exports.getMe = async (req, res) => {
  const profile = await ensureProfile(req.user);
  res.json({ success: true, data: { user: publicUser(req.user), profile } });
};

// Buyers manage business name & delivery addresses here. Name/phone/password stay on /api/auth/profile.
exports.updateMe = async (req, res) => {
  if (req.user.role !== ROLES.BUYER) throw h.forbidden("Only buyers can edit their transport profile here");
  const profile = await ensureProfile(req.user);
  if (req.body.businessName !== undefined) profile.businessName = h.str(req.body.businessName, "businessName", { required: false, max: 120 }) || "";
  if (req.body.addresses !== undefined) {
    if (!Array.isArray(req.body.addresses) || req.body.addresses.length > 20) throw h.badRequest("addresses must be an array (max 20)");
    profile.addresses = req.body.addresses.map((a, i) => ({
      label: h.str(a.label, `addresses[${i}].label`, { required: false, max: 50 }) || "Address",
      address: h.str(a.address, `addresses[${i}].address`, { max: 300 }),
      island: h.str(a.island, `addresses[${i}].island`, { required: false, max: 100 }) || "",
      location: h.geo(a.location, `addresses[${i}].location`) || {},
      isDefault: Boolean(a.isDefault),
    }));
  }
  await profile.save();
  res.json({ success: true, data: profile });
};

exports.registerDeviceToken = async (req, res) => {
  const token = h.str(req.body.token, "token", { max: 300 });
  const platform = h.str(req.body.platform, "platform", { required: false, oneOf: ["ios", "android", "web"] }) || "android";
  const app = h.str(req.body.app, "app", { required: false, oneOf: ["buyer", "driver", "web"] }) || "buyer";
  await DeviceToken.findOneAndUpdate({ token }, { user: req.user._id, platform, app }, { upsert: true });
  res.json({ success: true });
};

exports.removeDeviceToken = async (req, res) => {
  await DeviceToken.deleteOne({ token: String(req.body.token || ""), user: req.user._id });
  res.json({ success: true });
};

// Driver toggles online/offline (available/off_duty). Can't go off duty mid-delivery.
exports.setMyAvailability = async (req, res) => {
  const profile = await DriverProfile.findOne({ user: req.user._id });
  if (!profile) throw h.notFound("Driver profile");
  const online = Boolean(req.body.online);
  if (!online && profile.availability === "on_delivery") throw h.conflict("You can't go offline during an active delivery");
  profile.online = online;
  if (profile.availability !== "on_delivery" && profile.availability !== "unavailable") {
    profile.availability = online ? "available" : "off_duty";
  }
  await profile.save();
  res.json({ success: true, data: profile });
};

// ---------- Account creation shared by drivers & managers ----------
const createUserAccount = async (b, role) => {
  const name = h.str(b.name, "name", { max: 50 });
  const email = h.str(b.email, "email", { max: 120 }).toLowerCase();
  const phone = h.str(b.phone, "phone", { max: 10 });
  const nic = h.str(b.nic, "nic", { max: 12 });
  const address = h.str(b.address, "address", { max: 300 });
  const password = h.str(b.password, "password", { max: 128 });
  if (!/^\S+@\S+\.\S+$/.test(email)) throw h.badRequest("email is not valid", { field: "email" });
  if (!/^[0-9]{10}$/.test(phone)) throw h.badRequest("phone must be exactly 10 digits", { field: "phone" });
  if (!/^[0-9]{12}$/.test(nic)) throw h.badRequest("nic must be exactly 12 digits", { field: "nic" });
  if (password.length < 8) throw h.badRequest("password must be at least 8 characters", { field: "password" });
  const dup = await User.findOne({ $or: [{ email }, { phone }, { nic }, { name }] }).lean();
  if (dup) throw h.conflict("A user with this name, email, phone or NIC already exists");
  const hashed = await bcrypt.hash(password, 10);
  return User.create({ name, email, phone, nic, address, password: hashed, role });
};

// ---------- Drivers (manager) ----------
exports.listDrivers = async (req, res) => {
  const filter = {};
  if (req.query.availability) filter.availability = h.str(req.query.availability, "availability", { oneOf: DRIVER_AVAILABILITY });
  const drivers = await DriverProfile.find(filter)
    .populate("user", "name email phone address profilePicture role")
    .populate("assignedTruck", "registrationNumber model maxCapacityKg refrigerated")
    .lean();
  const q = String(req.query.search || "").toLowerCase();
  const rows = drivers.filter(
    (d) => d.user && (!q || d.user.name.toLowerCase().includes(q) || d.licenceNumber.toLowerCase().includes(q) || d.user.phone.includes(q))
  );
  const counts = await DeliveryAssignment.aggregate([
    { $match: { driver: { $in: rows.map((r) => r.user._id) } } },
    { $group: { _id: "$driver", total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ["$status", "Completed"] }, 1, 0] } } } },
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c]));
  res.json({
    success: true,
    data: rows.map((d) => ({
      ...d,
      deliveries: { total: byId.get(String(d.user._id))?.total || 0, completed: byId.get(String(d.user._id))?.completed || 0 },
      licenceExpired: new Date(d.licenceExpiry) < new Date(),
    })),
  });
};

exports.getDriver = async (req, res) => {
  const profile = await DriverProfile.findOne({ user: h.objectId(req.params.userId, "userId") })
    .populate("user", "name email phone address profilePicture")
    .populate("assignedTruck")
    .lean();
  if (!profile) throw h.notFound("Driver");
  const history = await DeliveryAssignment.find({ driver: profile.user._id })
    .populate("order", "orderNumber destination totalQuantityKg")
    .populate("truck", "registrationNumber")
    .sort("-scheduledStart")
    .limit(50)
    .lean();
  res.json({ success: true, data: { ...profile, history } });
};

exports.createDriver = async (req, res) => {
  const b = req.body;
  const licenceNumber = h.str(b.licenceNumber, "licenceNumber", { max: 30 });
  const licenceExpiry = h.date(b.licenceExpiry, "licenceExpiry");
  if (await DriverProfile.findOne({ licenceNumber: licenceNumber.toUpperCase() })) throw h.conflict("Licence number already registered");
  let assignedTruck = null;
  if (b.assignedTruck) {
    assignedTruck = await Truck.findById(h.objectId(b.assignedTruck, "assignedTruck"));
    if (!assignedTruck) throw h.notFound("Truck");
  }
  const user = await createUserAccount(b, ROLES.DRIVER);
  try {
    const profile = await DriverProfile.create({
      user: user._id,
      licenceNumber,
      licenceExpiry,
      assignedTruck: assignedTruck?._id || null,
      createdBy: req.user._id,
    });
    await audit(req, { action: "driver.create", entityType: "DriverProfile", entityId: profile._id, after: profile });
    res.status(201).json({ success: true, data: { user: publicUser(user), profile } });
  } catch (err) {
    await User.deleteOne({ _id: user._id }); // don't leave a half-created account
    throw err;
  }
};

exports.updateDriver = async (req, res) => {
  const profile = await DriverProfile.findOne({ user: h.objectId(req.params.userId, "userId") });
  if (!profile) throw h.notFound("Driver");
  const before = profile.toObject();
  const b = req.body;
  if (b.licenceNumber !== undefined) profile.licenceNumber = h.str(b.licenceNumber, "licenceNumber", { max: 30 });
  if (b.licenceExpiry !== undefined) profile.licenceExpiry = h.date(b.licenceExpiry, "licenceExpiry");
  if (b.availability !== undefined) {
    const a = h.str(b.availability, "availability", { oneOf: DRIVER_AVAILABILITY });
    if (profile.availability === "on_delivery" && a !== "on_delivery") {
      const active = await DeliveryAssignment.exists({ driver: profile.user, status: { $in: ["Loading", "Started", "In Transit", "Delayed", "Arrived"] } });
      if (active) throw h.conflict("Driver is on an active delivery");
    }
    profile.availability = a;
  }
  if (b.assignedTruck !== undefined) {
    profile.assignedTruck = b.assignedTruck ? h.objectId(b.assignedTruck, "assignedTruck") : null;
    if (profile.assignedTruck && !(await Truck.exists({ _id: profile.assignedTruck }))) throw h.notFound("Truck");
  }
  await profile.save();
  await audit(req, { action: "driver.update", entityType: "DriverProfile", entityId: profile._id, before, after: profile });
  res.json({ success: true, data: profile });
};

// ---------- Managers (created by the existing system admin) ----------
exports.createManager = async (req, res) => {
  const user = await createUserAccount(req.body, ROLES.MANAGER);
  const profile = await ManagerProfile.create({
    user: user._id,
    employeeCode: h.str(req.body.employeeCode, "employeeCode", { required: false, max: 30 }) || "",
  });
  res.status(201).json({ success: true, data: { user: publicUser(user), profile } });
};

exports.listManagers = async (req, res) => {
  const users = await User.find({ role: ROLES.MANAGER }).select("name email phone createdAt").lean();
  res.json({ success: true, data: users });
};

exports.listBuyers = async (req, res) => {
  const users = await User.find({ role: ROLES.BUYER }).select("name email phone address createdAt").lean();
  const profiles = await BuyerProfile.find({ user: { $in: users.map((u) => u._id) } }).lean();
  const byUser = new Map(profiles.map((p) => [String(p.user), p]));
  res.json({ success: true, data: users.map((u) => ({ ...u, profile: byUser.get(String(u._id)) || null })) });
};
