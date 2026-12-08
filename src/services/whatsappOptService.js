// Opt-out and opt-in by keyword. A customer who sends STOP (or the owner's own words) is marked
// unsubscribed: campaigns, reminders and drips leave them out from then on. START brings them back.
// Each gets the owner's reply message. It works even when a person has taken over the chat.
const Settings = require("../models/whatsappOptSettingsModel");
const Contact = require("../models/whatsappContactModel");
const Account = require("../models/whatsappAccountModel");
const { normalizePhone } = require("./whatsappContactService");

class OptError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const DEFAULTS = Object.freeze({
  unsubOn: true,
  unsubKeywords: ["stop", "unsubscribe", "opt out"],
  unsubMessage: "You have opted out and will not get our offers on WhatsApp any more.\n\nReply START whenever you want them again.",
  subOn: true,
  subKeywords: ["start", "allow", "subscribe"],
  subMessage: "Welcome back! You will get our updates on WhatsApp again.",
});

/** How a message is compared with a keyword: lower case, single spaces, no punctuation at the ends. */
function keyOf(text) {
  return String(text || "").toLowerCase().replace(/\s+/g, " ").trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function cleanWords(list, label) {
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    const v = keyOf(k).slice(0, 40);
    if (v && !out.includes(v)) out.push(v);
  }
  if (out.length > 20) throw new OptError(400, `Use at most 20 ${label} keywords.`);
  return out;
}

function view(doc) {
  const o = doc ? (typeof doc.toObject === "function" ? doc.toObject() : doc) : {};
  const pick = (k) => (o[k] === undefined || o[k] === null ? DEFAULTS[k] : o[k]);
  return {
    unsubOn: pick("unsubOn"),
    unsubKeywords: pick("unsubKeywords"),
    unsubMessage: pick("unsubMessage"),
    subOn: pick("subOn"),
    subKeywords: pick("subKeywords"),
    subMessage: pick("subMessage"),
  };
}

async function get(userId) {
  return view(await Settings.findOne({ userId }).lean());
}

async function save(userId, body = {}) {
  const current = await get(userId);
  const next = { ...current };
  for (const k of ["unsubOn", "subOn"]) if (typeof body[k] === "boolean") next[k] = body[k];
  if (body.unsubKeywords !== undefined) next.unsubKeywords = cleanWords(body.unsubKeywords, "unsubscribe");
  if (body.subKeywords !== undefined) next.subKeywords = cleanWords(body.subKeywords, "subscribe");
  for (const k of ["unsubMessage", "subMessage"]) {
    if (body[k] !== undefined) next[k] = String(body[k] || "").trim().slice(0, 1000);
  }
  if (next.unsubOn && !next.unsubKeywords.length) throw new OptError(400, "Add at least one unsubscribe keyword, or turn unsubscribe off.");
  if (next.subOn && !next.subKeywords.length) throw new OptError(400, "Add at least one subscribe keyword, or turn subscribe off.");
  const clash = next.unsubKeywords.find((k) => next.subKeywords.includes(k));
  if (clash) throw new OptError(400, `"${clash}" cannot both unsubscribe and subscribe.`);
  await Settings.updateOne({ userId }, { $set: next }, { upsert: true });
  return next;
}

/**
 * Called for each customer text. Returns { action: "unsub" | "sub" } when the message was an
 * opt-out or opt-in keyword (handled, reply sent), otherwise null. Never throws.
 */
async function handleInbound({ userId, conversation, text } = {}) {
  try {
    const key = keyOf(text);
    if (!userId || !key || key.length > 40 || !conversation?.customerPhone) return null;
    const s = await get(userId);
    let action = null;
    if (s.unsubOn && s.unsubKeywords.includes(key)) action = "unsub";
    else if (s.subOn && s.subKeywords.includes(key)) action = "sub";
    if (!action) return null;
    const phone = normalizePhone(conversation.customerPhone);
    if (!phone) return null;
    const name = conversation.customerName && conversation.customerName !== "Unknown" ? String(conversation.customerName).slice(0, 120) : "";
    await Contact.updateOne(
      { userId, phone },
      { $set: { subscribed: action === "sub" }, $setOnInsert: { name, source: "Organic", custom: {} } },
      { upsert: true }
    ).catch((e) => (e.code === 11000 ? Contact.updateOne({ userId, phone }, { $set: { subscribed: action === "sub" } }) : Promise.reject(e)));
    if (action === "unsub") {
      await require("../models/whatsappDripEnrollmentModel").updateMany(
        { userId, phone, status: "active" },
        { $set: { status: "exited", nextAt: null, lockedUntil: null, lastError: "Contact opted out", finishedAt: new Date() } }
      );
    }
    const reply = action === "unsub" ? s.unsubMessage : s.subMessage;
    if (reply) {
      const account = await Account.findOne({ userId, phoneNumberId: conversation.phoneNumberId, status: "CONNECTED" });
      if (account?.accessToken) {
        await require("./whatsappSessionMessage")
          .sendToConversation({ account, conversation, message: { type: "text", text: reply }, source: action === "unsub" ? "OPT_OUT" : "OPT_IN" })
          .catch((e) => console.error("[WA opt] reply failed:", e.message));
      }
    }
    return { action };
  } catch (err) {
    console.error("[WA opt] failed:", err?.message || err);
    return null;
  }
}

/** The phones in `phones` (normalised) that opted out of this account's messages. */
async function optedOut(userId, phones) {
  const list = [...new Set(phones.map(normalizePhone).filter(Boolean))];
  if (!list.length) return new Set();
  const rows = await Contact.find({ userId, subscribed: false, phone: { $in: list } }).select("phone").lean();
  return new Set(rows.map((r) => r.phone));
}

module.exports = { OptError, DEFAULTS, keyOf, get, save, handleInbound, optedOut };
