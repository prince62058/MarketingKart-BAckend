const userService = require("../services/userService");
const businessModel = require("../models/businessModel");
const CryptoJS = require("crypto-js");
const jwt = require("jsonwebtoken");
const axios = require("axios");
const mongoose = require("mongoose");
const { deleteFileFromObjectStorage } = require("../middlewares/multer");
const { sendOtp, sendOtpInMail } = require("../helpers/sendOtpHelper");
const otpService = require("../helpers/otpService");
const welcomeWhatsapp = require("../services/whatsappWelcomeService");
const {
  statusCodes,
  apiResponseStatusCode,
  defaultResponseMessage,
} = require("../Message/defaultMessage");
const responseBuilder = require("../utils/responseBuilder");
const { validateMobileNumber, normalizeMobileNumber } = require("../utils/mobileValidetionHandler");
const { findOrCreateUserByMobile } = require("../helpers/mobileAccountHelper");
const { validateEmail } = require("../utils/emailValidetionHandler");
const staffModel = require("../models/staffModel");
const userModel = require("../models/userModel");
const jwtSecret = require("../helpers/jwtSecret");
const { hashPassword, verifyPassword } = require("../helpers/passwordHash");
const escapeRegex = require("../helpers/escapeRegex");
const { checkPermissions } = require("../helpers/checkPermission");
const permissionModel = require("../models/permissionModel");
const internalCampiagnModel = require("../models/internalCampiagnModel");

/** Live Meta spend (with 18% GST) for one campaign; falls back to DB spendAmount.
 * spendAmount in DB already includes GST + AddAmountInsights (from liveSpendSync).
 */
// The wallet screen polls every few seconds; ask Meta at most once a minute per ad so the ad
// account is not throttled (a throttled account also blocks creating new ads).
const liveSpendCache = new Map();
const LIVE_SPEND_TTL_MS = 60 * 1000;

const fetchLiveCampaignSpend = async (campaign) => {
  const addAmount = Number(campaign?.AddAmountInsights?.totalSpendBudget) || 0;
  const dbSpend = Number(campaign?.spendAmount) || 0;

  if (campaign?.mainAdId && process.env.systemUserAccessToken) {
    const cacheKey = String(campaign.mainAdId);
    const hit = liveSpendCache.get(cacheKey);
    if (hit && Date.now() - hit.at < LIVE_SPEND_TTL_MS) {
      return hit.spend === null ? dbSpend : Math.ceil(hit.spend * 1.18) + addAmount;
    }
    if (liveSpendCache.size > 5000) liveSpendCache.clear();
    liveSpendCache.set(cacheKey, { at: Date.now(), spend: null });
    try {
      const { data: response } = await axios.get(
        `https://graph.facebook.com/v22.0/${campaign.mainAdId}/insights`,
        {
          params: {
            date_preset: "maximum",
            access_token: process.env.systemUserAccessToken,
            fields: "spend",
          },
          timeout: 8000,
        },
      );
      const spendRaw = response?.data?.[0]?.spend;
      // Empty insights must NOT overwrite real spend with ₹0
      if (spendRaw !== undefined && spendRaw !== null && spendRaw !== "") {
        const spend = parseFloat(spendRaw);
        if (Number.isFinite(spend) && spend >= 0) {
          liveSpendCache.set(cacheKey, { at: Date.now(), spend });
          // Fresh Meta: GST + manual add (same as liveSpendSync)
          return Math.ceil(spend * 1.18) + addAmount;
        }
      }
    } catch (error) {
      console.warn(
        `[getByIdUser] Meta spend sync failed for ${campaign.mainAdId}:`,
        error.message,
      );
    }
  }

  // Fallback: DB value already includes GST + AddAmount
  return dbSpend;
};
// Mobile login
const isUserInBusiness = async (userId) => {
  try {
    const business = await businessModel.findOne({ userId: userId });
    return business ? true : false;
  } catch (error) {
    return false;
  }
};

// Fields that must never reach a client: the OTP state, and the stored (reversibly encrypted) password.
const PRIVATE_USER_FIELDS = [
  "otp",
  "otp2",
  "adminOtp",
  "adminOtpIssuedAt",
  "adminOtpStatus",
  "otpExpiresAt",
  "otpAttempts",
  "otpWindowStart",
  "otpWindowCount",
  "password",
];

const publicUser = (user) => {
  const data = user?.toObject ? user.toObject() : { ...user };
  for (const field of PRIVATE_USER_FIELDS) delete data[field];
  return data;
};

// The OTP is bound to the e-mail it was sent to; letter case and spacing must not decide whether it matches.
const emailIdentity = (email) => String(email).trim().toLowerCase();

// Same rule as utils/emailValidetionHandler, for places that answer with their own message.
const EMAIL_PATTERN = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const MAX_EMAIL_LENGTH = 254;
const isValidEmail = (email) =>
  typeof email === "string" &&
  email.trim().length <= MAX_EMAIL_LENGTH &&
  EMAIL_PATTERN.test(email.trim());

// The whole address in any letter case: older accounts kept the case it was typed in.
const emailInAnyCase = (email) => ({
  $regex: `^${escapeRegex(emailIdentity(email), MAX_EMAIL_LENGTH)}$`,
  $options: "i",
});

