const Staff = require("../models/staffModel");
const User = require("../models/userModel");
const Business = require("../models/businessModel");
const mongoose = require('mongoose');
const { hashPassword } = require('../helpers/passwordHash');
const escapeRegex = require("../helpers/escapeRegex");
const { rebalanceAllAssignments } = require("../services/autoAssignService");

// Re-balancing reads the committed staff list, so it runs after the commit. It rewrites every call
// request and business, so the response does not wait for it.
const rebalanceInBackground = (reason) => {
  rebalanceAllAssignments().catch((err) => console.error(`Error re-balancing assignments after ${reason}:`, err));
};

// A failure after the commit must not try to abort a transaction that is already over. A failed abort
// is only logged: the server drops the open transaction on its own, and the caller still has to answer.
const abortIfOpen = async (session) => {
  try {
    if (session.inTransaction()) await session.abortTransaction();
  } catch (err) {
    console.error('Error aborting staff transaction:', err);
  }
  session.endSession();
};

// The account already using a (lowercased) e-mail address, preferring an admin account. Older accounts
// kept the letter case they were typed in, so the address is matched in any case.
const findAccountByEmail = async (email, session) => {
  const anyCase = { $regex: `^${escapeRegex(email, 254)}$`, $options: 'i' };
  return (await User.findOne({ email, userType: 'ADMIN' }).session(session))
    || (await User.findOne({ email: anyCase, userType: 'ADMIN' }).session(session))
    || (await User.findOne({ email: anyCase }).session(session));
};

