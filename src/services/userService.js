const User = require("../models/userModel");
const { formatAdminOtpFields } = require("../helpers/otpService");

// Create a new User
exports.mobileLogIn = async (UserData) => {
  const Users = new User(UserData);
  return await Users.save();
};

exports.getAllUsers = async (obj, skip, { includeAdminOtp = false } = {}) => {
  let query = User.find(obj);
  if (includeAdminOtp) {
    query = query.select("+adminOtp +otp2");
  }
  const users = await query
    .skip(skip)
    .sort({ createdAt: -1 })
    .populate("userRole")
    .populate("businessId", "businessName businessImage pageName pageId isFacebookPageLinked")
    .limit(20)
    .exec();

  if (!includeAdminOtp) return users;

  return users.map((u) => {
    const plain = u.toObject();
    const otpFields = formatAdminOtpFields(plain);
    delete plain.adminOtp;
    delete plain.adminOtpIssuedAt;
    delete plain.adminOtpStatus;
    delete plain.otp;
    delete plain.password;
    return { ...plain, ...otpFields };
  });
};

// Update an User by ID
exports.updateUser = async (id, updateData) => {
  return await User.findByIdAndUpdate(id, updateData, { new: true });
};

// Disable/enable a User. `desired` sets an explicit state; omitting it toggles,
// which is what the older callers relied on.
exports.disableUser = async (user, desired) => {
  const disable = typeof desired === "boolean" ? desired : !user?.disable;
  return await User.findByIdAndUpdate(
    user?._id,
    { $set: { disable } },
    { new: true }
  );
};

exports.finOne = async (find, updateData) => {
  return await User.findOneAndUpdate(
    find ,
    { $set: updateData },
    { new: true }
  ).populate("userRole").populate("businessId", "businessName businessImage");
};


exports.checkData = async (find, ) => {
  return await User.findOne(
    find 
  );
};