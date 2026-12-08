// Suggested replies, autoresponders and keyword chatbots: the panel/app API, the one-time move of
// records saved in a browser, and the runner the WhatsApp webhook calls for each customer message.
//
// One automated reply per customer message, chosen in this order:
//   1. a chatbot whose keyword / button / list row / form / ad / order matches,
//   2. a chatbot set to "first message" (the customer's very first message),
//   3. an autoresponder whose condition and hours allow it,
//   4. a "fallback" chatbot.
// When one of them replies, the paid AI bot stays quiet for that message (the webhook checks).
const Automation = require("../models/whatsappAutomationModel");
const AutomationSend = require("../models/whatsappAutomationSendModel");
const Account = require("../models/whatsappAccountModel");
const Template = require("../models/whatsappTemplateModel");
const Message = require("../models/whatsappMessageModel");
const session = require("./whatsappSessionMessage");
const { hasKeyword, matchKey } = require("./whatsappLinkService");

class AutomationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const KINDS = {
  "quick-replies": { kind: "quickReply", noun: "Suggested reply", feature: "quickReplies" },
  autoresponders: { kind: "autoresponder", noun: "Autoresponder", feature: "autoresponder" },
  chatbots: { kind: "chatbot", noun: "Chatbot", feature: "chatbot" },
};
const MATCHES = ["exact", "contains", "button", "list", "flow", "first", "fallback", "ctwa", "catalog"];
const KEYWORD_MATCHES = ["exact", "contains", "button", "list"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SOURCE = { autoresponder: "AUTORESPONDER", chatbot: "CHATBOT" };
const MAX_PER_KIND = 200;
// The same rule never answers the same chat twice within this many ms (button double taps, bot loops).
const TOO_SOON_MS = 5000;
// At most this many automated replies per chat per hour, whatever the rules say.
const HOURLY_CAP = 30;

const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ""));

function validTimezone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: String(tz) });
    return true;
  } catch (_) {
    return false;
  }
}

function cleanKeywords(list) {
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    const v = String(k || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 60);
    if (v && !out.includes(v)) out.push(v);
  }
  if (out.length > 30) throw new AutomationError(400, "Use at most 30 keywords.");
  return out;
}

function view(doc) {
  if (!doc) return doc;
  const o = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return { ...o, id: String(o._id), _id: String(o._id), templateId: o.templateId ? String(o.templateId) : "" };
}

async function ownApprovedTemplate(userId, templateId) {
  if (!isId(templateId)) throw new AutomationError(400, "Choose an approved template.");
  const t = await Template.findOne({ _id: templateId, createdBy: userId, disable: { $ne: true } }).select("status").lean();
  if (!t) throw new AutomationError(400, "Choose one of your approved templates.");
  if (t.status !== "APPROVED") throw new AutomationError(400, "That template is not approved by Meta yet.");
}

/** Checks one record from the panel or app; returns the fields to store. */
async function clean(userId, kind, body = {}) {
  const name = String(body.name || "").trim();
  if (!name) throw new AutomationError(400, "Please enter a name.");
  if (name.length > 80) throw new AutomationError(400, "A name can be at most 80 characters.");
  const out = { name, status: body.status !== false };
  const message = (m) => {
    try {
      return session.cleanMessage(m);
    } catch (e) {
      throw new AutomationError(400, e.message);
    }
  };
  if (kind === "quickReply") {
    out.mode = "free";
    out.message = message(body.message);
    return out;
  }
  out.mode = body.mode === "template" ? "template" : "free";
  if (out.mode === "template") {
    await ownApprovedTemplate(userId, body.templateId);
    out.templateId = body.templateId;
    out.message = null;
  } else {
    out.message = message(body.message);
    out.templateId = null;
  }
  if (kind === "autoresponder") {
    out.condition = ["first", "every", "after"].includes(body.condition) ? body.condition : "first";
    out.afterDays = Math.min(365, Math.max(1, Math.round(Number(body.afterDays) || 1)));
    out.restrict = body.restrict === true;
    out.days = DAYS.filter((d) => (Array.isArray(body.days) ? body.days : []).includes(d));
    out.from = isTime(body.from) ? body.from : "09:00";
    out.to = isTime(body.to) ? body.to : "18:00";
    out.timezone = validTimezone(body.timezone) && body.timezone ? String(body.timezone) : "Asia/Kolkata";
    if (out.restrict && !out.days.length) throw new AutomationError(400, "Please select at least one day");
    if (out.restrict && out.to <= out.from) throw new AutomationError(400, "End time must be after start time");
  }
  if (kind === "chatbot") {
    out.match = MATCHES.includes(body.match) ? body.match : "exact";
    out.keywords = KEYWORD_MATCHES.includes(out.match) ? cleanKeywords(body.keywords) : [];
    if (KEYWORD_MATCHES.includes(out.match) && !out.keywords.length) throw new AutomationError(400, "Add at least one keyword.");
  }
  return out;
}

