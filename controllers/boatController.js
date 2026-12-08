const Boat = require("../models/Boat");
const User = require("../models/User");
const Notification = require("../models/Notification");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const issueAccountInvitation = require("../services/accountInvitationService");

const createBoat = async (req, res) => {
  try {
    // ✅ DEBUG - See what's coming in
    console.log("═══════════════════════════════════════");
    console.log("📥 REQ BODY:", req.body);
    console.log("📥 REQ FILE:", req.file);
    console.log("📥 REQ USER ID:", req.user?.id);
    console.log("═══════════════════════════════════════");

    const {
      boatName,
      registrationNumber,
      boatType,
      modelYear,
      engineSerial,
      fuelCapacity,
      horsepower,
      engineType,        // ✅ ADD THIS
      boatStatus,
      latitude,
      longitude,
    } = req.body;

    // ✅ Updated validation - check all required fields
    if (
      !boatName ||
      !registrationNumber ||
      !boatType ||
      !modelYear ||
      !engineSerial ||
      !engineType ||
      !fuelCapacity ||
      !horsepower
    ) {
      return res.status(400).json({
        success: false,
        message: "All required fields must be filled",
      });
    }

    // ✅ Check duplicate registration
    const existingBoat = await Boat.findOne({ registrationNumber });
    if (existingBoat) {
      return res.status(400).json({
        success: false,
        message: `Registration number "${registrationNumber}" already exists. Please use a different one.`,
      });
    }

    // ✅ Multer file
    const imageUrl = req.file ? `/uploads/boats/${req.file.filename}` : "";

    const boat = await Boat.create({
      owner: req.user.id,
      boatName,
      registrationNumber,
      boatType,
      modelYear,
      engineSerial,
      fuelCapacity: fuelCapacity ? Number(fuelCapacity) : 0,
      horsepower: horsepower ? Number(horsepower) : 0,
      engineType,        // ✅ ADD THIS
      imageUrl,
      boatStatus: boatStatus || "ACTIVE",
      latitude: latitude ? Number(latitude) : null,
      longitude: longitude ? Number(longitude) : null,
    });

    console.log("✅ Boat created successfully:", boat._id);

    res.status(201).json({
      success: true,
      message: "Boat registered successfully",
      boat,
    });
  } catch (error) {
    // ✅ Better error logging
    console.error("═══════════════════════════════════════");
    console.error("❌ CREATE BOAT ERROR:", error);
    console.error("❌ MESSAGE:", error.message);
    console.error("❌ NAME:", error.name);
    console.error("❌ CODE:", error.code);
    console.error("═══════════════════════════════════════");

    // Duplicate key error
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: `Registration number already exists. Try a different one.`,
      });
    }

    // Mongoose validation error
    if (error.name === "ValidationError") {
      const messages = Object.values(error.errors).map((e) => e.message);
      return res.status(400).json({
        success: false,
        message: messages.join(", "),
      });
    }

    // Any other error - send actual message
    res.status(500).json({
      success: false,
      message: error.message || "Server error while creating boat",
    });
  }
};

