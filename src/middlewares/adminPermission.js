const staffModel = require("../models/staffModel");
const responseBuilder = require("../utils/responseBuilder");
const { apiResponseStatusCode } = require("../Message/defaultMessage");

const normalize = (value) => String(value).toUpperCase().replace(/\s+/g, "_");

// The one rule: no staff record means every permission; a staff record must be active and hold the
// code, ALL or *.
const staffHolds = (staff, code) => {
  if (!staff) return true;
  const granted = (staff.permissions || []).map(normalize);
  return staff.isActive !== false && (granted.includes("ALL") || granted.includes("*") || granted.includes(code));
};

/**
 * For admin routes that only some staff may use (the admin panel hides these pages by the same codes,
 * e.g. STAFF, COMPANY). Use after authUser + isAdmin.
 *
 * An admin account with no staff record has every permission; a staff record limits the account to the
 * codes on it, exactly as adminLogIn reports them to the panel.
 */
exports.requirePermission = (code) => async (req, res, next) => {
  try {
    const caller = req.authUser || req.user;
    const staff = await staffModel.findOne({ userId: caller._id });
    if (staffHolds(staff, code)) return next();
    return res
      .status(403)
      .json(responseBuilder(apiResponseStatusCode[401], "You do not have permission for this"));
  } catch (error) {
    return next(error);
  }
};

/**
 * The same check as requirePermission, for a controller that serves every admin but hides part of
 * its answer (e.g. revenue on the dashboard) from staff without the code.
 */
exports.hasPermission = async (user, code) => {
  if (!user?._id) return false;
  const staff = await staffModel.findOne({ userId: user._id }).select("permissions isActive").lean();
  return staffHolds(staff, code);
};

/**
 * For routes customers also use (e.g. add-money with or without a userId): customers pass through to
 * the controller, which decides; an admin caller must hold the staff permission code.
 */
exports.staffPermission = (code) => {
  const check = exports.requirePermission(code);
  return (req, res, next) => ((req.authUser || req.user)?.userType === "ADMIN" ? check(req, res, next) : next());
};