function spec(path) {
  const s = KINDS[path];
  if (!s) throw new AutomationError(404, "Not found.");
  return s;
}

async function list(userId, path) {
  const { kind } = spec(path);
  const rows = await Automation.find({ userId, kind }).sort({ createdAt: -1 }).lean();
  return rows.map(view);
}

async function create(userId, path, body) {
  const { kind } = spec(path);
  if ((await Automation.countDocuments({ userId, kind })) >= MAX_PER_KIND) throw new AutomationError(400, `You can keep at most ${MAX_PER_KIND} of these.`);
  return view(await Automation.create({ userId, kind, ...(await clean(userId, kind, body)) }));
}

async function update(userId, path, id, body = {}) {
  const { kind } = spec(path);
  if (!isId(id)) throw new AutomationError(404, "Not found.");
  const current = await Automation.findOne({ _id: id, userId, kind }).lean();
  if (!current) throw new AutomationError(404, "Not found.");
  // A bare { status } switches it on or off without re-checking the rest.
  const keys = Object.keys(body);
  const patch = keys.length === 1 && keys[0] === "status"
    ? { status: body.status !== false }
    : await clean(userId, kind, { ...current, templateId: current.templateId ? String(current.templateId) : "", ...body });
  return view(await Automation.findOneAndUpdate({ _id: id, userId, kind }, { $set: patch }, { new: true }).lean());
}

async function remove(userId, path, id) {
  const { kind } = spec(path);
  const ids = (Array.isArray(id) ? id : [id]).filter(isId);
  if (!ids.length) throw new AutomationError(404, "Not found.");
  const r = await Automation.deleteMany({ _id: { $in: ids }, userId, kind });
  if (!r.deletedCount) throw new AutomationError(404, "Not found.");
  await AutomationSend.deleteMany({ ruleId: { $in: ids }, userId });
  return { deleted: r.deletedCount };
}

/**
 * Moves records that were saved in a browser. Each keeps its browser id (clientId) so a second
 * move never makes copies. Records that no longer pass the checks are reported, not stored.
 */
async function importMany(userId, path, rows) {
  const { kind } = spec(path);
  if (!Array.isArray(rows)) throw new AutomationError(400, "Send the records to move.");
  if (rows.length > MAX_PER_KIND) throw new AutomationError(400, `Move at most ${MAX_PER_KIND} at a time.`);
  const result = { imported: 0, skipped: 0, failed: [] };
  for (const row of rows) {
    const clientId = String(row?.id || row?.clientId || "").slice(0, 60);
    if (clientId && (await Automation.exists({ userId, kind, clientId }))) {
      result.skipped += 1;
      continue;
    }
    try {
      const fields = await clean(userId, kind, row || {});
      const createdAt = row?.createdAt && !Number.isNaN(Date.parse(row.createdAt)) ? new Date(row.createdAt) : undefined;
      await Automation.create({ userId, kind, ...fields, ...(clientId ? { clientId } : {}), ...(createdAt ? { createdAt } : {}) });
      result.imported += 1;
    } catch (e) {
      if (e.code === 11000) {
        result.skipped += 1;
        continue;
      }
      if (!(e instanceof AutomationError)) throw e;
      result.failed.push({ id: clientId, name: String(row?.name || ""), message: e.message });
    }
  }
  return result;
}

/** Sends a suggested reply, as built (buttons, media, ...), into one of your chats from the inbox. */
async function sendQuickReply(userId, id, conversationId, sentBy = null) {
  if (!isId(id)) throw new AutomationError(404, "Suggested reply not found.");
  if (!isId(conversationId)) throw new AutomationError(404, "Chat not found.");
  const rule = await Automation.findOne({ _id: id, userId, kind: "quickReply" }).lean();
  if (!rule) throw new AutomationError(404, "Suggested reply not found.");
  const businesses = (await require("../models/businessModel").find({ userId }).select("_id")).map((b) => b._id);
  const conversation = await require("../models/whatsappConversationModel").findOne({ _id: conversationId, businessId: { $in: businesses } });
  if (!conversation) throw new AutomationError(404, "Chat not found.");
  const account = await Account.findOne({ userId, phoneNumberId: conversation.phoneNumberId, status: "CONNECTED" });
  if (!account?.accessToken) throw new AutomationError(409, "This chat's WhatsApp number is not connected.");
  let sent;
  try {
    sent = await session.sendToConversation({ account, conversation, message: rule.message, source: "QUICK_REPLY" });
  } catch (e) {
    if (e.status) throw e;
    // 131047: the customer has not written in the last 24 hours, so only a template can go out.
    const msg = String(e.code) === "131047" ? "More than 24 hours since the customer's last message. Send a template instead." : e.message || "WhatsApp did not accept the message.";
    throw new AutomationError(502, msg);
  }
  await Automation.updateOne({ _id: rule._id }, { $inc: { sends: 1 }, $set: { lastSentAt: new Date() } });
  if (sentBy && sent.length) {
    await require("../models/whatsappMessageModel").updateMany({ _id: { $in: sent.map((m) => m._id) } }, { $set: { sentBy } });
  }
  return { messages: sent.map((m) => ({ _id: String(m._id), type: m.type, textBody: m.textBody, mediaUrl: m.mediaUrl || null, createdAt: m.createdAt })) };
}