/**
 * The admin account for an e-mail address, or null. Staff addresses are stored lowercased, older admin
 * accounts as typed, and the same address can also be on a customer account, so only admin accounts
 * count and the exact lowercased address is tried first.
 */
const findAdminByEmail = async (email) => {
  if (!isValidEmail(email)) return null;
  const normalized = emailIdentity(email);
  return (
    (await userModel.findOne({ email: normalized, userType: "ADMIN" })) ||
    (await userModel.findOne({ email: emailInAnyCase(normalized), userType: "ADMIN" }))
  );
};

// Reads a staff record the way middlewares/adminPermission.js does.
const staffHolds = (staff, code) => {
  const granted = (staff?.permissions || []).map((value) => String(value).toUpperCase().replace(/\s+/g, "_"));
  return staff?.isActive !== false && (granted.includes("ALL") || granted.includes("*") || granted.includes(code));
};

// Checked when no admin account matches, so a miss takes about as long as a wrong password.
const UNUSED_PASSWORD_HASH = `scrypt$${"0".repeat(32)}$${"0".repeat(128)}`;

const badRequest = (res, message) =>
  res
    .status(statusCodes["Bad Request"])
    .json(responseBuilder(apiResponseStatusCode[400], message));

const tooManyOtpRequests = (res) =>
  res.status(429).json({
    success: false,
    message: "OTP limit exceeded for this mobile number. Try again later.",
  });

/**
 * Shared "send me an OTP" flow for every mobile login endpoint. The OTP is texted to the number and
 * is never part of the response. Resolves to the account, or null once a response has been sent.
 */
const sendMobileOtp = async (req, res) => {
  const { mobile } = req.body;

  if (!mobile) {
    badRequest(res, "mobile is required");
    return null;
  }
  if (!validateMobileNumber(mobile, res)) return null;

  const mobileNum = normalizeMobileNumber(mobile);

  // One atomic upsert: an existing number always resolves to its existing
  // account, a genuinely new number gets exactly one.
  const user = await findOrCreateUserByMobile(mobileNum, {});

  if (user?.disable) {
    badRequest(res, "Ban Your Acount");
    return null;
  }

  const issued = await otpService.issueOtp(user, mobileNum, { allowFixedDev: true });
  if (!issued.ok) {
    tooManyOtpRequests(res);
    return null;
  }

  // Listed test numbers, and the explicit dev bridge, skip SMS. Every other login gets its own OTP by SMS.
  if (!issued.isTestAccount && sendOtp(mobileNum, issued.otp) === false) {
    tooManyOtpRequests(res);
    return null;
  }
  return user;
};

/**
 * Shared "here is the OTP" check. Resolves to the account once the OTP is accepted (and spent), or
 * null once a response has been sent.
 */
const checkMobileOtp = async (req, res) => {
  const { mobile, otp: entered } = req.body;
  if (!mobile) {
    badRequest(res, "mobile is required");
    return null;
  }
  if (!validateMobileNumber(mobile, res)) return null;
  if (!entered) {
    badRequest(res, "otp is required");
    return null;
  }

  const mobileNum = normalizeMobileNumber(mobile);
  const user = await userModel.findOne({ mobile: mobileNum });
  if (!user) {
    badRequest(res, "Register You Mobile Number");
    return null;
  }
  if (user.disable) {
    badRequest(res, "Ban Your Acount");
    return null;
  }

  const result = await otpService.verifyOtp(user, mobileNum, entered);
  if (!result.ok) {
    badRequest(res, otpService.verifyFailureMessage(result.reason));
    return null;
  }
  return user;
};

const signLoginToken = (user, expiresIn) =>
  jwt.sign(
    { User: user._id, userId: user._id },
    jwtSecret(),
    { expiresIn },
  );

exports.mobileLogIn = async (req, res) => {
  const user = await sendMobileOtp(req, res);
  if (!user) return;

  return res
    .status(statusCodes.Created)
    .json(
      responseBuilder(
        apiResponseStatusCode[201],
        defaultResponseMessage.CREATED,
      ),
    );
};

// Verify OTP
exports.verifyOtp = async (req, res) => {
  const { fcm } = req.body;
  const verified = await checkMobileOtp(req, res);
  if (!verified) return;

  const user = await userModel.findByIdAndUpdate(
    verified._id,
    { $set: { phoneVerified: true, ...(fcm ? { fcm } : {}) } },
    { new: true },
  ).populate("userRole").populate("businessId", "businessName businessImage");

  const token = signLoginToken(user, "365d");
  let Check = await isUserInBusiness(user._id);

  const userData = publicUser(user);
  userData.token = token;
  userData.isUserBusinessExist = Check;
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "register successfully",
        userData,
      ),
    );
};

