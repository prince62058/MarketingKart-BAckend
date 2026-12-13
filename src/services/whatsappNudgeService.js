// Company follow-up WhatsApps from the MarketingKart.ai number.
//
// Moments (each a "kind"):
//   checkout   someone opened a payment (or sent a Google Ads enquiry) and did not finish it
//   day1/day3  someone signed in to a product and has not bought anything yet
//   crosssell  someone bought one product; offer the next one
//
// Events only plan a row in whatsappNudge. A loop sends due rows, and checks again at send time
// (bought since? opted out? too late? quiet hours? one per number per day), so a plan that no
// longer makes sense is dropped there. Nothing is sent until the company number is set and its
// templates are approved; see the admin "WhatsApp Follow-ups" page.
const Nudge = require("../models/whatsappNudgeModel");
const { Settings, OptOut } = require("../models/whatsappNudgeSettingsModel");
const sender = require("./companyWhatsappSender");
const catalog = require("./whatsappNudgeCatalog");

const PRODUCTS = ["meta_ads", "whatsapp", "ai_video", "google_ads"];
const STAFF = ["ADMIN", "SUBADMIN", "SUBUSER"];
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// How late a message may still go out (when the number was not connected, the server was down…).
const MAX_LATE = { checkout: DAY, day1: 2 * DAY, day3: 2 * DAY, crosssell: 3 * DAY };
// The same reminder again only after this long.
const REPEAT_AFTER = { checkout: 7 * DAY };
const CROSS_SELL_GAP = 7 * DAY;
const IST_OFFSET_MIN = 330;
const STOP_WORDS = /^\s*(stop|stop offers?|unsubscribe|band karo|bnd karo|no more|stop messages?)\s*[.!]*\s*$/i;

const log = (...args) => console.log("[wa follow-up]", ...args);

function productFromPurpose(purpose) {
  const p = String(purpose || "").toLowerCase();
  if (p === "whatsapp_wallet" || p === "whatsapp") return "whatsapp";
  if (p === "ai_video") return "ai_video";
  if (p === "google_ads") return "google_ads";
  return "meta_ads"; // main wallet (ads) and premium subscriptions are the Meta Ads app
}

const isCustomer = (user) => user && !STAFF.includes(String(user.userType || "").toUpperCase());

/** Moves a time into the allowed sending hours (India time), with a little spread. */
function intoSendingHours(date, settings, jitterMinutes = 0) {
  const start = Number.isFinite(settings?.quietStartHour) ? settings.quietStartHour : 10;
  const end = Number.isFinite(settings?.quietEndHour) ? settings.quietEndHour : 20;
  const ist = new Date(date.getTime() + IST_OFFSET_MIN * 60000);
  const hour = ist.getUTCHours() + ist.getUTCMinutes() / 60;
  if (hour >= start && hour < end) return date;
  const next = new Date(ist);
  if (hour >= end) next.setUTCDate(next.getUTCDate() + 1);
  next.setUTCHours(start, 0, 0, 0);
  return new Date(next.getTime() - IST_OFFSET_MIN * 60000 + jitterMinutes * 60000);
}

const inSendingHours = (date, settings) => intoSendingHours(date, settings).getTime() === date.getTime();

async function isOptedOut(phone) {
  return Boolean(await OptOut.exists({ phone }));
}

/**
 * Plans one message. Returns { planned } or { skipped }. Never throws.
 * A pending row for the same number and template is moved to the new time instead of doubled.
 */
async function plan({ phone, userId = null, name = "", product, kind, reason = "", since = new Date(), orderId = "", inquiryId = null, extraDelayMs = 0 }) {
  try {
    const template = catalog.find(product, kind);
    if (!template) return { skipped: "no template" };
    if (!phone) return { skipped: "no phone" };
    const settings = await sender.getSettings();
    if (!settings?.enabled) return { skipped: "follow-ups are off" };
    const journey = settings.journeys?.[kind];
    if (!journey?.enabled) return { skipped: `${kind} is off` };
    if (await isOptedOut(phone)) return { skipped: "opted out" };

    const repeatAfter = REPEAT_AFTER[kind];
    const sentBefore = await Nudge.findOne({ phone, template: template.name, status: "SENT" }).sort({ sentAt: -1 }).select("sentAt").lean();
    if (sentBefore && (!repeatAfter || Date.now() - new Date(sentBefore.sentAt).getTime() < repeatAfter)) return { skipped: "already sent" };

    const jitter = Math.floor(Math.random() * 20);
    const dueAt = intoSendingHours(new Date(Date.now() + journey.delayMinutes * 60000 + extraDelayMs), settings, jitter);
    const doc = await Nudge.findOneAndUpdate(
      { phone, template: template.name, status: "PENDING" },
      // A new payment attempt restarts the payment reminder's clock. Sign-in reminders and
      // cross-sells keep their first time, so signing in again never pushes them back.
      kind === "checkout"
        ? {
            $set: { dueAt, userId, name: String(name || "").slice(0, 80), reason, orderId: String(orderId || ""), inquiryId },
            $setOnInsert: { product, kind, since },
          }
        : {
            $set: { userId, name: String(name || "").slice(0, 80) },
            $setOnInsert: { product, kind, since, dueAt, reason, orderId: String(orderId || ""), inquiryId },
          },
      { upsert: true, new: true }
    ).catch(async (error) => {
      if (error?.code !== 11000) throw error;
      return Nudge.findOne({ phone, template: template.name, status: "PENDING" });
    });
    return { planned: true, id: doc?._id, dueAt };
  } catch (error) {
    log("plan failed:", error?.message || error);
    return { skipped: error?.message || "error" };
  }
}

