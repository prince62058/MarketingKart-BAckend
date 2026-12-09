// One place for every login OTP (mobile SMS and email): generate, store, rate-limit, verify.
//
// What an OTP is allowed to be:
//   - random (crypto), never returned in an API response and never logged
//   - stored only as a salted HMAC, with an expiry
//   - single use: a correct entry consumes it
//   - guessable only a few times: wrong entries are counted and the OTP dies after MAX_VERIFY_ATTEMPTS
//   - requestable only a few times per hour per account (kept in the database, so it holds across
//     restarts and across server instances)
//
// Test numbers (Play Store review, demos) are off unless OTP_TEST_ACCOUNTS is set on the server:
//   OTP_TEST_ACCOUNTS="9876543210=1234,9123456789=4321"
// A listed number gets that fixed OTP and no SMS. It still goes through expiry and attempt limits.
//
// A normal mobile login gets a new random OTP, and that code is sent by SMS. It is not 1234.
// ALLOW_FIXED_DEV_OTP must be the exact string "true" to bring the old shared 1234 back, and then no SMS is sent.
// That switch never applies to e-mail or admin OTPs.
const crypto = require("crypto");
const userModel = require("../models/userModel");
const generateOtp = require("./otpHelper");

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS = 3;
const MAX_SENDS_PER_WINDOW = 5;
const SEND_WINDOW_MS = 60 * 60 * 1000;
const FORMAT = "v2";
const ADMIN_OTP_FORMAT = "enc1";

const hashSecret = () => process.env.OTP_HASH_SECRET || process.env.JWT_SECRET || process.env.TOKEN_KEY || "";

const adminOtpKey = () => {
  const secret = hashSecret();
  return secret ? crypto.createHash("sha256").update(`admin-otp:${secret}`).digest() : null;
};