exports.updateProfile = async (req, res) => {
  const { name, email, mobile } = req.body;
  // userMid put the account named in the URL in req.user; the caller is req.authUser.
  const caller = req.authUser || req.user;
  const target = req.user;
  // A refused request also removes the picture it just uploaded, and leaves the current one in place.
  const refuse = (status, message) => {
    if (req.file?.location) deleteFileFromObjectStorage(req.file.location);
    return res
      .status(status)
      .json(responseBuilder(apiResponseStatusCode[status === 403 ? 401 : 400], message));
  };

  let callerIsAdmin = caller?.userType === "ADMIN";
  if (callerIsAdmin) {
    // An admin account without a staff record is a super admin. A staff member needs the USERS
    // permission to edit someone else, and only a super admin edits another admin account.
    const staff = await staffModel.findOne({ userId: caller._id }).select("isActive permissions").lean();
    if (staff) {
      const editsAnotherAccount = String(target._id) !== String(caller._id);
      if (editsAnotherAccount && !staffHolds(staff, "USERS")) {
        return refuse(403, "You do not have permission for this");
      }
      if (editsAnotherAccount && target.userType === "ADMIN") {
        return refuse(403, "Only a super admin can edit an admin account");
      }
      // A switched-off staff member keeps only what an account owner may change.
      if (staff.isActive === false) callerIsAdmin = false;
    }
  }

  const updateData = {};
  if (name !== undefined) updateData.name = name;
  // Email and mobile are how an account is looked up at login, and a changed mobile would skip the
  // OTP check. Only an admin may change them; owners change their name and picture.
  if (callerIsAdmin) {
    if (email !== undefined) {
      const newEmail = email === null ? "" : typeof email === "string" ? emailIdentity(email) : null;
      const currentEmail = target.email ? emailIdentity(target.email) : "";
      if (newEmail === "") {
        // A blank e-mail clears it, as before (an account without one stays as it is), except on an
        // admin account, which signs in with it.
        if (currentEmail) {
          if (target.userType === "ADMIN") return refuse(400, "An admin account needs an email address to sign in");
          updateData.email = null;
        }
      } else if (newEmail !== currentEmail) {
        if (!isValidEmail(newEmail)) return refuse(400, "Please enter a valid email address");
        const emailTaken = await userModel.exists({ _id: { $ne: target._id }, email: emailInAnyCase(newEmail) });
        if (emailTaken) return refuse(409, "Another account already uses this email");
        updateData.email = newEmail;
      }
    }
    if (mobile === null || mobile === "") {
      updateData.mobile = null;
    } else if (mobile !== undefined) {
      const newMobile = normalizeMobileNumber(mobile);
      if (!newMobile) return refuse(400, "Please enter a valid 10-digit mobile number");
      if (newMobile !== target.mobile) {
        const mobileTaken = await userModel.exists({ _id: { $ne: target._id }, mobile: newMobile });
        if (mobileTaken) return refuse(409, "Another account already uses this mobile number");
        updateData.mobile = newMobile;
      }
    }
  }

  let image = req.file ? req.file.location : (req.body.image !== undefined ? req.body.image : req.user?.image);
  if (req.file && req.user?.image != null) {
    deleteFileFromObjectStorage(req.user.image);
  }
  if (image !== undefined) updateData.image = image;

  let userFind = await userService.updateUser(target._id, updateData);
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage.UPDATED,
        userFind,
      ),
    );
};

exports.disableUser = async (req, res) => {
  const user = req.user;
  // Only a super admin (an admin without a staff record) may switch another admin account off,
  // so a staff member cannot lock the owner out.
  if (user?.userType === "ADMIN" && String(user._id) !== String(req.authUser?._id)) {
    const callerIsStaff = await staffModel.exists({ userId: req.authUser?._id });
    if (callerIsStaff) return res.status(403).json(responseBuilder(apiResponseStatusCode[401], "Only a super admin can disable an admin account"));
  }
  // The admin panel sends the state it wants ("make this user Inactive"), not a
  // flip. Toggling regardless meant clicking Deactivate on an already-disabled
  // user quietly re-enabled them. An absent flag still toggles, for old callers.
  const requested = req.body?.isDisable ?? req.body?.disable;
  const desired =
    typeof requested === "boolean"
      ? requested
      : requested === "true"
        ? true
        : requested === "false"
          ? false
          : undefined;
  const updateDisable = await userService.disableUser(user, desired);
  let message = updateDisable.disable
    ? defaultResponseMessage?.DISABLED
    : defaultResponseMessage?.ENABLED;

  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], message));
};