/* ======================= Runner ======================= */

/** What kind of message the customer sent, from the raw webhook message. */
function describe(msg = {}, textBody = "", flowReply = null) {
  const t = msg.type;
  const i = msg.interactive || {};
  let kind = "other";
  let text = "";
  if (t === "text") { kind = "text"; text = msg.text?.body || textBody; }
  else if (t === "button") { kind = "button"; text = msg.button?.text || textBody; }
  else if (t === "interactive" && i.type === "button_reply") { kind = "button"; text = i.button_reply?.title || textBody; }
  else if (t === "interactive" && i.type === "list_reply") { kind = "list"; text = i.list_reply?.title || textBody; }
  else if (t === "interactive" && i.type === "nfm_reply") { kind = "flow"; text = flowReply?.text || ""; }
  else if (t === "order") kind = "order";
  else if (["image", "video", "document", "audio", "sticker"].includes(t)) kind = "media";
  return { kind, text: String(text || ""), ctwa: Boolean(msg.referral) };
}

function keywordHit(rule, event) {
  const key = matchKey(event.text);
  if (!key) return false;
  if (rule.match === "exact") return ["text", "button"].includes(event.kind) && rule.keywords.some((k) => matchKey(k) === key);
  if (rule.match === "contains") return ["text", "button"].includes(event.kind) && rule.keywords.some((k) => hasKeyword(event.text, k));
  if (rule.match === "button") return event.kind === "button" && rule.keywords.some((k) => matchKey(k) === key);
  if (rule.match === "list") return event.kind === "list" && rule.keywords.some((k) => matchKey(k) === key);
  return false;
}

/** Weekday and HH:mm right now in a time zone. */
function localNow(timezone, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone || "Asia/Kolkata", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return { day: get("weekday"), time: `${get("hour")}:${get("minute")}` };
}

function withinHours(rule, now = new Date()) {
  if (!rule.restrict) return true;
  const { day, time } = localNow(rule.timezone, now);
  return (rule.days || []).includes(day) && time >= rule.from && time < rule.to;
}

const byAge = (a, b) => new Date(a.createdAt) - new Date(b.createdAt);

/** Rules that could answer this message, best first (before the per-chat checks). */
function candidates(rules, event, { isFirst, now = new Date() } = {}) {
  const bots = rules.filter((r) => r.kind === "chatbot").sort(byAge);
  const specific = [
    ...bots.filter((r) => r.match === "exact" && keywordHit(r, event)),
    ...bots.filter((r) => ["button", "list"].includes(r.match) && keywordHit(r, event)),
    ...bots.filter((r) => r.match === "flow" && event.kind === "flow"),
    ...bots.filter((r) => r.match === "catalog" && event.kind === "order"),
    ...bots.filter((r) => r.match === "ctwa" && event.ctwa),
    ...bots.filter((r) => r.match === "contains" && keywordHit(r, event)),
  ];
  const first = isFirst ? bots.filter((r) => r.match === "first") : [];
  const responders = rules.filter((r) => r.kind === "autoresponder" && withinHours(r, now)).sort(byAge);
  const fallback = bots.filter((r) => r.match === "fallback");
  const seen = new Set();
  return [...specific, ...first, ...responders, ...fallback].filter((r) => (seen.has(String(r._id)) ? false : seen.add(String(r._id))));
}

/** Whether this rule may answer this chat now, given when it last did. */
function allowedBySends(rule, last, now = new Date()) {
  const lastAt = last?.lastAt ? new Date(last.lastAt).getTime() : 0;
  if (lastAt && now.getTime() - lastAt < TOO_SOON_MS) return false;
  if (rule.kind !== "autoresponder") return true;
  if (rule.condition === "first") return !lastAt;
  if (rule.condition === "after") return !lastAt || now.getTime() - lastAt >= rule.afterDays * 24 * 60 * 60 * 1000;
  return true;
}

async function featureOn(userId, feature) {
  try {
    await require("./whatsappControls").check(userId, feature);
    return true;
  } catch (_) {
    return false;
  }
}

