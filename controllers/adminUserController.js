const User = require('../models/User');
const Boat = require('../models/Boat');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { postAdminMessage } = require('../services/messageService');
const issueAccountInvitation = require('../services/accountInvitationService');
const { isVerifiedOwner } = require('../utils/accountAccess');

const cleanAccountDetails = (body = {}) => ({
  name: typeof body.name === 'string' ? body.name.trim() : '',
  email: typeof body.email === 'string' ? body.email.trim().toLowerCase() : '',
  phone: typeof body.phone === 'string' ? body.phone.trim() : '',
  nic: typeof body.nic === 'string' ? body.nic.trim() : '',
  address: typeof body.address === 'string' ? body.address.trim() : '',
});

const validateAccountDetails = ({ name, email, phone, nic, address }) =>
  name.length >= 2 &&
  name.length <= 50 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
  /^[0-9]{10}$/.test(phone) &&
  /^[0-9]{12}$/.test(nic) &&
  Boolean(address);

const hasDuplicateAccount = async ({ name, email, phone, nic }) => {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return User.exists({
    $or: [
      { name: { $regex: new RegExp(`^${escapedName}$`, 'i') } },
      { email },
      { phone },
      { nic },
    ],
  });
};

const createInvitedUser = async (details, fields) => {
  const password = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  return User.create({
    ...details,
    ...fields,
    password,
    accountStatus: 'invited',
    status: 'invited',
  });
};

const isPendingOwner = (user) =>
  (user.role === 'owner_applicant' && user.verificationStatus !== 'rejected') ||
  (user.role === 'owner' && user.verified !== true && user.verificationStatus !== 'verified');

// Get all users
const getAllUsers = async (req, res) => {
  try {
    const users = await User.find()
      .select('-password -resetPasswordToken -resetPasswordExpire')
      .sort({ createdAt: -1 });
    
    // Get boat count for each user
    const usersWithStats = await Promise.all(
      users.map(async (user) => {
        const boatCount = await Boat.countDocuments({ owner: user._id });
        return {
          ...user.toObject(),
          stats: {
            boats: boatCount,
            trips: 0,
            catches: 0,
            revenue: 0
          }
        };
      })
    );

    res.status(200).json({
      success: true,
      count: usersWithStats.length,
      users: usersWithStats
    });
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch users' });
  }
};

// Get single user details
const getUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
      .select('-password -resetPasswordToken -resetPasswordExpire');
    
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const boats = await Boat.find({ owner: user._id });

    res.status(200).json({
      success: true,
      user: {
        ...user.toObject(),
        boats,
        stats: {
          boats: boats.length,
          trips: 0,
          catches: 0,
          revenue: 0
        }
      }
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch user' });
  }
};

// Verify user
const verifyUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    if (!isPendingOwner(user)) {
      return res.status(409).json({ success: false, message: 'Only pending Boat Owner accounts can be approved' });
    }

    user.role = 'owner';
    user.verified = true;
    user.verificationStatus = 'verified';
    user.accountStatus = 'active';
    user.status = 'active';
    await user.save();

    res.status(200).json({
      success: true,
      message: 'User verified successfully',
      user: user.toObject({ transform: (_doc, value) => {
        delete value.password;
        delete value.resetPasswordToken;
        delete value.resetPasswordExpire;
        return value;
      } }),
    });
  } catch (error) {
    console.error('Verify error:', error);
    res.status(500).json({ success: false, message: 'Failed to verify user' });
  }
};

const rejectOwnerApplication = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if (!isPendingOwner(user)) {
      return res.status(409).json({ success: false, message: 'Only pending Boat Owner applications can be rejected' });
    }
    user.role = 'owner_applicant';
    user.verified = false;
    user.verificationStatus = 'rejected';
    user.accountStatus = 'deactivated';
    user.status = 'rejected';
    await user.save();
    return res.json({ success: true, message: 'Boat Owner application rejected' });
  } catch (error) {
    console.error('Reject owner application error:', error);
    return res.status(500).json({ success: false, message: 'Failed to reject Boat Owner application' });
  }
};