const getMyBoats = async (req, res) => {
  try {
    const boats = await Boat.find({ owner: req.user.id })
      .populate("driver", "name email")
      .sort({ createdAt: -1 });
    res.status(200).json(boats);
  } catch (error) {
    console.error("Get Boats Error:", error.message);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

const getAssignedBoats = async (req, res) => {
  try {
    if (req.user.role !== "driver") {
      return res.status(403).json({ message: "Drivers only" });
    }
    const boats = await Boat.find({ driver: req.user._id })
      .select("boatName registrationNumber boatType modelYear engineSerial engineType fuelCapacity horsepower boatStatus imageUrl latitude longitude createdAt connectionStatus connectionCheckedAt owner")
      .populate("owner", "name email")
      .sort({ boatName: 1 });
    return res.status(200).json(boats);
  } catch (error) {
    console.error("Get assigned boats error:", error.message);
    return res.status(500).json({ message: "Could not load assigned boats" });
  }
};

const getDrivers = async (req, res) => {
  try {
    if (req.user.role !== "owner") {
      return res.status(403).json({ message: "Owners only" });
    }
    const assignedHere = await Boat.distinct("driver", {
      owner: req.user._id,
      driver: { $ne: null },
    });
    const drivers = await User.find({
      role: "driver",
      $or: [{ ownerId: req.user._id }, { _id: { $in: assignedHere } }],
    })
      .select("name email phone nic address status accountStatus ownerId boatId verificationStatus")
      .populate("boatId", "boatName registrationNumber")
      .sort({ name: 1 });
    return res.status(200).json(drivers);
  } catch (error) {
    console.error("Get drivers error:", error.message);
    return res.status(500).json({ message: "Could not load drivers" });
  }
};

const registerBoatDriver = async (req, res) => {
  let driver;
  let assignedBoatId;
  try {
    if (req.user.role !== "owner") {
      return res.status(403).json({ message: "Only Boat Owners can register Boat Drivers" });
    }

    const { name, email, phone, nic, address, boatId } = req.body || {};
    const cleanName = typeof name === "string" ? name.trim() : "";
    const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    const cleanPhone = typeof phone === "string" ? phone.trim() : "";
    const cleanNic = typeof nic === "string" ? nic.trim() : "";
    const cleanAddress = typeof address === "string" ? address.trim() : "";

    if (
      cleanName.length < 2 ||
      cleanName.length > 50 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) ||
      !/^[0-9]{10}$/.test(cleanPhone) ||
      !/^[0-9]{12}$/.test(cleanNic) ||
      !cleanAddress ||
      !/^[a-f\d]{24}$/i.test(boatId || "")
    ) {
      return res.status(400).json({ message: "Enter valid driver details and select one of your boats" });
    }

    const boat = await Boat.findOne({ _id: boatId, owner: req.user._id });
    if (!boat) {
      return res.status(404).json({ message: "Selected boat is not in your fleet" });
    }
    if (boat.driver) {
      return res.status(409).json({ message: "This boat already has an assigned driver" });
    }

    const escapedName = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const duplicate = await User.findOne({
      $or: [
        { name: { $regex: new RegExp(`^${escapedName}$`, "i") } },
        { email: cleanEmail },
        { phone: cleanPhone },
        { nic: cleanNic },
      ],
    }).select("_id");
    if (duplicate) {
      return res.status(409).json({ message: "A user with this name, email, phone, or NIC already exists" });
    }

    const temporaryPassword = crypto.randomBytes(32).toString("hex");
    const password = await bcrypt.hash(temporaryPassword, 10);
    driver = await User.create({
      name: cleanName,
      email: cleanEmail,
      phone: cleanPhone,
      nic: cleanNic,
      address: cleanAddress,
      password,
      role: "driver",
      ownerId: req.user._id,
      createdBy: req.user._id,
      boatId: boat._id,
      verified: true,
      accountStatus: "invited",
      status: "invited",
    });

    const assignment = await Boat.updateOne(
      { _id: boat._id, owner: req.user._id, driver: null },
      { $set: { driver: driver._id } }
    );
    if (assignment.modifiedCount !== 1) {
      await User.deleteOne({ _id: driver._id });
      driver = null;
      return res.status(409).json({ message: "This boat was assigned to another driver. Refresh and try again." });
    }
    assignedBoatId = boat._id;

    try {
      await issueAccountInvitation(driver);
    } catch (error) {
      await Boat.updateOne(
        { _id: boat._id, owner: req.user._id, driver: driver._id },
        { $set: { driver: null } }
      );
      await User.deleteOne({ _id: driver._id });
      assignedBoatId = null;
      driver = null;
      console.error("Driver invitation email failed:", error.message);
      return res.status(502).json({ message: "Driver account was not created because the activation invitation could not be sent" });
    }

    return res.status(201).json({
      success: true,
      message: "Boat Driver invited. They must set a password from the email invitation before signing in.",
      driver: {
        _id: driver._id,
        name: driver.name,
        email: driver.email,
        phone: driver.phone,
        nic: driver.nic,
        address: driver.address,
        accountStatus: driver.accountStatus,
        boatId: boat._id,
      },
    });
  } catch (error) {
    if (assignedBoatId && driver?._id) {
      await Boat.updateOne(
        { _id: assignedBoatId, owner: req.user._id, driver: driver._id },
        { $set: { driver: null } }
      );
    }
    if (driver?._id) await User.deleteOne({ _id: driver._id });
    console.error("Register Boat Driver error:", error.message);
    if (error.code === 11000) {
      return res.status(409).json({ message: "A user with this email, phone, NIC, or name already exists" });
    }
    return res.status(500).json({ message: "Could not register Boat Driver" });
  }
};

const findOwnerDriver = async (ownerId, driverId) => {
  const assignedDriverIds = await Boat.distinct("driver", {
    owner: ownerId,
    driver: { $ne: null },
  });
  return User.findOne({
    _id: driverId,
    role: "driver",
    $or: [
      { ownerId },
      { _id: { $in: assignedDriverIds } },
    ],
  });
};

const updateOwnerDriver = async (req, res) => {
  try {
    if (req.user.role !== "owner") {
      return res.status(403).json({ message: "Only Boat Owners can manage Boat Drivers" });
    }
    if (!/^[a-f\d]{24}$/i.test(req.params.driverId)) {
      return res.status(400).json({ message: "Invalid driver ID" });
    }
    const driver = await findOwnerDriver(req.user._id, req.params.driverId);
    if (!driver) return res.status(404).json({ message: "Boat Driver not found in your fleet" });

    const body = req.body || {};
    const editableFields = ["name", "email", "phone", "nic", "address"];
    for (const field of editableFields) {
      if (body[field] === undefined) continue;
      if (typeof body[field] !== "string" || !body[field].trim()) {
        return res.status(400).json({ message: `${field} is required` });
      }
      driver[field] = field === "email" ? body[field].trim().toLowerCase() : body[field].trim();
    }
    if (
      driver.name.length < 2 ||
      driver.name.length > 50 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(driver.email) ||
      !/^[0-9]{10}$/.test(driver.phone) ||
      !/^[0-9]{12}$/.test(driver.nic) ||
      !driver.address
    ) {
      return res.status(400).json({ message: "Driver details are invalid" });
    }
    const escapedName = driver.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const duplicate = await User.findOne({
      _id: { $ne: driver._id },
      $or: [
        { name: { $regex: new RegExp(`^${escapedName}$`, "i") } },
        { email: driver.email },
        { phone: driver.phone },
        { nic: driver.nic },
      ],
    }).select("_id");
    if (duplicate) {
      return res.status(409).json({ message: "Email, phone, NIC, or name is already in use" });
    }

    if (body.boatId !== undefined) {
      if (!/^[a-f\d]{24}$/i.test(body.boatId || "")) {
        return res.status(400).json({ message: "Select a valid boat" });
      }
      const newBoat = await Boat.findOne({ _id: body.boatId, owner: req.user._id });
      if (!newBoat) return res.status(404).json({ message: "Selected boat is not in your fleet" });
      if (newBoat.driver && String(newBoat.driver) !== String(driver._id)) {
        return res.status(409).json({ message: "Selected boat already has an assigned driver" });
      }
      const previousBoat = await Boat.findOne({ owner: req.user._id, driver: driver._id });
      if (previousBoat && String(previousBoat._id) !== String(newBoat._id)) {
        previousBoat.driver = null;
        await previousBoat.save();
      }
      newBoat.driver = driver._id;
      driver.boatId = newBoat._id;
      driver.ownerId = req.user._id;
      driver.createdBy = driver.createdBy || req.user._id;
      await newBoat.save();
    }

    await driver.save();
    return res.json({
      success: true,
      message: "Boat Driver details updated",
      driver: {
        _id: driver._id,
        name: driver.name,
        email: driver.email,
        phone: driver.phone,
        nic: driver.nic,
        address: driver.address,
        accountStatus: driver.accountStatus,
        boatId: driver.boatId,
      },
    });
  } catch (error) {
    console.error("Update Boat Driver error:", error.message);
    if (error.code === 11000) {
      return res.status(409).json({ message: "Email, phone, NIC, or name is already in use" });
    }
    return res.status(500).json({ message: "Could not update Boat Driver" });
  }
};

const setOwnerDriverStatus = async (req, res) => {
  try {
    if (req.user.role !== "owner") {
      return res.status(403).json({ message: "Only Boat Owners can manage Boat Drivers" });
    }
    if (!/^[a-f\d]{24}$/i.test(req.params.driverId)) {
      return res.status(400).json({ message: "Invalid driver ID" });
    }
    const { accountStatus } = req.body || {};
    if (!["active", "deactivated"].includes(accountStatus)) {
      return res.status(400).json({ message: "Select active or deactivated status" });
    }

    const driver = await findOwnerDriver(req.user._id, req.params.driverId);
    if (!driver) return res.status(404).json({ message: "Boat Driver not found in your fleet" });
    if (driver.accountStatus === "invited" && accountStatus === "active") {
      return res.status(409).json({ message: "The driver must accept the invitation before activation" });
    }
    if (driver.accountStatus === "approval_pending" && accountStatus === "active") {
      return res.status(409).json({ message: "Approve the driver's registration request before activating the account" });
    }
    if (driver.status === "rejected" && accountStatus === "active") {
      return res.status(409).json({ message: "A rejected driver registration cannot be activated" });
    }

    driver.accountStatus = accountStatus;
    driver.status = accountStatus;
    await driver.save();
    return res.json({
      success: true,
      driver: {
        _id: driver._id,
        name: driver.name,
        email: driver.email,
        status: driver.status,
        accountStatus: driver.accountStatus,
        boatId: driver.boatId,
      },
    });
  } catch (error) {
    console.error("Update Boat Driver status error:", error.message);
    return res.status(500).json({ message: "Could not update Boat Driver status" });
  }
};

const updateOwnerDriverApproval = async (req, res) => {
  let boatAssigned = false;
  let driverUpdated = false;
  let notification;
  let decisionUpdate;
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.driverId)) {
      return res.status(400).json({ message: "Invalid driver ID" });
    }
    const { decision } = req.body || {};
    if (!["approved", "rejected"].includes(decision)) {
      return res.status(400).json({ message: "Select approved or rejected" });
    }

    const driver = await User.findOne({
      _id: req.params.driverId,
      role: "driver",
      ownerId: req.user._id,
      accountStatus: "approval_pending",
      status: "pending",
    });
    if (!driver) {
      return res.status(404).json({ message: "Pending driver registration not found" });
    }

    notification = await Notification.findOne({
      owner: req.user._id,
      boat: driver.boatId,
      requester: driver._id,
      type: "driver_registration",
      requestStatus: "pending",
    });
    if (!notification) {
      return res.status(404).json({ message: "Pending driver notification not found" });
    }

    if (decision === "approved") {
      const assignment = await Boat.updateOne(
        { _id: driver.boatId, owner: req.user._id, driver: null, boatStatus: "ACTIVE" },
        { $set: { driver: driver._id } }
      );
      if (assignment.modifiedCount !== 1) {
        return res.status(409).json({ message: "This boat is no longer available for driver assignment" });
      }
      boatAssigned = true;
    }

    decisionUpdate = decision === "approved"
      ? {
          accountStatus: "active",
          status: "active",
          verified: true,
          verificationStatus: "verified",
        }
      : {
          accountStatus: "deactivated",
          status: "rejected",
          verified: false,
          verificationStatus: "rejected",
        };
    const result = await User.updateOne(
      {
        _id: driver._id,
        role: "driver",
        ownerId: req.user._id,
        accountStatus: "approval_pending",
        status: "pending",
      },
      { $set: decisionUpdate }
    );
    if (result.modifiedCount !== 1) {
      if (boatAssigned) {
        await Boat.updateOne(
          { _id: driver.boatId, owner: req.user._id, driver: driver._id },
          { $set: { driver: null } }
        );
        boatAssigned = false;
      }
      return res.status(409).json({ message: "This driver registration has already been processed" });
    }
    driverUpdated = true;

    notification.requestStatus = decision;
    notification.readAt = new Date();
    await notification.save();
    await notification.populate([
      { path: "boat", select: "boatName registrationNumber" },
      { path: "requester", select: "name email" },
    ]);

    const io = req.app.get("io");
    io?.to(`owner:${req.user._id}`).emit("notification:updated", notification);
    io?.to(`driver:${driver._id}`).emit("driver:registration-decision", { decision });
    return res.status(200).json({
      success: true,
      message: decision === "approved" ? "Boat Driver approved" : "Boat Driver registration rejected",
      driver: {
        _id: driver._id,
        name: driver.name,
        email: driver.email,
        accountStatus: decisionUpdate.accountStatus,
        status: decisionUpdate.status,
        boatId: driver.boatId,
      },
      notification,
    });
  } catch (error) {
    if (notification?._id) {
      try {
        await Notification.updateOne(
          {
            _id: notification._id,
            owner: req.user._id,
            type: "driver_registration",
          },
          { $set: { requestStatus: "pending", readAt: null } }
        );
      } catch (rollbackError) {
        console.error("Driver approval notification rollback error:", rollbackError.message);
      }
    }
    if (driverUpdated) {
      try {
        await User.updateOne(
          {
            _id: req.params.driverId,
            ownerId: req.user._id,
            accountStatus: decisionUpdate?.accountStatus,
            status: decisionUpdate?.status,
          },
          {
            $set: {
              accountStatus: "approval_pending",
              status: "pending",
              verified: false,
              verificationStatus: "pending",
            },
          }
        );
      } catch (rollbackError) {
        console.error("Driver approval account rollback error:", rollbackError.message);
      }
    }
    if (boatAssigned) {
      try {
        await Boat.updateOne(
          { driver: req.params.driverId, owner: req.user._id },
          { $set: { driver: null } }
        );
      } catch (rollbackError) {
        console.error("Driver approval boat rollback error:", rollbackError.message);
      }
    }
    console.error("Approve Boat Driver error:", error.message);
    return res.status(500).json({ message: "Could not process driver registration" });
  }
};