exports.getByIdUser = async (req, res) => {
  try {
    // Validate user exists
    if (!req?.user?._id) {
      return res
        .status(statusCodes.BAD_REQUEST)
        .json(
          responseBuilder(
            apiResponseStatusCode[400],
            "User information missing",
          ),
        );
    }

    // Get user with proper population
    const user = await userModel
      .findById(req.user._id)
      .populate({
        path: "userId",
        select: "wallet", // Only populate necessary fields
      })
      .lean(); // Convert to plain JS object for modification

    if (!user) {
      return res
        .status(statusCodes.NOT_FOUND)
        .json(responseBuilder(apiResponseStatusCode[404], "User not found"));
    }

    // Check business status
    const isBusinessUser = await isUserInBusiness(req.user._id);
    user.isUserBusinessExist = isBusinessUser;

    // Determine correct user ID for business lookup
    const userId =
      req.user.userType === "SUBUSER" ? req.user.userId : req.user._id;

    // Prefer selected business from app; else first business for user
    const requestedBusinessId = req.query?.businessId;
    let business = null;
    if (
      requestedBusinessId &&
      requestedBusinessId !== "undefined" &&
      mongoose.Types.ObjectId.isValid(requestedBusinessId)
    ) {
      business = await businessModel
        .findOne({ _id: requestedBusinessId, userId })
        .select("_id")
        .lean();
    }
    if (!business) {
      business = await businessModel.findOne({ userId }).select("_id").lean();
    }

    // Live-sync Ad Spent for the selected business (Meta + GST)
    let totalSpend = 0;
    let walletBalance =
      req.user.userType === "SUBUSER"
        ? Number(user?.userId?.wallet) || 0
        : Number(user?.wallet) || 0;

    if (business?._id) {
      const campaigns = await internalCampiagnModel
        .find({ businessId: business._id })
        .select("mainAdId spendAmount AddAmountInsights totalBudget dailyBudget status")
        .lean();

      const spends = await Promise.all(
        campaigns.map((campaign) => fetchLiveCampaignSpend(campaign)),
      );
      totalSpend = spends.reduce((sum, spend) => sum + (Number(spend) || 0), 0);

      // Persist live totals so wallet / ads stay in sync
      await Promise.all(
        campaigns.map(async (campaign, index) => {
          const finalSpend = spends[index];
          if (finalSpend === campaign.spendAmount) return;
          try {
            await internalCampiagnModel.findByIdAndUpdate(campaign._id, {
              $set: {
                spendAmount: finalSpend,
                totalSpendBudget: finalSpend,
                updatedAt: new Date(),
              },
            });
          } catch (persistErr) {
            console.warn(
              `[getByIdUser] Failed to persist spend for ${campaign._id}:`,
              persistErr.message,
            );
          }
        }),
      );
    }

    // Prepare response data
    const responseData = {
      ...publicUser(user),
      totalSpend,
      wallet: req.user.userType === "SUBUSER" ? user?.wallet : walletBalance,
      businessId: business?._id || null,
      syncedAt: new Date().toISOString(),
    };
    return res.status(statusCodes.OK).json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED || "User data fetched successfully",
        responseData, // Use the modified user object
      ),
    );
  } catch (error) {
    console.error("Error in getByIdUser:", error);
    return res
      .status(statusCodes.INTERNAL_SERVER_ERROR)
      .json(
        responseBuilder(
          apiResponseStatusCode[500],
          error.message || "Internal server error",
        ),
      );
  }
};
// Controller code
exports.getAllUser = async (req, res) => {
  try {
    let { page = 1, search, userType, disable } = req.query;
    const skip = (page - 1) * 20;

    let obj = {};

    // Filter by userType (exclude ADMIN accounts from customer list by default)
    if (userType) {
      obj.userType = userType;
    } else {
      obj.userType = { $ne: "ADMIN" };
    }

    // Filter by disable
    if (disable) {
      obj.disable = disable;
    }

    // Smart search: number => search by mobile, else => name/email
    if (search) {
      const trimmedSearch = search.trim();
      const isNumber = /^[0-9]+$/.test(trimmedSearch);

      if (isNumber) {
        // Convert to Number for exact match
        obj.mobile = Number(trimmedSearch);
      } else {
        const regex = new RegExp(require("../helpers/escapeRegex")(trimmedSearch), "i");
        obj.$or = [{ name: { $regex: regex } }, { email: { $regex: regex } }];
      }
    }

    // Get users and pagination info
    const findUser = await userService.getAllUsers(obj, skip, { includeAdminOtp: true });
    const totalCount = await userModel.countDocuments(obj);
    const pageCount = Math.ceil(totalCount / 20);

    return res
      .status(statusCodes.OK)
      .json(
        responseBuilder(
          apiResponseStatusCode[200],
          defaultResponseMessage?.FETCHED,
          findUser,
          pageCount,
        ),
      );
  } catch (error) {
    return res
      .status(500)
      .json(
        responseBuilder(
          apiResponseStatusCode[500],
          "Something went wrong",
          error.message,
        ),
      );
  }
};

exports.permissionListApi = async (req, res) => {
  const token = req.headers["authorization"];
  let requestedPermissions = [
    { "Roles&Permission": ["read"] },
    // { "Leads": [ "write"] },
    // { "Ads": ["read"] }
  ];
  // let checkPermission =   await checkPermissions(requestedPermissions,token)
  // if(!checkPermission){
  //   return res
  //   .status(400)
  //   .send({ success: false, message: "Access denied"});
  // }
  permissions = [
    { "Roles&Permission": ["read", "write"] },
    { Leads: ["read", "write"] },
    { Ads: ["read", "write"] },
  ];

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "Permissions Fatch Successfully",
        permissions,
      ),
    );
};

exports.permissionListApiForBusiness = async (req, res) => {
  const token = req.headers["authorization"];
  // let requestedPermissions = [
  //   { "Roles&Permission": ["read"] },
  //   // { "Leads": [ "write"] },
  //   // { "Ads": ["read"] }
  // ];
  // let checkPermission =   await checkPermissions(requestedPermissions,token)
  // if(!checkPermission){
  //   return res
  //   .status(400)
  //   .send({ success: false, message: "Access denied"});
  // }
  permissions = [
    { business: ["MODERATOR", "FULL_CONTROL"] },
    { leads: ["MODERATOR", "FULL_CONTROL"] },
    { ads: ["READ_INSIGHTS", "MODERATOR"] },
  ];

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "Business Permissions Fetch Successfully",
        permissions,
      ),
    );
};