const registerBoatOwner = async (req, res) => {
  let user;
  try {
    const details = cleanAccountDetails(req.body);
    if (!validateAccountDetails(details)) {
      return res.status(400).json({ success: false, message: 'Enter valid name, email, phone, NIC, and address' });
    }
    if (await hasDuplicateAccount(details)) {
      return res.status(409).json({ success: false, message: 'A user with this name, email, phone, or NIC already exists' });
    }
    user = await createInvitedUser(details, {
      role: 'owner',
      verified: true,
      verificationStatus: 'verified',
    });
    await issueAccountInvitation(user);
    return res.status(201).json({
      success: true,
      message: 'Verified Boat Owner created. An activation invitation was sent.',
      user: { id: user._id, name: user.name, email: user.email, role: user.role, accountStatus: user.accountStatus },
    });
  } catch (error) {
    if (user?._id) await User.deleteOne({ _id: user._id });
    console.error('Register Boat Owner error:', error.message);
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: 'A user with this email, phone, NIC, or name already exists' });
    }
    return res.status(502).json({ success: false, message: 'Boat Owner account could not be created and activated by email' });
  }
};

const registerBoatDriver = async (req, res) => {
  let user;
  let boat;
  try {
    const details = cleanAccountDetails(req.body);
    const { boatId } = req.body || {};
    if (!validateAccountDetails(details) || !/^[a-f\d]{24}$/i.test(boatId || '')) {
      return res.status(400).json({ success: false, message: 'Enter valid driver details and select a boat' });
    }
    boat = await Boat.findById(boatId).populate('owner');
    if (!boat || !isVerifiedOwner(boat.owner)) {
      return res.status(404).json({ success: false, message: 'Boat or verified Boat Owner not found' });
    }
    if (boat.driver) {
      return res.status(409).json({ success: false, message: 'Selected boat already has an assigned driver' });
    }
    if (await hasDuplicateAccount(details)) {
      return res.status(409).json({ success: false, message: 'A user with this name, email, phone, or NIC already exists' });
    }

    user = await createInvitedUser(details, {
      role: 'driver',
      ownerId: boat.owner._id,
      boatId: boat._id,
      verified: true,
    });
    const assignment = await Boat.updateOne(
      { _id: boat._id, owner: boat.owner._id, driver: null },
      { $set: { driver: user._id } }
    );
    if (assignment.modifiedCount !== 1) {
      await User.deleteOne({ _id: user._id });
      return res.status(409).json({ success: false, message: 'Boat was assigned to another driver. Refresh and retry.' });
    }
    try {
      await issueAccountInvitation(user);
    } catch (error) {
      await Boat.updateOne(
        { _id: boat._id, driver: user._id },
        { $set: { driver: null } }
      );
      await User.deleteOne({ _id: user._id });
      throw error;
    }
    return res.status(201).json({
      success: true,
      message: 'Boat Driver invited. The driver must set a password before signing in.',
      user: { id: user._id, name: user.name, email: user.email, role: user.role, ownerId: user.ownerId, boatId: user.boatId, accountStatus: user.accountStatus },
    });
  } catch (error) {
    console.error('Admin register Boat Driver error:', error.message);
    if (user?._id) await User.deleteOne({ _id: user._id });
    if (boat && user?._id) {
      await Boat.updateOne({ _id: boat._id, driver: user._id }, { $set: { driver: null } });
    }
    if (error.code === 11000) {
      return res.status(409).json({ success: false, message: 'A user with this email, phone, NIC, or name already exists' });
    }
    return res.status(502).json({ success: false, message: 'Boat Driver account could not be created and activated by email' });
  }
};

const resendAccountInvitation = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user || !['owner', 'driver'].includes(user.role)) {
      return res.status(404).json({ success: false, message: 'Invited account not found' });
    }
    if (user.accountStatus !== 'invited') {
      return res.status(409).json({ success: false, message: 'This account does not have a pending invitation' });
    }
    await issueAccountInvitation(user);
    return res.json({ success: true, message: 'A new activation invitation was sent' });
  } catch (error) {
    console.error('Resend account invitation error:', error.message);
    return res.status(502).json({ success: false, message: 'Could not send a new activation invitation' });
  }
};

// Ban user
const banUser = async (req, res) => {
  try {
    const { reason } = req.body;

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { 
        status: 'banned',
        banReason: reason || 'No reason provided',
        bannedAt: new Date()
      },
      { new: true }
    ).select('-password');

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.status(200).json({
      success: true,
      message: 'User banned successfully',
      user
    });
  } catch (error) {
    console.error('Ban error:', error);
    res.status(500).json({ success: false, message: 'Failed to ban user' });
  }
};