const resendOwnerDriverInvitation = async (req, res) => {
  try {
    if (req.user.role !== "owner") {
      return res.status(403).json({ message: "Only Boat Owners can invite their Boat Drivers" });
    }
    if (!/^[a-f\d]{24}$/i.test(req.params.driverId)) {
      return res.status(400).json({ message: "Invalid driver ID" });
    }
    const driver = await findOwnerDriver(req.user._id, req.params.driverId);
    if (!driver) return res.status(404).json({ message: "Boat Driver not found in your fleet" });
    if (driver.accountStatus !== "invited") {
      return res.status(409).json({ message: "This Boat Driver does not have a pending invitation" });
    }
    await issueAccountInvitation(driver);
    return res.json({ success: true, message: "A new activation invitation was sent" });
  } catch (error) {
    console.error("Resend driver invitation error:", error.message);
    return res.status(502).json({ message: "Could not send a new driver invitation" });
  }
};

const assignBoatDriver = async (req, res) => {
  try {
    if (req.user.role !== "owner") {
      return res.status(403).json({ message: "Owners only" });
    }
    const { driverId } = req.body;
    const boat = await Boat.findOne({ _id: req.params.id, owner: req.user._id });
    if (!boat) return res.status(404).json({ message: "Boat not found" });

    if (driverId) {
      const ownerDriverIds = await Boat.distinct("driver", {
        owner: req.user._id,
        driver: { $ne: null },
      });
      const driver = await User.findOne({
        _id: driverId,
        role: "driver",
        $or: [{ ownerId: req.user._id }, { _id: { $in: ownerDriverIds } }],
      });
      if (!driver) return res.status(400).json({ message: "Select a valid driver" });
      if (driver.accountStatus === "deactivated" || driver.status === "banned") {
        return res.status(409).json({ message: "Activate the driver before assigning them to a boat" });
      }
      if (driver.accountStatus === "approval_pending" || driver.accountStatus === "invited" || driver.status === "pending") {
        return res.status(409).json({ message: "Approve or activate the driver before assigning them to a boat" });
      }
      const otherAssignment = await Boat.findOne({
        driver: driver._id,
        _id: { $ne: boat._id },
      });
      if (otherAssignment && String(otherAssignment.owner) !== String(req.user._id)) {
        return res.status(409).json({ message: "This driver is assigned to another owner's boat" });
      }
      if (otherAssignment) {
        otherAssignment.driver = null;
        await otherAssignment.save();
      }
      const previousDriverId = boat.driver;
      if (previousDriverId && String(previousDriverId) !== String(driver._id)) {
        await User.updateOne(
          { _id: previousDriverId, ownerId: req.user._id },
          { $set: { boatId: null } }
        );
      }
      boat.driver = driver._id;
      driver.boatId = boat._id;
      driver.ownerId = req.user._id;
      await driver.save();
    } else {
      if (boat.driver) {
        await User.updateOne(
          { _id: boat.driver, ownerId: req.user._id },
          { $set: { boatId: null } }
        );
      }
      boat.driver = null;
    }

    await boat.save();
    await boat.populate("driver", "name email");
    return res.status(200).json({ success: true, boat });
  } catch (error) {
    console.error("Assign boat driver error:", error.message);
    return res.status(500).json({ message: "Could not update boat assignment" });
  }
};

// Get ALL boats (for weather page)
const getAllBoats = async (req, res) => {
  try {
    const boats = await Boat.find({}).sort({ createdAt: -1 });
    res.status(200).json(boats);
  } catch (error) {
    console.error("Get All Boats Error:", error.message);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

module.exports = {
  createBoat,
  getMyBoats,
  getAllBoats,
  getAssignedBoats,
  getDrivers,
  registerBoatDriver,
  updateOwnerDriver,
  setOwnerDriverStatus,
  updateOwnerDriverApproval,
  resendOwnerDriverInvitation,
  assignBoatDriver,
};