// Add new staff member (Admin only)
const addStaff = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  const refuse = async (status, message) => {
    await abortIfOpen(session);
    return res.status(status).json({ status: false, message });
  };
  
  try {
    const { userId, role = 'STAFF', permissions = [] } = req.body;
    // Only these fields describe the new staff login; nothing else from the body reaches the user.
    const userData = {
      name: typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 80) : undefined,
      email: typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 120) : undefined,
      mobile: req.body.mobile,
    };
    

    
    // Use the admin account this person already has, or their staff record if they were switched off
    // (that turns the account into a USER). Any other account with this e-mail, such as an app
    // customer's or the one a deleted staff member left behind (deleteStaff turns it into a USER), is
    // never made an admin: the staff member gets an admin login of their own, which admin sign-in
    // prefers over a customer account with the same address.
    let user = null;
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      user = await User.findById(userId).session(session);
    }
    if (!user && userData.email) {
      const byEmail = await findAccountByEmail(userData.email, session);
      if (byEmail && (byEmail.userType === 'ADMIN' || await Staff.exists({ userId: byEmail._id }).session(session))) {
        user = byEmail;
      }
    }

    if (!user) {
      // Create new user if not exists
      // A new staff login needs its own password of at least 8 characters (no shared default).
      if (typeof req.body.password !== 'string' || req.body.password.length < 8) {
        return refuse(400, 'Set a password of at least 8 characters for this staff member');
      }
      const encryptedPassword = hashPassword(req.body.password);
      
      user = new User({
        _id: (userId && mongoose.Types.ObjectId.isValid(userId)) ? userId : new mongoose.Types.ObjectId(),
        ...userData,
        password: encryptedPassword,
        role: 1, // Staff role
        userType: 'ADMIN',
      });
      
      await user.save({ session });
    } else {
      const existingStaff = await Staff.findOne({ userId: user._id }).session(session);
      if (existingStaff) {
        return refuse(409, existingStaff.isActive === false
          ? 'This staff member is switched off. Switch them back on from the staff list'
          : 'Staff already exists for this user');
      }
      // A customer account signs in with a mobile OTP; making it an admin would give that login the admin
      // panel. Only a userId can name one here: an e-mail match on a customer gets a new login above.
      if (user.userType !== 'ADMIN') {
        return refuse(409, 'This is an app account. Add the staff member by e-mail to give them their own admin login');
      }
      // An admin account without a staff record is a super admin. A staff record would limit it, so only
      // another super admin may do that, and never to their own account.
      const callerId = (req.authUser || req.user)?._id;
      if (String(user._id) === String(callerId)) {
        return refuse(409, 'This is your own account');
      }
      if (await Staff.exists({ userId: callerId })) {
        return refuse(403, 'Only a super admin can add an existing admin account as staff');
      }
      if (user.role !== 1) {
        user.role = 1;
        await user.save({ session });
      }
    }

    // Create staff record with admin's businesses
    const staff = new Staff({
      userId: user._id,
      role: role.toUpperCase(),
      permissions: Array.isArray(permissions) ? permissions : [],
      isActive: true,
    });

    await staff.save({ session });

    await session.commitTransaction();
    session.endSession();

    // Globally re-balance all assignments to include the new staff member
    rebalanceInBackground('adding staff');

    res.status(201).json({
      status: true,
      message: 'Staff added successfully',
      data: await staff.populate('userId', 'name email')
    });
  } catch (error) {
    await abortIfOpen(session);
    console.error('Error adding staff:', error);
    res.status(500).json({ 
      status: false, 
      message: 'Failed to add staff',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Update staff member
const updateStaff = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const { staffId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(staffId)) {
      await session.abortTransaction();
      session.endSession();
      return res.status(400).json({ status: false, message: 'Invalid staff ID' });
    }

    const { password } = req.body;
    // Only the staff record's own settings may change here.
    const updates = {};
    for (const k of ['role', 'isActive', 'permissions', 'businesses']) if (req.body[k] !== undefined) updates[k] = req.body[k];
    
    // Find staff
    const staff = await Staff.findById(staffId).session(session);
    if (!staff) {
      await session.abortTransaction();
      session.endSession();
      return res.status(404).json({ 
        status: false, 
        message: 'Staff not found' 
      });
    }

    // Update user details if needed
    const userUpdates = {};
    let shouldUpdateUser = false;

    // Handle password update
    if (password) {
      if (typeof password !== 'string' || password.length < 8) {
        await session.abortTransaction();
        session.endSession();
        return res.status(400).json({ status: false, message: 'Password must be at least 8 characters' });
      }
      userUpdates.password = hashPassword(password);
      shouldUpdateUser = true;
    }

    // Handle isActive status
    if (updates.isActive !== undefined) {
      // A deactivated staff member is no longer an admin anywhere.
      userUpdates.role = updates.isActive ? 1 : 0;
      userUpdates.userType = updates.isActive ? 'ADMIN' : 'USER';
      shouldUpdateUser = true;
    }

    // Update user if needed
    if (shouldUpdateUser) {
      await User.findByIdAndUpdate(
        staff.userId,
        { $set: userUpdates },
        { session }
      );
    }

    // Update staff record
    const updatedStaff = await Staff.findByIdAndUpdate(
      staffId,
      { $set: updates },
      { new: true, session }
    ).populate('userId', 'name email mobile');
    
    await session.commitTransaction();
    session.endSession();

    // Switched off: share their calls and businesses among the remaining active staff.
    // Switched back on: include them again.
    if (updates.isActive === false) {
      rebalanceInBackground('deactivating staff');
    } else if (updates.isActive === true && staff.isActive === false) {
      rebalanceInBackground('reactivating staff');
    }

    res.json({
      status: true,
      message: 'Staff updated successfully',
      data: updatedStaff
    });
  } catch (error) {
    await abortIfOpen(session);
    console.error('Error updating staff:', error);
    res.status(500).json({ 
      status: false, 
      message: 'Failed to update staff',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get staff by ID
const getStaff = async (req, res) => {
  try {
    const { staffId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(staffId)) {
      return res.status(400).json({ status: false, message: 'Invalid staff ID' });
    }
    
    const staff = await Staff.findOne({
      _id: staffId,
      isActive: true
    })
    .populate('userId', 'name email mobile')
    .populate('businesses', 'name description')
    .populate('updatedBy', 'name');

    if (!staff) {
      return res.status(404).json({ status: false, message: 'Staff not found or access denied' });
    }

    res.json({
      status: true,
      data: staff
    });
  } catch (error) {
    console.error('Error fetching staff:', error);
    res.status(500).json({ 
      status: false, 
      message: 'Failed to retrieve staff',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};



const getAllStaff = async (req, res) => {
  try {
    const { 
      page = 1, 
      limit = 50,
      isActive,
      search
    } = req.query;

    const query = {};
    
    if (search) {
      const users = await User.find({
        $or: [
          { name: { $regex: require("../helpers/escapeRegex")(search), $options: 'i' } },
          { email: { $regex: require("../helpers/escapeRegex")(search), $options: 'i' } }
        ]
      }).select('_id');
      const userIds = users.map(u => u._id);
      query.userId = { $in: userIds };
    }
    
    if (isActive !== undefined) {
      query.isActive = isActive === 'true';
    }

    let staff = await Staff.find(query)
      .limit(parseInt(limit))
      .skip((parseInt(page) - 1) * parseInt(limit))
      .sort({ createdAt: -1 })
      .populate('userId', 'name email mobile')
      .populate('businesses', 'name');

    const count = await Staff.countDocuments(query);

    staff = staff.map((s) => (s.toObject ? s.toObject() : { ...s }));

    res.json({
      status: true,
      data: staff,
      total: count,
      page: parseInt(page),
      limit: parseInt(limit)
    });

  } catch (error) {
    console.error('Error getting staff:', error);
    res.status(500).json({ 
      status: false, 
      message: 'Failed to retrieve staff',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Delete staff (soft delete)
const deleteStaff = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  
  try { 
    const { staffId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(staffId)) {
      await session.abortTransaction();
      session.endSession();
      return res.status(400).json({ status: false, message: 'Invalid staff ID' });
    }

    // Hard delete staff
    const staff = await Staff.findByIdAndDelete(staffId, { session });
    
    if (!staff) {
      await session.abortTransaction();
      session.endSession();
      return res.status(404).json({ 
        status: false, 
        message: 'Staff not found' 
      });
    }

    // Update user role
    await User.findByIdAndUpdate(
      staff.userId,
      { $set: { role: 0, userType: 'USER' } },
      { session }
    );

    await session.commitTransaction();
    session.endSession();

    // Re-balance all assignments
    rebalanceInBackground('deleting staff');

    res.json({
      status: true,
      message: 'Staff deleted permanently'
    });
  } catch (error) {
    await abortIfOpen(session);
    console.error('Error deactivating staff:', error);
    res.status(500).json({ 
      status: false, 
      message: 'Failed to deactivate staff',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get businesses assigned to staff
const getStaffBusinesses = async (req, res) => {
  try {
    const { staffId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(staffId)) {
      return res.status(400).json({ status: false, message: 'Invalid staff ID' });
    }
    
    // Get staff with businesses
    const staff = await Staff.findById(staffId)
      .select('businesses')
      .populate('businesses', 'name description');

    if (!staff) {
      return res.status(404).json({ 
        status: false, 
        message: 'Staff not found' 
      });
    }

    res.json({
      status: true,
      data: staff.businesses
    });
  } catch (error) {
    console.error('Error fetching staff businesses:', error);
    res.status(500).json({ status: false, message: 'Server error', error: error.message });
  }
};

module.exports = {
  addStaff,
  updateStaff,
  getStaff,
  getAllStaff,
  deleteStaff,
  getStaffBusinesses
};