exports.sendOtpForEmail = async (req, res) => {
  const { email } = req.body;
  if (!email) {
    return badRequest(res, "email is required");
  }
  if (validateEmail(email, res)) return;

  let user = await userService.checkData({ email: email });
  // An admin address typed in another letter case is that admin's, so the code lands on the account
  // verifyAdminEmailOtp checks, not on a new one.
  if (!user) {
    user = await findAdminByEmail(email);
  }
  if (!user) {
    user = await userService.mobileLogIn({ email: email });
  }
  if (user.disable) {
    return badRequest(res, "Ban Your Acount");
  }

  const issued = await otpService.issueOtp(user, emailIdentity(email));
  if (!issued.ok) {
    return res.status(429).json({
      success: false,
      message: "OTP limit exceeded for this email. Try again later.",
    });
  }
  sendOtpInMail(email, issued.otp);

  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], "Otp Send Successfully"));
};

// Verify OTP
exports.verifyEmailOtp = async (req, res) => {
  const { email, otp: entered } = req.body;
  if (!email) {
    return badRequest(res, "email is required");
  }
  if (validateEmail(email, res)) return;
  if (!entered) {
    return badRequest(res, "otp is required");
  }
  let user = await userService.checkData({ email: email });
  if (!user) {
    return badRequest(res, "Register You Email");
  }
  // Admin accounts sign in through the admin endpoints; this one must not be able to retype them.
  if (user.userType === "ADMIN") {
    return badRequest(res, "Please use the admin login for this account");
  }
  if (user.disable) {
    return badRequest(res, "Ban Your Acount");
  }

  const result = await otpService.verifyOtp(user, emailIdentity(email), entered);
  if (!result.ok) {
    return badRequest(res, otpService.verifyFailureMessage(result.reason));
  }

  // The caller used to name the business to attach to here, which let anyone with an email address
  // claim any business by id. Attaching to a business is the owner's job.
  user = await userService.finOne(
    { email: email },
    // A business owner signing in by email stays an owner; only other accounts become team members.
    { emailVerified: true, ...(user.userType !== "USER" && { userType: "SUBUSER" }) },
  );

  const generate = await jwt.sign({ User: user._id }, jwtSecret(), {
    expiresIn: "60d",
  });

  const userData = publicUser(user);
  userData.token = generate;

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "Otp Verify Successfully",
        userData,
      ),
    );
};

exports.CreateSubUser = async (req, res) => {
  const { name, password, roleId, businessId, memberToken, userId } = req.body;
  const token = req.headers["authorization"];
  let requestedPermissions = [
    { "Roles&Permission": ["write"] },
    // { "Leads": [ "write"] },
    // { "Ads": ["read"] }
  ];
  let checkPermission = await checkPermissions(requestedPermissions, token);
  // if(!checkPermission){
  //   return res
  //   .status(400)
  //   .send({ success: false, message: "Access denied"});
  // }
  const SECRET_KEY = jwtSecret();
  // const token = req.headers["authorization"];
  let check = jwt.verify(memberToken, SECRET_KEY);
  const cyperOtp = hashPassword(password);
  let data = await userService.checkData({ _id: check ? check?.User : userId });
  let image = req.file ? req.file.location : data.image;
  if (req.file && data?.image != null) {
    deleteFileFromObjectStorage(data.image);
  }
  user = await userService.finOne(
    { _id: check.User },
    {
      name: name,
      password: cyperOtp,
      roleId: roleId,
      businessId: businessId,
      image: image,
    },
  );
  user._doc.token = token;

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "Sub User From Completed",
        user,
      ),
    );
};

exports.getAllSubUser = async (req, res) => {
  const { page = 1, businessId } = req.query;
  const token = req.headers["authorization"];
  let requestedPermissions = [
    { "Roles&Permission": ["read"] },
    // { "Leads": [ "write"] },
    // { "Ads": ["read"] }
  ];

  // if(!checkPermission){
  //   return res
  //   .status(400)
  //   .send({ success: false, message: "Access denied"});
  // }
  const skip = (page - 1) * 20;
  let obj = {};
  if (businessId) {
    obj.businessId = businessId;
  }
  obj.userType = "SUBUSER";
  const findUser = await userService.getAllUsers(obj, skip, { includeAdminOtp: true });

  const totalCount = await userModel.countDocuments(obj);
  const pageCount = Math.ceil(totalCount / 20);

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        findUser,
        pageCount,
      ),
    );
};

exports.getAllSubUserByBusinessId = async (req, res) => {
  const { businessId, page = 1 } = req.query;
  const skip = (page - 1) * 20;
  let businessData = await businessModel.findById(businessId);
  if (!businessData) return res.status(404).json({ success: false, message: "Not found" });
  let data = await permissionModel
    .find({ businessId: businessId, userId: { $ne: businessData.userId } })
    .populate("userId", "name image mobile")
    .skip(skip)
    .limit(20);
  const totalCount = await permissionModel.countDocuments({
    businessId: businessId,
    userId: { $ne: businessData.userId },
  });
  const pageCount = Math.ceil(totalCount / 20);
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage?.FETCHED,
        data,
        pageCount,
      ),
    );
};