// Unban user
const unbanUser = async (req, res) => {
  try {
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { 
        status: 'active',
        banReason: null,
        bannedAt: null
      },
      { new: true }
    ).select('-password');

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.status(200).json({
      success: true,
      message: 'User unbanned successfully',
      user
    });
  } catch (error) {
    console.error('Unban error:', error);
    res.status(500).json({ success: false, message: 'Failed to unban user' });
  }
};

// Delete user
const deleteUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (user.role === 'owner') {
      const assignedDriverIds = await Boat.distinct('driver', {
        owner: user._id,
        driver: { $ne: null },
      });
      await User.updateMany(
        {
          role: 'driver',
          $or: [{ ownerId: user._id }, { _id: { $in: assignedDriverIds } }],
        },
        { $set: { accountStatus: 'deactivated', status: 'deactivated', boatId: null } }
      );
      await Boat.deleteMany({ owner: user._id });
    } else if (user.role === 'driver') {
      await Boat.updateMany({ driver: user._id }, { $set: { driver: null } });
    }
    await user.deleteOne();

    res.status(200).json({
      success: true,
      message: 'User deleted successfully'
    });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ success: false, message: 'Failed to delete user' });
  }
};

// Send message to user
const sendMessageToUser = async (req, res) => {
  try {
    const { message, subject } = req.body;
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    // In-app inbox copy (Messages page) for boat owners and drivers
    if (['owner', 'driver'].includes(user.role) && message) {
      await postAdminMessage(user._id, subject ? `${subject}\n\n${message}` : message);
    }

    // Setup email transporter
    const transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST,
      port: process.env.EMAIL_PORT,
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      }
    });

    await transporter.sendMail({
      from: `"${process.env.EMAIL_FROM_NAME}" <${process.env.EMAIL_FROM}>`,
      to: user.email,
      subject: subject || 'Message from Deewaraya Admin',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto;">
          <div style="background: linear-gradient(135deg, #0ea5e9, #2563eb); padding: 20px; border-radius: 10px 10px 0 0;">
            <h1 style="color: white; margin: 0;">🚤 Deewaraya</h1>
          </div>
          <div style="padding: 30px; background: #f9fafb; border-radius: 0 0 10px 10px;">
            <h2>Hello ${user.name},</h2>
            <p style="font-size: 16px; line-height: 1.6; color: #374151;">${message}</p>
            <hr style="margin: 20px 0; border: 0; border-top: 1px solid #e5e7eb;">
            <p style="color: #6b7280; font-size: 14px;">Best regards,<br>Deewaraya Admin Team</p>
          </div>
        </div>
      `
    });

    res.status(200).json({
      success: true,
      message: 'Email sent successfully'
    });
  } catch (error) {
    console.error('Send message error:', error);
    res.status(500).json({ success: false, message: 'Failed to send message' });
  }
};

// Get user statistics
const getUserStats = async (req, res) => {
  try {
    const totalUsers = await User.countDocuments();
    const activeUsers = await User.countDocuments({ status: 'active' });
    const bannedUsers = await User.countDocuments({ status: 'banned' });
    const pendingUsers = await User.countDocuments({
      $or: [
        { role: 'owner_applicant', verificationStatus: { $ne: 'rejected' } },
        { role: 'owner', verified: { $ne: true }, verificationStatus: { $ne: 'verified' } },
      ],
    });
    const boatOwners = await User.countDocuments({ role: 'owner' });
    const buyers = await User.countDocuments({ role: 'buyer' });

    res.status(200).json({
      success: true,
      stats: {
        total: totalUsers,
        active: activeUsers,
        banned: bannedUsers,
        pending: pendingUsers,
        boatOwners,
        buyers
      }
    });
  } catch (error) {
    console.error('Stats error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
};

module.exports = {
  getAllUsers,
  getUserById,
  verifyUser,
  rejectOwnerApplication,
  registerBoatOwner,
  registerBoatDriver,
  resendAccountInvitation,
  banUser,
  unbanUser,
  deleteUser,
  sendMessageToUser,
  getUserStats
};