// ── Events ───────────────────────────────────────────────────────────────────

/** First sign-in to a product: plan the day-1 and day-3 messages. */
async function signedUp(user, product) {
  if (!isCustomer(user) || !["meta_ads", "whatsapp", "ai_video"].includes(product)) return [];
  const phone = sender.phoneOf(user.mobile || user.phone);
  const base = { phone, userId: user._id || null, name: user.name, product, reason: "signed up", since: new Date() };
  return [await plan({ ...base, kind: "day1" }), await plan({ ...base, kind: "day3" })];
}

/** A payment was opened (Razorpay order made). */
async function checkoutStarted(user, product, { orderId = "" } = {}) {
  if (!isCustomer(user) || !PRODUCTS.includes(product) || product === "google_ads") return { skipped: "not a customer checkout" };
  const phone = sender.phoneOf(user.mobile || user.phone);
  return plan({ phone, userId: user._id || null, name: user.name, product, kind: "checkout", reason: "payment started", orderId, since: new Date() });
}

/** Same as checkoutStarted, for code that only has the account id. */
async function checkoutStartedById(userId, product, opts = {}) {
  const User = require("../models/userModel");
  const user = await User.findById(userId).select("name mobile userType").lean();
  return user ? checkoutStarted(user, product, opts) : { skipped: "no account" };
}

/** A Google Ads enquiry: a thank-you soon after, and a reminder a day later. */
async function googleAdsEnquiry({ phone, name, userId = null, inquiryId = null, user = null }) {
  if (user && !isCustomer(user)) return [];
  const to = sender.phoneOf(phone || user?.mobile);
  const base = { phone: to, userId, name, product: "google_ads", reason: "Google Ads enquiry", inquiryId, since: new Date() };
  return [await plan({ ...base, kind: "checkout" }), await plan({ ...base, kind: "day1" })];
}

/** A payment went through (a payment claim was written): plan the cross-sells. */
async function purchased({ userId, purpose, orderId }) {
  try {
    const User = require("../models/userModel");
    const user = await User.findById(userId).select("name mobile userType").lean();
    if (!isCustomer(user)) return [];
    const phone = sender.phoneOf(user.mobile);
    const product = productFromPurpose(purpose);
    const results = [];
    const targets = catalog.CROSS_SELL[product] || [];
    for (let i = 0; i < targets.length; i += 1) {
      results.push(await plan({
        phone, userId, name: user.name, product: targets[i], kind: "crosssell",
        reason: `bought ${product}`, orderId, since: new Date(), extraDelayMs: i * CROSS_SELL_GAP,
      }));
    }
    return results;
  } catch (error) {
    log("purchase hook failed:", error?.message || error);
    return [];
  }
}

/** Fire-and-forget versions for request handlers: the answer never waits for this. */
const later = (fn) => (...args) => {
  setImmediate(() => { Promise.resolve().then(() => fn(...args)).catch((error) => log(error?.message || error)); });
};

// ── Checks at send time ──────────────────────────────────────────────────────

/** Did this account pay for or spend on anything since `since`? */
async function boughtSince(userId, since) {
  if (!userId) return false;
  const { Claim } = require("../helpers/paymentClaim");
  const Transaction = require("../models/transtionModel");
  const WaTransaction = require("../models/whatsappTransactionModel");
  const Studio = require("../modules/aiVideo/aiVideo.model");
  const after = { $gte: since };
  const [claim, debit, waDebit, studio] = await Promise.all([
    Claim.exists({ userId, createdAt: after }),
    Transaction.exists({ userId, type: "DEBIT", createdAt: after }),
    WaTransaction.exists({ userId, type: "DEBIT", createdAt: after }),
    Studio.exists({ userId, orders: { $elemMatch: { paidAt: after } } }),
  ]);
  return Boolean(claim || debit || waDebit || studio);
}

