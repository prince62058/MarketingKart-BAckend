// Admin side of the company WhatsApp messages: settings, the queue, template approval status at
// Meta, submitting templates for approval, and a test send. Used by the admin "WhatsApp Follow-ups"
// page (routes/whatsappNudgeAdminRoute.js).
const mongoose = require("mongoose");
const Nudge = require("../models/whatsappNudgeModel");
const { Settings, OptOut } = require("../models/whatsappNudgeSettingsModel");
const Account = require("../models/whatsappAccountModel");
const sender = require("./companyWhatsappSender");
const catalog = require("./whatsappNudgeCatalog");
const welcome = require("./whatsappWelcomeService");

const httpError = (status, message) => Object.assign(new Error(message), { status });
const KINDS = ["checkout", "day1", "day3", "crosssell"];
const mask = (phone) => (phone ? `${String(phone).slice(0, 4)}••••${String(phone).slice(-3)}` : "");

/** Welcome + follow-up templates in one list, with what the admin needs to show them. */
function allTemplates() {
  const base = sender.publicBase();
  const welcomes = Object.entries(welcome.PRODUCTS).map(([product, p]) => ({
    name: p.template, product, kind: "welcome", body: p.body, image: `${base}${p.image}`, cta: p.url,
  }));
  const nudges = catalog.TEMPLATES.map((t) => ({ name: t.name, product: t.product, kind: t.kind, body: t.body, image: `${base}${t.image}`, cta: t.cta }));
  return [...welcomes, ...nudges];
}

async function connectedNumbers() {
  const rows = await Account.find({ status: "CONNECTED", phoneNumberId: { $nin: [null, ""] } })
    .select("phoneNumberId verifiedName businessName phoneNumber wabaId qualityRating")
    .sort({ updatedAt: -1 })
    .limit(200)
    .lean();
  return rows.map((a) => ({
    phoneNumberId: a.phoneNumberId,
    name: a.verifiedName || a.businessName || "",
    phone: a.phoneNumber || "",
    quality: a.qualityRating || "",
  }));
}

function present(n) {
  return {
    id: String(n._id),
    phone: mask(n.phone),
    name: n.name || "",
    product: n.product,
    kind: n.kind,
    template: n.template,
    status: n.status,
    reason: n.reason || "",
    note: n.note || "",
    dueAt: n.dueAt,
    sentAt: n.sentAt,
    createdAt: n.createdAt,
  };
}

async function overview({ status } = {}) {
  const settings = await sender.getSettings({ fresh: true });
  const senderId = await sender.senderPhoneNumberId();
  const credentials = await sender.senderCredentials();
  const [byStatus, byKind, optOuts, recent, numbers] = await Promise.all([
    Nudge.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]),
    Nudge.aggregate([{ $match: { status: "SENT" } }, { $group: { _id: "$kind", n: { $sum: 1 } } }]),
    OptOut.countDocuments(),
    Nudge.find(status ? { status: String(status).toUpperCase() } : {}).sort({ updatedAt: -1 }).limit(100).lean(),
    connectedNumbers(),
  ]);
  return {
    settings: presentSettings(settings),
    sender: {
      phoneNumberId: senderId,
      connected: Boolean(credentials),
      fromEnv: !settings?.senderPhoneNumberId && Boolean(process.env.WELCOME_WHATSAPP_PHONE_NUMBER_ID),
      number: numbers.find((n) => n.phoneNumberId === senderId) || null,
    },
    callNumber: await sender.callNumber(),
    numbers,
    counts: Object.fromEntries(byStatus.map((r) => [r._id, r.n])),
    sentByKind: Object.fromEntries(byKind.map((r) => [r._id, r.n])),
    optOuts,
    recent: recent.map(present),
  };
}

function presentSettings(s) {
  return {
    enabled: s?.enabled !== false,
    welcomeEnabled: s?.welcomeEnabled !== false,
    senderPhoneNumberId: s?.senderPhoneNumberId || "",
    callNumber: s?.callNumber || "",
    quietStartHour: s?.quietStartHour ?? 10,
    quietEndHour: s?.quietEndHour ?? 20,
    minGapHours: s?.minGapHours ?? 20,
    journeys: Object.fromEntries(KINDS.map((k) => [k, { enabled: s?.journeys?.[k]?.enabled !== false, delayMinutes: s?.journeys?.[k]?.delayMinutes }])),
    updatedAt: s?.updatedAt || null,
  };
}

const int = (value, min, max, name) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `${name} must be a whole number from ${min} to ${max}.`);
  return n;
};