async function sendRule(rule, { account, conversation }) {
  if (rule.mode === "template") {
    const template = await Template.findOne({ _id: rule.templateId, createdBy: rule.userId, disable: { $ne: true } }).lean();
    if (!template || template.status !== "APPROVED") return false;
    const name = conversation.customerName && conversation.customerName !== "Unknown" ? conversation.customerName : "";
    await require("./whatsappIntegrationService").sendTemplate({
      userId: rule.userId,
      template,
      to: conversation.customerPhone,
      variables: { 1: name || "Customer" },
      name,
      source: SOURCE[rule.kind],
      conversationId: conversation._id,
      businessId: conversation.businessId,
    });
    return true;
  }
  const sent = await session.sendToConversation({ account, conversation, message: rule.message, source: SOURCE[rule.kind] });
  return sent.length > 0;
}

/**
 * Called by the webhook for every customer message. Never throws.
 * Returns { replied, ruleId } — replied is true when an automation sent something.
 */
async function handleInbound({ userId, conversation, msg, textBody, flowReply } = {}, { now = new Date() } = {}) {
  try {
    if (!userId || !conversation?._id) return { replied: false };
    if (textBody && !flowReply && conversation.customerPhone) {
      // STOP / START: unsubscribe or subscribe again, with the owner's reply. Nothing else answers it.
      const opted = await require("./whatsappOptService").handleInbound({ userId, conversation, text: textBody });
      if (opted) return { replied: true, opted: opted.action };
      // Drip campaigns: a trigger word puts the customer on a drip, an exit word takes them off.
      // Runs even when a person has taken over the chat; it never throws.
      void require("./whatsappDripService").handleInbound({
        userId,
        phone: conversation.customerPhone,
        name: conversation.customerName,
        text: textBody,
      });
    }
    // The chat was handed to a person: automations stay out of it.
    if (conversation.isBotActive === false) return { replied: false };
    const rules = await Automation.find({ userId, kind: { $in: ["autoresponder", "chatbot"] }, status: true }).lean();
    if (!rules.length) return { replied: false };
    const account = await Account.findOne({ userId, phoneNumberId: conversation.phoneNumberId, status: "CONNECTED" });
    if (!account?.accessToken) return { replied: false };

    const event = describe(msg, textBody, flowReply);
    const inbound = await Message.countDocuments({ conversationId: conversation._id, direction: "INBOUND" });
    const list = candidates(rules, event, { isFirst: inbound <= 1, now });
    if (!list.length) return { replied: false };

    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const recent = await Message.countDocuments({ conversationId: conversation._id, direction: "OUTBOUND", source: { $in: Object.values(SOURCE) }, createdAt: { $gte: hourAgo } });
    if (recent >= HOURLY_CAP) return { replied: false };

    const on = {};
    for (const rule of list) {
      const feature = rule.kind === "chatbot" ? "chatbot" : "autoresponder";
      if (on[feature] === undefined) on[feature] = await featureOn(userId, feature);
      if (!on[feature]) continue;
      const last = await AutomationSend.findOne({ ruleId: rule._id, conversationId: conversation._id }).lean();
      if (!allowedBySends(rule, last, now)) continue;
      // Claim the send first so two webhook deliveries of the same burst cannot both reply.
      const claim = await AutomationSend.findOneAndUpdate(
        { ruleId: rule._id, conversationId: conversation._id, lastAt: last?.lastAt ?? null },
        { $set: { lastAt: now, userId }, $inc: { count: 1 } },
        { upsert: !last, new: true }
      ).catch((e) => (e.code === 11000 ? null : Promise.reject(e)));
      if (!claim) continue;
      let ok = false;
      try {
        ok = await sendRule(rule, { account, conversation });
      } catch (err) {
        console.error(`[WA automation] ${rule.kind} ${rule._id} send failed:`, err.message);
      }
      if (!ok) {
        // Give the claim back so the rule can try again on the next message.
        await AutomationSend.updateOne({ _id: claim._id }, { $set: { lastAt: last?.lastAt ?? null }, $inc: { count: -1 } }).catch(() => {});
        continue;
      }
      await Automation.updateOne({ _id: rule._id }, { $inc: { sends: 1 }, $set: { lastSentAt: now } }).catch(() => {});
      return { replied: true, ruleId: String(rule._id) };
    }
    return { replied: false };
  } catch (err) {
    console.error("[WA automation] handleInbound failed:", err?.message || err);
    return { replied: false };
  }
}

module.exports = {
  AutomationError,
  KINDS,
  clean,
  list,
  create,
  update,
  remove,
  importMany,
  sendQuickReply,
  describe,
  candidates,
  withinHours,
  allowedBySends,
  localNow,
  handleInbound,
};