/** Products this account has ever paid for or spent on. */
async function productsBought(userId) {
  const out = new Set();
  if (!userId) return out;
  const { Claim } = require("../helpers/paymentClaim");
  const Transaction = require("../models/transtionModel");
  const WaTransaction = require("../models/whatsappTransactionModel");
  const Studio = require("../modules/aiVideo/aiVideo.model");
  const claims = await Claim.find({ userId }).select("purpose").lean();
  claims.forEach((c) => out.add(productFromPurpose(c.purpose)));
  if (await Transaction.exists({ userId, type: "DEBIT", walletType: { $ne: "WHATSAPP" } })) out.add("meta_ads");
  if (await WaTransaction.exists({ userId, type: "DEBIT" })) out.add("whatsapp");
  if (await Studio.exists({ userId, "orders.paidAt": { $ne: null } })) out.add("ai_video");
  return out;
}

/** Why a planned message should not go out any more, or null. */
async function dropReason(nudge, now) {
  if (now - new Date(nudge.dueAt).getTime() > (MAX_LATE[nudge.kind] || DAY)) return { status: "SKIPPED", note: "too late to send" };
  if (await isOptedOut(nudge.phone)) return { status: "SKIPPED", note: "asked to stop offers" };
  if (nudge.kind === "crosssell") {
    if (nudge.orderId) {
      const { Claim } = require("../helpers/paymentClaim");
      if (!(await Claim.exists({ orderId: nudge.orderId }))) return { status: "CANCELLED", note: "payment not found" };
    }
    if ((await productsBought(nudge.userId)).has(nudge.product)) return { status: "SKIPPED", note: "already uses this product" };
    return null;
  }
  if (nudge.product === "google_ads" && nudge.inquiryId) {
    const Inquiry = require("../models/googleAdsInquiryModel");
    const inquiry = await Inquiry.findById(nudge.inquiryId).select("status").lean();
    if (inquiry && ["CONVERTED", "REJECTED"].includes(inquiry.status)) return { status: "CANCELLED", note: `enquiry ${inquiry.status.toLowerCase()}` };
    if (nudge.kind === "day1" && inquiry && inquiry.status !== "PENDING") return { status: "CANCELLED", note: "our team is already on it" };
  }
  if (await boughtSince(nudge.userId, nudge.since)) return { status: "CANCELLED", note: "bought since" };
  // "Still thinking about it?" is wrong for someone who already uses the product (an older customer
  // signing in again after this feature went live).
  if ((nudge.kind === "day1" || nudge.kind === "day3") && (await productsBought(nudge.userId)).has(nudge.product)) {
    return { status: "SKIPPED", note: "already uses this product" };
  }
  return null;
}

// ── Sending ──────────────────────────────────────────────────────────────────

function imageUrl(template) {
  return `${sender.publicBase()}${template.image}`;
}