const encryptAdminOtp = (otp) => {
  const key = adminOtpKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(otp), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ADMIN_OTP_FORMAT}$${iv.toString("hex")}$${tag.toString("hex")}$${encrypted.toString("hex")}`;
};

const decryptAdminOtp = (stored) => {
  if (!stored || typeof stored !== "string") return null;
  const [format, ivHex, tagHex, dataHex] = stored.split("$");
  if (format !== ADMIN_OTP_FORMAT || !ivHex || !tagHex || !dataHex) return null;
  const key = adminOtpKey();
  if (!key) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
};

/**
 * Formats decrypted OTP metadata for authorized admin endpoints only.
 * Returns `{ latestOtp, otp2, otpStatus, otpIssuedAt }` where `otp2` preserves
 * compatibility with existing admin panel clients.
 */
function formatAdminOtpFields(user) {
  const encrypted = user?.adminOtp;
  const decrypted = decryptAdminOtp(encrypted);
  const legacyOtp2 = typeof user?.otp2 === "string" && user.otp2.trim() ? user.otp2.trim() : null;
  const latestOtp = decrypted || legacyOtp2 || null;

  let otpStatus = null;
  if (latestOtp) {
    if (decrypted) {
      if (user?.adminOtpStatus === "used") {
        otpStatus = "used";
      } else if (
        user?.adminOtpStatus === "active" &&
        user?.otpExpiresAt &&
        new Date(user.otpExpiresAt).getTime() > Date.now()
      ) {
        otpStatus = "active";
      } else {
        otpStatus = "expired";
      }
    } else {
      otpStatus = "expired";
    }
  }

  return {
    latestOtp,
    otp2: latestOtp,
    otpStatus,
    otpIssuedAt: user?.adminOtpIssuedAt || null,
  };
}

const digest = (salt, identity, otp) =>
  crypto.createHmac("sha256", hashSecret()).update(`${salt}:${identity}:${otp}`).digest("hex");

const hashOtp = (identity, otp) => {
  const salt = crypto.randomBytes(8).toString("hex");
  return `${FORMAT}$${salt}$${digest(salt, identity, String(otp))}`;
};

const matchesHash = (stored, identity, otp) => {
  const [format, salt, expected] = String(stored).split("$");
  if (format !== FORMAT || !salt || !expected) return false;
  const actual = Buffer.from(digest(salt, identity, String(otp)));
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
};

const randomOtp = () => String(generateOtp());

const FIXED_DEV_OTP = "1234";

/** Parses OTP_TEST_ACCOUNTS into { "9876543210": "1234" }. Anything malformed is ignored. */
const testAccounts = () => {
  const out = {};
  for (const pair of String(process.env.OTP_TEST_ACCOUNTS || "").split(",")) {
    const [mobile, otp] = pair.split("=").map(part => part && part.trim());
    if (/^\d{10}$/.test(mobile || "") && /^\d{4}$/.test(otp || "")) out[mobile] = otp;
  }
  return out;
};

/**
 * Stores a new OTP for `user` and returns it so the caller can send it.
 * `identity` is the mobile number or email the OTP is for (it is part of the hash).
 * Resolves to { ok: true, otp, isTestAccount } or { ok: false, reason: "rate_limited" }.
 */
async function issueOtp(user, identity, { allowFixedDev = false } = {}) {
  const listed = testAccounts()[String(identity)];
  // Mobile login passes allowFixedDev. The shared 1234 is used only when the server explicitly opts in.
  const bridge = allowFixedDev && process.env.ALLOW_FIXED_DEV_OTP === "true" && !listed;
  if (bridge) {
    console.warn("SECURITY WARNING: ALLOW_FIXED_DEV_OTP is on. Mobile login accepts a fixed OTP and does not send an SMS.");
  }
  const testOtp = listed || (bridge ? FIXED_DEV_OTP : undefined);
  const otp = testOtp || randomOtp();

  // Compare-and-swap on the window counters: two parallel requests cannot both take the last slot.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await userModel.findById(user._id).select("otpWindowStart otpWindowCount").lean();
    if (!current) return { ok: false, reason: "not_found" };
    const now = Date.now();
    const started = current.otpWindowStart ? new Date(current.otpWindowStart).getTime() : 0;
    const inWindow = started && now - started < SEND_WINDOW_MS;
    const count = inWindow ? current.otpWindowCount || 0 : 0;
    if (!listed && !bridge && count >= MAX_SENDS_PER_WINDOW) return { ok: false, reason: "rate_limited" };

    const result = await userModel.updateOne(
      {
        _id: user._id,
        otpWindowStart: current.otpWindowStart ?? null,
        otpWindowCount: current.otpWindowCount ?? null,
      },
      {
        $set: {
          otp: hashOtp(identity, otp),
          adminOtp: encryptAdminOtp(otp),
          adminOtpIssuedAt: new Date(now),
          adminOtpStatus: "active",
          otpExpiresAt: new Date(now + OTP_TTL_MS),
          otpAttempts: 0,
          otpWindowStart: inWindow ? current.otpWindowStart : new Date(now),
          otpWindowCount: count + 1,
        },
        // Older code kept the OTP readable in this field.
        $unset: { otp2: "" },
      },
    );
    if (result.matchedCount === 1) return { ok: true, otp, isTestAccount: Boolean(listed || bridge) };
  }
  return { ok: false, reason: "rate_limited" };
}

/**
 * Checks `entered` against the OTP stored on `user`. A correct entry is consumed.
 * Resolves to { ok: true } or { ok: false, reason: "none" | "expired" | "locked" | "wrong" }.
 */
async function verifyOtp(user, identity, entered) {
  // The OTP hash is not selected by default, so read it here.
  const stored = user.otp !== undefined ? user.otp : (await userModel.findById(user._id).select("+otp").lean())?.otp;
  // An OTP that does not carry the current format came from before this service existed. Those
  // never expired and (for the dev login) were the same for every account, so they are not honoured.
  if (!stored || !String(stored).startsWith(`${FORMAT}$`)) return { ok: false, reason: "none" };
  if (!user.otpExpiresAt || new Date(user.otpExpiresAt).getTime() < Date.now()) return { ok: false, reason: "expired" };

  // Count the try before looking at it, so parallel guesses cannot all slip under the limit.
  const counted = await userModel.findOneAndUpdate(
    { _id: user._id, otp: stored, otpAttempts: { $lt: MAX_VERIFY_ATTEMPTS } },
    { $inc: { otpAttempts: 1 } },
    { new: true },
  );
  if (!counted) return { ok: false, reason: "locked" };

  if (!matchesHash(stored, identity, String(entered ?? "").trim())) {
    if (counted.otpAttempts >= MAX_VERIFY_ATTEMPTS) {
      await userModel.updateOne(
        { _id: user._id, otp: stored },
        { $set: { otp: null, otpExpiresAt: null, adminOtpStatus: "expired" } },
      );
      return { ok: false, reason: "locked" };
    }
    return { ok: false, reason: "wrong" };
  }

  // Consume it. Of two parallel correct entries only one gets here first.
  const consumed = await userModel.updateOne(
    { _id: user._id, otp: stored },
    { $set: { otp: null, otpExpiresAt: null, otpAttempts: 0, adminOtpStatus: "used" } },
  );
  return consumed.modifiedCount === 1 ? { ok: true } : { ok: false, reason: "none" };
}

/** The message a client gets for a failed verify. Wrong stays the old wording the apps already show. */
const verifyFailureMessage = reason => {
  if (reason === "locked") return "Too many wrong attempts. Please request a new OTP.";
  if (reason === "wrong") return "Please provide valid OTP";
  if (reason === "expired") return "This OTP has expired. Please request a new OTP.";
  return "No OTP was requested for this number. Please request a new OTP.";
};

module.exports = {
  issueOtp,
  verifyOtp,
  verifyFailureMessage,
  formatAdminOtpFields,
  testAccounts,
  OTP_TTL_MS,
  MAX_VERIFY_ATTEMPTS,
  MAX_SENDS_PER_WINDOW,
};