// Compares a login password with the stored one (scrypt, or the old AES format, which is upgraded).
async function checkPassword(user, password) {
  const stored = await userModel.findById(user._id).select("+password").lean();
  const result = verifyPassword(password, stored?.password);
  if (result.ok && result.upgrade) {
    await userModel.updateOne({ _id: user._id }, { $set: { password: hashPassword(password) } }).catch(() => {});
  }
  return result.ok;
}

exports.LogIn = async (req, res) => {
  const { email, password } = req.body;

  if (!email) {
    return res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "email is required"));
  }

  if (typeof email !== "string" || typeof password !== "string" || validateEmail(email, res)) {
    if (!res.headersSent) return res.status(statusCodes["Bad Request"]).json(responseBuilder(apiResponseStatusCode[400], "Please Provide Valied Email And Password"));
    return;
  }

  let user = await userService.checkData({ email: email });

  if (!user || user.disable) {
    return res
      .status(statusCodes["Bad Request"])
      .json(
        responseBuilder(
          apiResponseStatusCode[400],
          "Please Provide Valied Email And Password",
        ),
      );
  }

  if (!(await checkPassword(user, password))) {
    return res
      .status(statusCodes["Bad Request"])
      .json(
        responseBuilder(
          apiResponseStatusCode[400],
          "Please Provide Valied Email And Password",
        ),
      );
  }
  const generate = await jwt.sign({ User: user._id }, jwtSecret(), {
    expiresIn: "365d",
  });

  const userData = publicUser(user);
  userData.token = generate;
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(apiResponseStatusCode[200], "LogIn Successfully", userData),
    );
};

//  admin Login

exports.adminLogIn = async (req, res) => {
  const { email, password, fcm } = req.body;

  if (!email) {
    return res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "email is required"));
  }
  if (!isValidEmail(email)) {
    return res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "Please enter a valid email address"));
  }
  if (!password || typeof password !== "string") {
    return res
      .status(statusCodes["Bad Request"])
      .json(
        responseBuilder(apiResponseStatusCode[400], "password is required"),
      );
  }

  // One answer for an unknown e-mail, a customer account and a wrong password, so the form does not
  // tell anyone which addresses are admin accounts. The password is used exactly as typed.
  const invalidLogin = () =>
    res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "Invalid email or password"));

  const user = await findAdminByEmail(email);
  if (!user) {
    verifyPassword(password, UNUSED_PASSWORD_HASH);
    return invalidLogin();
  }
  if (!(await checkPassword(user, password))) {
    return invalidLogin();
  }
  // A disabled account or a deactivated staff member cannot sign in. Checked after the password, so
  // only someone who knows it learns that the account is switched off.
  const staffRecord = await staffModel.findOne({ userId: user._id }).select("isActive permissions").lean();
  if (user.disable || (staffRecord && staffRecord.isActive === false)) {
    return res.status(403).json(responseBuilder(apiResponseStatusCode[401], "This admin account is disabled"));
  }
  const generate = await jwt.sign(
    { User: user._id, userType: "ADMIN" },
    jwtSecret(),
    {
      expiresIn: "30d",
    },
  );
  const userData = publicUser(user);
  userData.token = generate;
  userData.permission = staffRecord?.permissions || ["ALL"];
  userData.staffId = staffRecord?._id || "";

  if (fcm) {
    await userModel.updateOne(
      { _id: user._id },
      { $addToSet: { adminFcm: fcm } },
    );
  }

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(apiResponseStatusCode[200], "LogIn Successfully", userData),
    );
};
// Verify Admin OTP
exports.verifyAdminEmailOtp = async (req, res) => {
  const { email, otp: entered } = req.body;
  if (!email) {
    return badRequest(res, "email is required");
  }
  if (!isValidEmail(email)) {
    return badRequest(res, "Please enter a valid email address");
  }
  if (!entered) {
    return badRequest(res, "otp is required");
  }
  // Only an admin account may sign in here. Without this any customer with an email address could
  // collect an admin-signed token. An unknown address and a customer address get the same answer.
  const user = await findAdminByEmail(email);
  if (!user) {
    return badRequest(res, "Invalid email or OTP");
  }

  const result = await otpService.verifyOtp(user, emailIdentity(email), entered);
  if (!result.ok) {
    return badRequest(res, otpService.verifyFailureMessage(result.reason));
  }

  // Same refusal as the password login: a disabled account or a deactivated staff member cannot sign in.
  const staff = await staffModel.findOne({ userId: user._id }).select("isActive permissions").lean();
  if (user.disable || (staff && staff.isActive === false)) {
    return res.status(403).json(responseBuilder(apiResponseStatusCode[401], "This admin account is disabled"));
  }

  const generate = await jwt.sign(
    { User: user._id, userType: "ADMIN" },
    jwtSecret(),
    {
      expiresIn: "30d",
    },
  );

  // Same permissions the password login would give this account.
  const userData = publicUser(user);
  userData.token = generate;
  userData.permission = staff?.permissions || ["ALL"];
  userData.staffId = staff?._id || "";
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(apiResponseStatusCode[200], "LogIn Successfully", userData),
    );
};

// Admin Sub Admin Create