async function sendOne(nudge, settings, credentials, now) {
  const set = (fields) => Nudge.updateOne({ _id: nudge._id }, { $set: fields });
  // Back in the queue for later. Waiting (sending hours, daily gap, no number) is not a failed try.
  const release = (dueAt, note = "", { failedTry = false } = {}) =>
    Nudge.updateOne({ _id: nudge._id }, { $set: { status: "PENDING", dueAt, note }, ...(failedTry ? {} : { $inc: { attempts: -1 } }) });

  if (!settings?.enabled || !settings.journeys?.[nudge.kind]?.enabled) return set({ status: "SKIPPED", note: "turned off in admin" });
  const template = catalog.BY_NAME[nudge.template];
  if (!template) return set({ status: "SKIPPED", note: "template removed" });

  const drop = await dropReason(nudge, now);
  if (drop) return set(drop);

  const nowDate = new Date(now);
  if (!inSendingHours(nowDate, settings)) return release(intoSendingHours(nowDate, settings, Math.floor(Math.random() * 20)));

  const gapMs = (settings.minGapHours || 20) * HOUR;
  const recent = await Nudge.findOne({ phone: nudge.phone, status: "SENT", sentAt: { $gte: new Date(now - gapMs) } }).sort({ sentAt: -1 }).select("sentAt").lean();
  if (recent) return release(intoSendingHours(new Date(new Date(recent.sentAt).getTime() + gapMs), settings, Math.floor(Math.random() * 20)), "waiting a day after the last message");

  if (!credentials) return release(new Date(now + 15 * 60000), "company number not connected");

  try {
    const cloud = require("./whatsappCloudApiService");
    const result = await cloud.sendTemplateMessage(nudge.phone, template.name, catalog.LANGUAGE, catalog.sendComponents(imageUrl(template), nudge.name), credentials);
    return set({ status: "SENT", wamid: result?.messages?.[0]?.id || null, sentAt: new Date(), note: "" });
  } catch (error) {
    const message = String(error?.message || error).slice(0, 300);
    // The company number's own limits (super admin): wait, do not use up the tries.
    if (["DAILY_LIMIT", "MONTHLY_LIMIT", "NUMBER_BLOCKED", "ACCOUNT_SUSPENDED"].includes(error?.code)) {
      const wait = error.code === "DAILY_LIMIT" ? intoSendingHours(new Date(now + 12 * HOUR), settings) : new Date(now + 6 * HOUR);
      return release(wait, message);
    }
    // 132001: the template does not exist or is not approved in this language.
    if (String(error?.code) === "132001" || /template.*(not exist|does not exist|not approved|not found)/i.test(message)) {
      return set({ status: "FAILED", note: `template not approved yet: ${message}` });
    }
    if ((nudge.attempts || 0) < 3) return release(new Date(now + 30 * 60000), message, { failedTry: true });
    return set({ status: "FAILED", note: message });
  }
}

let running = false;
/** Sends what is due. Safe to run from several servers: each row is claimed before it is sent. */
async function processDue({ limit = 25, now = Date.now() } = {}) {
  if (running) return { busy: true };
  running = true;
  try {
    // A row left in SENDING by a crash may or may not have gone out; do not send it twice.
    await Nudge.updateMany({ status: "SENDING", updatedAt: { $lt: new Date(now - 10 * 60000) } }, { $set: { status: "FAILED", note: "interrupted while sending" } });
    const settings = await sender.getSettings({ fresh: true });
    const credentials = await sender.senderCredentials();
    let handled = 0;
    while (handled < limit) {
      const nudge = await Nudge.findOneAndUpdate(
        { status: "PENDING", dueAt: { $lte: new Date(now) } },
        { $set: { status: "SENDING" }, $inc: { attempts: 1 } },
        { sort: { dueAt: 1 }, new: true }
      ).lean();
      if (!nudge) break;
      handled += 1;
      try {
        await sendOne(nudge, settings, credentials, now);
      } catch (error) {
        log("send failed:", error?.message || error);
        await Nudge.updateOne({ _id: nudge._id }, { $set: { status: "FAILED", note: String(error?.message || error).slice(0, 300) } });
      }
    }
    return { handled };
  } finally {
    running = false;
  }
}

let timer = null;
function startNudgeSender(intervalMs = 60 * 1000) {
  if (timer) return timer;
  timer = setInterval(() => {
    processDue().catch((error) => log("loop failed:", error?.message || error));
  }, intervalMs);
  if (timer.unref) timer.unref();
  log(`sender loop every ${Math.round(intervalMs / 1000)}s`);
  return timer;
}

/** A reply to the company number: "Stop Offers" (or STOP…) opts the number out. */
async function onInbound({ phoneNumberId, from, text }) {
  try {
    if (!phoneNumberId || !from || !STOP_WORDS.test(String(text || ""))) return { ignored: true };
    if (String(phoneNumberId) !== (await sender.senderPhoneNumberId())) return { ignored: true };
    const phone = sender.phoneOf(from);
    if (!phone) return { ignored: true };
    await OptOut.updateOne({ phone }, { $set: { text: String(text).slice(0, 60) } }, { upsert: true });
    await Nudge.updateMany({ phone, status: "PENDING" }, { $set: { status: "CANCELLED", note: "asked to stop offers" } });
    log(`opt-out ${phone.slice(0, 4)}…${phone.slice(-2)}`);
    return { optedOut: true };
  } catch (error) {
    log("opt-out failed:", error?.message || error);
    return { failed: true };
  }
}

module.exports = {
  PRODUCTS,
  plan,
  signedUp,
  checkoutStarted,
  checkoutStartedById,
  googleAdsEnquiry,
  purchased,
  later,
  boughtSince,
  productsBought,
  dropReason,
  processDue,
  startNudgeSender,
  onInbound,
  intoSendingHours,
  inSendingHours,
  productFromPurpose,
  imageUrl,
  STOP_WORDS,
  Settings,
};
