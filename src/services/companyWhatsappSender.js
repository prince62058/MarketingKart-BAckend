// The company's own WhatsApp number (MarketingKart.ai), which sends the welcome and the
// follow-ups. Which number, the Call button number and the switches come from the admin panel
// settings; the WELCOME_* env vars are the fallback.
const Account = require("../models/whatsappAccountModel");
const { Settings } = require("../models/whatsappNudgeSettingsModel");

const CACHE_MS = 30 * 1000;
let cached = null;
let cachedAt = 0;

async function getSettings({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cachedAt < CACHE_MS) return cached;
  let doc = await Settings.findOne({ key: "default" }).lean();
  if (!doc) {
    try {
      doc = (await Settings.create({ key: "default" })).toObject();
    } catch (error) {
      if (error?.code !== 11000) throw error;
      doc = await Settings.findOne({ key: "default" }).lean();
    }
  }
  cached = doc;
  cachedAt = Date.now();
  return doc;
}

function clearCache() {
  cached = null;
  cachedAt = 0;
}

function normalizeCallNumber(value) {
  const raw = String(value || "").replace(/[^\d+]/g, "");
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  const full = digits.length === 10 ? `91${digits}` : digits;
  return /^\d{11,15}$/.test(full) ? `+${full}` : null;
}

async function callNumber() {
  const settings = await getSettings().catch(() => null);
  return normalizeCallNumber(settings?.callNumber) || normalizeCallNumber(process.env.WELCOME_CALL_NUMBER);
}

async function senderPhoneNumberId() {
  const settings = await getSettings().catch(() => null);
  return String(settings?.senderPhoneNumberId || process.env.WELCOME_WHATSAPP_PHONE_NUMBER_ID || "").trim();
}

/** { accessToken, phoneNumberId, wabaId } of the connected company number, or null. */
async function senderCredentials() {
  const phoneNumberId = await senderPhoneNumberId();
  if (!phoneNumberId) return null;
  const account = await Account.findOne({ phoneNumberId, status: "CONNECTED" });
  if (!account?.accessToken) return null;
  return { accessToken: account.accessToken, phoneNumberId, wabaId: account.wabaId };
}

/** Where /images is served from (template header images). */
function publicBase() {
  return String(process.env.PUBLIC_API_URL || "https://api.marketingkart.in").replace(/\/+$/, "").replace(/\/api$/, "");
}

/** 10 or 12+ digits → "91XXXXXXXXXX"; anything else → null. */
function phoneOf(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
  if (digits.length >= 12 && digits.length <= 15) return digits;
  return null;
}

module.exports = { getSettings, clearCache, senderCredentials, senderPhoneNumberId, callNumber, normalizeCallNumber, publicBase, phoneOf };