exports.CreateAdminSubAdmin = async (req, res) => {
  const { name, email, password, role } = req.body;
  if (!email) {
    return res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "email is required"));
  }
  if (typeof email !== "string" || validateEmail(email, res)) { if (!res.headersSent) res.status(400).json({ success: false, message: "Enter a valid email" }); return; }
  if (!password) {
    return res
      .status(statusCodes["Bad Request"])
      .json(
        responseBuilder(apiResponseStatusCode[400], "password is required"),
      );
  }
  let user = await userService.checkData({ email: email });
  if (user) {
    return res
      .status(statusCodes["Bad Request"])
      .json(
        responseBuilder(
          apiResponseStatusCode[400],
          "Please Provide Another Email Id",
        ),
      );
  }
  const cyperOtp = hashPassword(password);
  console.log("email", email);
  user = await userModel.create({
    name: name,
    email: email,
    userType: "ADMIN",
    password: cyperOtp,
    role: role ? role : 0,
  });
  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[201],
        "Admin And Sub Admin Create Successfully",
        user,
      ),
    );
};

exports.sendOtpForMobileV2 = async (req, res) => {
  const user = await sendMobileOtp(req, res);
  if (!user) return;

  return res
    .status(statusCodes.OK)
    .json(responseBuilder(apiResponseStatusCode[200], "Otp Send Successfully"));
};

// Verify OTP
exports.verifyMobileOtpV2 = async (req, res) => {
  const verified = await checkMobileOtp(req, res);
  if (!verified) return;

  const updateFields = { phoneVerified: true };
  if (verified.userType === "SUBUSER") {
    updateFields.userType = "SUBUSER";
  }
  const user = await userModel.findByIdAndUpdate(
    verified._id,
    { $set: updateFields },
    { new: true },
  ).populate("userRole").populate("businessId", "businessName businessImage");

  const userData = publicUser(user);
  userData.token = signLoginToken(user, "365d");
  // The web panels name their product (WhatsApp Marketing); the super admin panel sends none.
  welcomeWhatsapp.triggerWelcome(user, welcomeWhatsapp.productFrom(req.body?.product));

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "Otp Verify Successfully",
        userData,
      ),
    );
};

exports.CreateSubUserV2 = async (req, res) => {
  const { name, mobile, roleId, businessId, userId, email, permisstion } =
    req.body;
  const token = req.headers["authorization"];

  if (!mobile) {
    return res
      .status(statusCodes["Bad Request"])
      .json(responseBuilder(apiResponseStatusCode[400], "mobile is required"));
  }
  if (!validateMobileNumber(mobile, res)) return;
  const mobileNum = normalizeMobileNumber(mobile);

  // Look the sub-user up by the same canonical number the login flow stores,
  // otherwise "+91…"/"0…" variants miss the existing account entirely.
  let data = await userService.checkData({ mobile: mobileNum });
  if (!data) {
    return res
      .status(statusCodes["Not Found"])
      .json(
        responseBuilder(
          apiResponseStatusCode[404],
          "No account found for this mobile number",
        ),
      );
  }
  let image = req.file ? req.file.location : data.image;
  if (req.file && data?.image != null) {
    deleteFileFromObjectStorage(data.image);
  }
  const user = await userService.finOne(
    { mobile: mobileNum },
    {
      name: name,
      email: email,
      userRole: roleId,
      businessId: businessId,
      image: image,
      userId: userId,
      permisstion: permisstion,
    },
  );
  user._doc.token = token;

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "Sub User From Completed",
        user,
      ),
    );
};

// Mobile login

exports.mobileLogInV2 = async (req, res) => {
  const user = await sendMobileOtp(req, res);
  if (!user) return;

  return res
    .status(statusCodes.Created)
    .json(
      responseBuilder(
        apiResponseStatusCode[201],
        defaultResponseMessage.CREATED,
      ),
    );
};

// Verify OTP
exports.verifyOtpV2 = async (req, res) => {
  const verified = await checkMobileOtp(req, res);
  if (!verified) return;

  const user = await userModel.findByIdAndUpdate(
    verified._id,
    { $set: { phoneVerified: true } },
    { new: true },
  ).populate("userRole").populate("businessId", "businessName businessImage");

  const userData = publicUser(user);
  userData.token = signLoginToken(user, "60d");
  // The MarketingKart app (Meta ads) signs in here.
  welcomeWhatsapp.triggerWelcome(user, welcomeWhatsapp.productFrom(req.body?.product, "meta_ads"));

  return res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        "register successfully",
        userData,
      ),
    );
};