async function updateSettings(input = {}, adminId = null) {
  const set = {};
  if ("enabled" in input) set.enabled = Boolean(input.enabled);
  if ("welcomeEnabled" in input) set.welcomeEnabled = Boolean(input.welcomeEnabled);
  if ("senderPhoneNumberId" in input) {
    const id = String(input.senderPhoneNumberId || "").trim();
    if (id && !(await Account.exists({ phoneNumberId: id, status: "CONNECTED" }))) throw httpError(400, "Choose a connected WhatsApp number.");
    set.senderPhoneNumberId = id;
  }
  if ("callNumber" in input) {
    const raw = String(input.callNumber || "").trim();
    if (raw && !sender.normalizeCallNumber(raw)) throw httpError(400, "Enter the call number with country code, e.g. +91 91111 55016.");
    set.callNumber = raw ? sender.normalizeCallNumber(raw) : "";
  }
  if ("quietStartHour" in input) set.quietStartHour = int(input.quietStartHour, 0, 23, "Start hour");
  if ("quietEndHour" in input) set.quietEndHour = int(input.quietEndHour, 1, 24, "End hour");
  if ("minGapHours" in input) set.minGapHours = int(input.minGapHours, 1, 168, "Gap");
  for (const kind of KINDS) {
    const j = input.journeys?.[kind];
    if (!j) continue;
    if ("enabled" in j) set[`journeys.${kind}.enabled`] = Boolean(j.enabled);
    if ("delayMinutes" in j) set[`journeys.${kind}.delayMinutes`] = int(j.delayMinutes, 5, 60 * 24 * 30, "Delay");
  }
  const current = await sender.getSettings({ fresh: true });
  const start = set.quietStartHour ?? current.quietStartHour ?? 10;
  const end = set.quietEndHour ?? current.quietEndHour ?? 20;
  if (end <= start) throw httpError(400, "Sending hours must end after they start.");
  if (adminId && mongoose.isValidObjectId(adminId)) set.updatedBy = adminId;
  await Settings.updateOne({ key: "default" }, { $set: set }, { upsert: true });
  sender.clearCache();
  return presentSettings(await sender.getSettings({ fresh: true }));
}

async function requireSender() {
  const credentials = await sender.senderCredentials();
  if (!credentials) throw httpError(400, "Connect the company WhatsApp number in the WhatsApp panel, then choose it here as the sender.");
  return credentials;
}

/** Every template with its status at Meta (APPROVED, PENDING, REJECTED… or NOT_SUBMITTED). */
async function templates() {
  const list = allTemplates();
  const credentials = await sender.senderCredentials();
  let remote = [];
  let error = null;
  if (credentials) {
    try {
      const cloud = require("./whatsappCloudApiService");
      remote = await cloud.syncTemplatesFromMeta(credentials);
    } catch (e) {
      error = e.message;
    }
  }
  const byName = new Map(remote.map((t) => [t.name, t]));
  return {
    connected: Boolean(credentials),
    error,
    templates: list.map((t) => {
      const r = byName.get(t.name);
      return { ...t, status: credentials ? r?.status || "NOT_SUBMITTED" : "UNKNOWN", rejectedReason: r?.rejected_reason && r.rejected_reason !== "NONE" ? r.rejected_reason : "" };
    }),
  };
}

/** Submits templates that are not approved or waiting (all, or the names given). */
async function submit(names) {
  const credentials = await requireSender();
  const callNumber = await sender.callNumber();
  const wanted = Array.isArray(names) && names.length ? new Set(names.map(String)) : null;
  const current = await templates();
  const cloud = require("./whatsappCloudApiService");
  const results = [];
  for (const t of current.templates) {
    if (wanted && !wanted.has(t.name)) continue;
    if (["APPROVED", "PENDING", "IN_APPEAL", "PAUSED"].includes(t.status)) {
      results.push({ name: t.name, skipped: `already ${t.status.toLowerCase()}` });
      continue;
    }
    if (t.status === "REJECTED") {
      // A rejected template keeps its name; it has to be edited or deleted at Meta before resubmitting.
      results.push({ name: t.name, skipped: "rejected — edit it in WhatsApp Manager or delete it there, then submit again" });
      continue;
    }
    const components = t.kind === "welcome"
      ? welcome.templateComponents(t.product, { callNumber })
      : catalog.templateComponents(catalog.BY_NAME[t.name], { imageUrl: t.image, callNumber });
    try {
      const out = await cloud.uploadTemplateToMeta(
        { name: t.name, category: "MARKETING", language: catalog.LANGUAGE, components, allow_category_change: false },
        credentials
      );
      results.push({ name: t.name, submitted: true, status: out?.status || "PENDING" });
    } catch (e) {
      results.push({ name: t.name, error: e.message });
    }
  }
  return { results };
}

/** Sends one template now to a number the admin gives (their own), to see it on a phone. */
async function sendTest({ name, phone }) {
  const credentials = await requireSender();
  const to = sender.phoneOf(phone);
  if (!to) throw httpError(400, "Enter a valid mobile number.");
  const t = allTemplates().find((x) => x.name === name);
  if (!t) throw httpError(404, "Template not found.");
  const components = t.kind === "welcome" ? welcome.sendComponents(t.product, "there") : catalog.sendComponents(t.image, "there");
  const cloud = require("./whatsappCloudApiService");
  try {
    const result = await cloud.sendTemplateMessage(to, t.name, catalog.LANGUAGE, components, credentials);
    return { sent: true, wamid: result?.messages?.[0]?.id || null };
  } catch (e) {
    throw httpError(400, `WhatsApp did not send it: ${e.message}`);
  }
}

async function cancel(id) {
  if (!mongoose.isValidObjectId(id)) throw httpError(400, "Invalid id.");
  const r = await Nudge.updateOne({ _id: id, status: "PENDING" }, { $set: { status: "CANCELLED", note: "cancelled by admin" } });
  if (!r.modifiedCount) throw httpError(404, "Only a waiting message can be cancelled.");
  return { cancelled: true };
}

module.exports = { overview, updateSettings, templates, submit, sendTest, cancel, allTemplates };