exports.getByIdUserForAdmin = async (req, res) => {
  try {
    const userId = req?.user?._id;
    const search = req?.query?.search?.trim();

    if (!userId) {
      return res
        .status(400)
        .json(
          responseBuilder(
            apiResponseStatusCode[400],
            "User ID not found in request",
          ),
        );
    }

    const isBusinessExist = await isUserInBusiness(userId);

    // Clone user object safely
    let userDoc = { ...req.user._doc };
    const otpRecord = await userModel
      .findById(userId)
      .select("+adminOtp +otp2 adminOtpIssuedAt adminOtpStatus otpExpiresAt")
      .lean();
    if (otpRecord) {
      Object.assign(userDoc, otpService.formatAdminOtpFields(otpRecord));
    }
    delete userDoc.adminOtp;
    delete userDoc.adminOtpIssuedAt;
    delete userDoc.adminOtpStatus;
    delete userDoc.otp;
    delete userDoc.password;

    // Get staff permissions if user is staff
    const staffData = await staffModel.findOne({ userId: userId });

    userDoc.permission = staffData?.permissions || [];
    userDoc.staffId = staffData?._id || null;

    // ------------------ Business Filter ------------------
    let businessFilter = { userId };

    if (search) {
      const regex = new RegExp(require("../helpers/escapeRegex")(search), "i");
      const isNumber = /^[0-9]+$/.test(search);

      businessFilter.$or = [
        { businessName: { $regex: regex } },
        { businessEmail: { $regex: regex } },
      ];

      if (isNumber) {
        businessFilter.$or.push({ businessContact: Number(search) });
      }
    }

    // ------------------ Fetch Business Data ------------------
    userDoc.isUserBusinessExist = isBusinessExist;

    const [businesses, totalBusiness, liveBusiness, unlinkBusiness] =
      await Promise.all([
        businessModel
          .find(businessFilter)
          // The Meta access tokens stay on the server; the owner is named, not sent whole.
          .select("-metaAccessToken -pageAccessToken")
          .populate("businessCategoryId cityId stateId")
          .populate("userId", "name email mobile userType"),
        businessModel.countDocuments(businessFilter),
        businessModel.countDocuments({
          ...businessFilter,
          isBmAccessProvidedToAdminBm: true,
        }),
        businessModel.countDocuments({
          ...businessFilter,
          isBmAccessProvidedToAdminBm: false,
        }),
      ]);

    userDoc.business = businesses;
    userDoc.totalBusiness = totalBusiness;
    userDoc.liveBusiness = liveBusiness;
    userDoc.unlinkBusiness = unlinkBusiness;
    userDoc.walletAmount = userDoc.wallet || 0;
    userDoc.whatsappWallet = userDoc.whatsappWallet || 0;

    // ------------------ Final Response ------------------
    return res
      .status(statusCodes.OK)
      .json(
        responseBuilder(
          apiResponseStatusCode[200],
          defaultResponseMessage?.FETCHED,
          userDoc,
        ),
      );
  } catch (error) {
    console.error("Error in getByIdUserForAdmin:", error);
    return res
      .status(500)
      .json(
        responseBuilder(
          apiResponseStatusCode[500],
          defaultResponseMessage?.ERROR,
          error.message,
        ),
      );
  }
};

const XLSX = require("xlsx");
const stream = require("stream");
const fs = require("fs");
const path = require("path");
// const userModel = require("../models/userModel");
// const businessModel = require("../models/businessModel");

exports.getAllUsersWithBusiness = async (req, res) => {
  try {
    const users = await userModel
      .find({ userType: "USER" })
      .select("name mobile email");

    const userIds = users.map(u => u._id);

    const allBusinesses = await businessModel
      .find({ userId: { $in: userIds } })
      .select("businessName businessEmail businessContact cityId stateId userId")
      .populate([
        { path: "cityId", select: "cityName" },
        { path: "stateId", select: "stateName" },
      ]);

    const businessMap = {};
    for (const b of allBusinesses) {
      if (!b.userId) continue;
      const uid = b.userId.toString();
      if (!businessMap[uid]) businessMap[uid] = [];
      businessMap[uid].push(b);
    }

    const usersWithBusiness = users.map((user) => {
      const userBus = businessMap[user._id.toString()] || [];
      return {
        name: user.name,
        mobile: user.mobile,
        email: user.email,
        businesses: userBus.map((b) => ({
          businessName: b.businessName,
          businessEmail: b.businessEmail,
          businessContact: b.businessContact,
          city: b.cityId?.cityName || "",
          state: b.stateId?.stateName || "",
        })),
      };
    });

    if (!usersWithBusiness.length) {
      return res
        .status(404)
        .json({ success: false, message: "No users found" });
    }

    const flatData = [];
    usersWithBusiness.forEach((user) => {
      user.businesses.forEach((business) => {
        flatData.push({
          userName: user.name,
          userMobile: user.mobile,
          userEmail: user.email,
          ...business,
        });
      });
    });

    // Create workbook and worksheet
    const workbook = XLSX.utils.book_new();
    const worksheet = XLSX.utils.json_to_sheet(flatData);
    XLSX.utils.book_append_sheet(workbook, worksheet, "UsersWithBusiness");

    // Write buffer for Excel
    const excelBuffer = XLSX.write(workbook, {
      type: "buffer",
      bookType: "xlsx",
    });
    const csvData = XLSX.utils.sheet_to_csv(worksheet);

    // Sent straight to the admin who asked; never written to a folder the web server publishes.
    const stamp = new Date().toISOString().slice(0, 10);
    if (String(req.query.format || "").toLowerCase() === "csv") {
      res.attachment(`users_with_business_${stamp}.csv`);
      return res.type("text/csv").send(csvData);
    }
    res.attachment(`users_with_business_${stamp}.xlsx`);
    return res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").send(excelBuffer);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Something went wrong",
      error: error.message,
    });
  }
};

exports.updateFcm = async (req, res) => {
  try {
    const { fcm } = req.body;
    if (!fcm) {
      return res.status(400).json({
        success: false,
        message: "FCM token is required",
      });
    }
    const userId = req.user?._id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }
    await userModel.findByIdAndUpdate(userId, { fcm: fcm });
    return res.status(200).json({
      success: true,
      message: "FCM token updated successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to update FCM token",
    });
  }
};

