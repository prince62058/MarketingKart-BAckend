// Tools of the WhatsApp AI Assistant. Every tool reads only the signed-in owner's own data.
//
// Read tools answer questions (account, templates, campaigns, audiences, leads, message numbers).
// Propose tools never change anything: they check what the AI drafted and turn it into a card that
// the owner reviews and confirms in the panel or the app, which then calls the normal endpoint.
const mongoose = require("mongoose");
const User = require("../../models/userModel");
const Account = require("../../models/whatsappAccountModel");
const Template = require("../../models/whatsappTemplateModel");
const Contact = require("../../models/whatsappContactModel");
const Group = require("../../models/whatsappContactGroupModel");
const Label = require("../../models/whatsappLabelModel");
const Field = require("../../models/whatsappContactFieldModel");
const Message = require("../../models/whatsappMessageModel");
const Subscription = require("../../models/whatsappSubscriptionModel");
const BotConfig = require("../../models/whatsappChatbotConfigModel");
const campaigns = require("../../services/whatsappCampaignService");
const chatbotAccess = require("../../services/whatsappChatbotAccess");

class ToolError extends Error {}

const clip = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const intIn = (value, min, max, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const pct = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "0%");

/* ------------------------------------------------------------------ definitions */
const TOOLS = [
  {
    name: "get_account_overview",
    description:
      "The owner's WhatsApp account at a glance: connected number and its quality, wallet balance, WhatsApp plan, AI chatbot status, and counts of contacts, groups, labels, templates and campaigns with overall delivery numbers. Call this first for general questions.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_templates",
    description: "The owner's message templates with status (APPROVED, PENDING, REJECTED…), category, language, text and buttons. Only APPROVED templates can be used in campaigns.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["APPROVED", "PENDING", "REJECTED", "PAUSED", "DISABLED", "ANY"] },
        search: { type: "string", description: "Part of the template name." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_campaigns",
    description: "The owner's latest WhatsApp campaigns (newest first, up to 20) with status, template and sent / delivered / read / failed numbers.",
    input_schema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["SCHEDULED", "QUEUED", "RUNNING", "COMPLETED", "FAILED", "PAUSED", "ANY"] },
        search: { type: "string", description: "Part of the campaign name." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_campaign_report",
    description: "One campaign in detail: delivery and read numbers and rates, and the most common reasons messages failed.",
    input_schema: {
      type: "object",
      properties: { campaignId: { type: "string" } },
      required: ["campaignId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_audiences",
    description: "Who the owner can message: total and subscribed contacts, contact groups with how many contacts each has, labels, and custom contact fields.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "find_leads",
    description: "Customers the AI chatbot marked as leads (hot = ready to buy, warm = interested), with what they need and their city, newest first.",
    input_schema: {
      type: "object",
      properties: {
        intent: { type: "string", enum: ["hot", "warm", "any"] },
        days: { type: "integer", description: "Look back this many days (1 to 90). Default 30." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_message_stats",
    description: "Messages on the owner's number over the last N days: sent, delivered, read, failed and received, with the busiest hours customers reply in (IST).",
    input_schema: {
      type: "object",
      properties: { days: { type: "integer", description: "1 to 90. Default 30." } },
      additionalProperties: false,
    },
  },
  {
    name: "propose_template",
    description:
      "Draft a new WhatsApp message template for the owner to review. It is NOT submitted: the owner sees a card and taps Submit to send it to Meta for approval. Use {{1}}, {{2}}… for variables (for example {{1}} for the customer's name) and give one example value per variable.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Lowercase letters, digits and underscores, e.g. diwali_offer_2026." },
        category: { type: "string", enum: ["MARKETING", "UTILITY"] },
        language: { type: "string", description: "Meta language code, e.g. en, en_US, hi." },
        header: { type: "string", description: "Optional bold first line, up to 60 characters, plain text: no variables, emojis or formatting." },
        body: { type: "string", description: "The message, up to 1024 characters." },
        footer: { type: "string", description: "Optional small last line, up to 60 characters." },
        examples: { type: "array", items: { type: "string" }, description: "One example value for each {{n}} in the body, in order." },
        buttons: {
          type: "array",
          description: "Up to 3 buttons.",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["QUICK_REPLY", "URL", "PHONE_NUMBER"] },
              text: { type: "string", description: "Up to 25 characters." },
              url: { type: "string" },
              phone: { type: "string", description: "With country code, digits only, e.g. 919876543210." },
            },
            required: ["type", "text"],
            additionalProperties: false,
          },
        },
      },
      required: ["name", "category", "language", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_agent_knowledge",
    description:
      "Suggest facts or FAQs to add to the owner's AI chatbot (the agent that answers customers). Nothing changes until the owner confirms the card. Use only facts the owner told you.",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Facts to add to the chatbot's knowledge, up to 4000 characters." },
        faqs: {
          type: "array",
          items: {
            type: "object",
            properties: { question: { type: "string" }, answer: { type: "string" } },
            required: ["question", "answer"],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
];

/* ------------------------------------------------------------------ read tools */
async function connectedAccount(userId) {
  return Account.findOne({ userId, status: "CONNECTED" })
    .select("phoneNumber verifiedName businessName qualityRating messagingLimit phoneNumberId wabaId status")
    .lean();
}

async function accountOverview({ userId }) {
  const [account, user, sub, chatbotSub, config, contacts, subscribed, groups, labels, templateRows, stats] = await Promise.all([
    Account.findOne({ userId }).select("phoneNumber verifiedName businessName qualityRating messagingLimit status wabaId").lean(),
    User.findById(userId).select("whatsappWallet name").lean(),
    Subscription.findOne({ userId, status: "ACTIVE" }).populate("planId", "title").sort({ createdAt: -1 }).lean(),
    chatbotAccess.findActive(userId),
    BotConfig.findOne({ userId }).select("enabled sales knowledge knowledgeSources faqs").lean(),
    Contact.countDocuments({ userId }),
    Contact.countDocuments({ userId, subscribed: { $ne: false } }),
    Group.countDocuments({ userId }),
    Label.countDocuments({ userId }),
    Template.aggregate([{ $match: { createdBy: new mongoose.Types.ObjectId(String(userId)), disable: false } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    campaigns.getOverallStats({ createdBy: userId }).catch(() => null),
  ]);
  const access = await chatbotAccess.presentAccess(chatbotSub);
  return {
    whatsappNumber: account
      ? { number: account.phoneNumber, name: account.verifiedName || account.businessName, status: account.status, quality: account.qualityRating || null, messagingLimit: account.messagingLimit || null }
      : { status: "NOT_CONNECTED" },
    walletBalanceRupees: Math.round((user?.whatsappWallet || 0) * 100) / 100,
    whatsappPlan: sub ? { title: sub.planId?.title || "Plan", endsOn: day(sub.endDate) } : null,
    aiChatbot: {
      on: Boolean(config?.enabled && access.active),
      planActive: Boolean(access.active),
      repliesLeft: access.active ? access.repliesLeft : 0,
      goal: config?.sales?.goal || "leads",
      knowledgeCharacters: (config?.knowledge || "").length,
      websitePages: (config?.knowledgeSources || []).length,
      faqs: (config?.faqs || []).length,
    },
    contacts: { total: contacts, subscribed, groups, labels },
    templates: Object.fromEntries(templateRows.map((r) => [r._id || "UNKNOWN", r.n])),
    campaigns: stats
      ? {
          total: stats.totalCampaigns,
          sent: stats.totalSent ?? stats.sent,
          delivered: stats.totalDelivered ?? stats.delivered,
          read: stats.totalRead ?? stats.read,
          failed: stats.totalFailed ?? stats.failed,
        }
      : null,
  };
}

async function listTemplates({ userId }, input = {}) {
  const account = await connectedAccount(userId);
  const query = { disable: false, createdBy: userId };
  if (account?.wabaId) query.wabaId = String(account.wabaId);
  if (input.status && input.status !== "ANY") query.status = input.status;
  if (input.search) query.name = { $regex: require("../../helpers/escapeRegex")(clip(input.search, 60)), $options: "i" };
  const rows = await Template.find(query)
    .select("name category language status rejectedReason bodyText headerType headerText footerText buttons templateType updatedAt")
    .sort({ updatedAt: -1 })
    .limit(25)
    .lean();
  return {
    count: rows.length,
    templates: rows.map((t) => ({
      id: String(t._id),
      name: t.name,
      category: t.category,
      language: t.language,
      status: t.status,
      rejectedReason: t.status === "REJECTED" ? clip(t.rejectedReason, 200) || null : undefined,
      type: t.templateType || "DEFAULT",
      header: t.headerType && t.headerType !== "NONE" ? (t.headerType === "TEXT" ? clip(t.headerText, 80) : t.headerType) : null,
      body: clip(t.bodyText, 400),
      variables: (String(t.bodyText || "").match(/\{\{[^}]+\}\}/g) || []).length,
      footer: clip(t.footerText, 80) || null,
      buttons: (t.buttons || []).map((b) => `${b.type}: ${clip(b.text || b.url || "", 40)}`),
    })),
  };
}

async function listCampaigns({ userId }, input = {}) {
  const result = await campaigns.getAllCampaigns({
    page: 1,
    status: input.status && input.status !== "ANY" ? input.status : "",
    createdBy: userId,
    search: clip(input.search || "", 60),
  });
  return {
    total: result.total,
    campaigns: (result.data || []).map((c) => ({
      id: String(c._id),
      name: c.name,
      status: c.status,
      template: c.templateName,
      created: day(c.createdAt),
      scheduledFor: c.scheduledAt ? new Date(c.scheduledAt).toISOString() : null,
      targeted: c.totalTargeted,
      sent: c.totalSent,
      delivered: c.totalDelivered,
      read: c.totalRead,
      failed: c.totalFailed,
      deliveryRate: c.deliveryRate,
      readRate: c.readRate,
    })),
  };
}

async function campaignReport({ userId }, input = {}) {
  const id = String(input.campaignId || "");
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ToolError("That is not a campaign id. Use list_campaigns to find it.");
  const report = await campaigns.getCampaignReport(id, 1, { createdBy: userId });
  if (!report) throw new ToolError("No campaign with that id on this account.");
  const reasons = await Message.aggregate([
    { $match: { campaignId: new mongoose.Types.ObjectId(id), status: "FAILED" } },
    { $group: { _id: { code: "$errorCode", message: "$errorMessage" }, n: { $sum: 1 } } },
    { $sort: { n: -1 } },
    { $limit: 5 },
  ]);
  const c = report.campaign;
  return {
    id,
    name: c.name,
    status: c.status,
    template: c.templateId?.name || null,
    created: day(c.createdAt),
    scheduledFor: c.scheduledAt ? new Date(c.scheduledAt).toISOString() : null,
    stats: {
      contacts: report.stats.total,
      sent: report.stats.sent,
      delivered: report.stats.delivered,
      read: report.stats.read,
      failed: report.stats.failed,
      deliveryRate: report.stats.deliveryRate,
      readRate: report.stats.readRate,
    },
    failureReasons: reasons.map((r) => ({ code: r._id.code || null, reason: clip(r._id.message, 160) || "Unknown", count: r.n })),
  };
}

async function listAudiences({ userId }) {
  const owner = new mongoose.Types.ObjectId(String(userId));
  const [total, subscribed, groups, perGroup, labels, fields] = await Promise.all([
    Contact.countDocuments({ userId }),
    Contact.countDocuments({ userId, subscribed: { $ne: false } }),
    Group.find({ userId }).select("name").sort({ createdAt: -1 }).limit(50).lean(),
    Contact.aggregate([{ $match: { userId: owner } }, { $unwind: "$groups" }, { $group: { _id: "$groups", n: { $sum: 1 } } }]),
    Label.find({ userId }).select("name").limit(50).lean(),
    Field.find({ userId }).select("name key type").limit(50).lean(),
  ]);
  const counts = new Map(perGroup.map((g) => [String(g._id), g.n]));
  return {
    contacts: { total, subscribed, unsubscribed: total - subscribed },
    groups: groups.map((g) => ({ id: String(g._id), name: g.name, contacts: counts.get(String(g._id)) || 0 })),
    labels: labels.map((l) => l.name),
    customFields: fields.map((f) => ({ name: f.name, key: f.key, type: f.type })),
  };
}

async function findLeads({ userId }, input = {}) {
  const days = intIn(input.days, 1, 90, 30);
  const intents = input.intent === "hot" ? ["hot"] : input.intent === "warm" ? ["warm"] : ["hot", "warm"];
  const since = new Date(Date.now() - days * 86400000);
  const rows = await Contact.find({ userId, "custom.ai_intent": { $in: intents }, updatedAt: { $gte: since } })
    .select("name phone custom updatedAt")
    .sort({ updatedAt: -1 })
    .limit(25)
    .lean();
  return {
    days,
    count: rows.length,
    leads: rows.map((c) => ({
      name: c.name || null,
      phone: c.phone,
      intent: c.custom?.ai_intent,
      needs: clip(c.custom?.ai_requirement, 160) || null,
      city: clip(c.custom?.ai_city, 60) || null,
      budget: clip(c.custom?.ai_budget, 60) || null,
      lastSeen: day(c.updatedAt),
    })),
  };
}

async function messageStats({ userId }, input = {}) {
  const days = intIn(input.days, 1, 90, 30);
  const account = await connectedAccount(userId);
  if (!account?.phoneNumberId) return { days, connected: false, note: "No WhatsApp number is connected." };
  const since = new Date(Date.now() - days * 86400000);
  const match = { phoneNumberId: String(account.phoneNumberId), createdAt: { $gte: since } };
  const [byStatus, inbound, hours] = await Promise.all([
    Message.aggregate([{ $match: { ...match, direction: "OUTBOUND" } }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    Message.countDocuments({ ...match, direction: "INBOUND" }),
    Message.aggregate([
      { $match: { ...match, direction: "INBOUND" } },
      { $group: { _id: { $hour: { date: "$createdAt", timezone: "Asia/Kolkata" } }, n: { $sum: 1 } } },
      { $sort: { n: -1 } },
      { $limit: 4 },
    ]),
  ]);
  const count = Object.fromEntries(byStatus.map((r) => [r._id, r.n]));
  const failed = count.FAILED || 0;
  const read = count.READ || 0;
  const delivered = (count.DELIVERED || 0) + read;
  const sent = (count.SENT || 0) + delivered + failed + (count.QUEUED || 0) + (count.PENDING || 0);
  return {
    days,
    sent,
    delivered,
    read,
    failed,
    received: inbound,
    deliveryRate: pct(delivered, sent),
    readRate: pct(read, delivered),
    busiestReplyHoursIST: hours.map((h) => ({ hour: `${String(h._id).padStart(2, "0")}:00`, replies: h.n })),
  };
}

/* ------------------------------------------------------------------ propose tools */
const slug = (name) =>
  String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);

function proposeTemplate(ctx, input = {}) {
  const name = slug(input.name);
  if (!name) throw new ToolError("Give the template a name of letters, digits and underscores.");
  const category = input.category === "UTILITY" ? "UTILITY" : "MARKETING";
  const language = /^[a-z]{2,3}(_[A-Z]{2})?$/.test(String(input.language || "")) ? input.language : "en";
  const body = String(input.body || "").trim();
  if (!body) throw new ToolError("The template needs a body.");
  if (body.length > 1024) throw new ToolError(`The body is ${body.length} characters; WhatsApp allows 1024.`);
  const vars = [...new Set((body.match(/\{\{\s*(\d+)\s*\}\}/g) || []).map((v) => Number(v.replace(/\D/g, ""))))].sort((a, b) => a - b);
  if (/\{\{\s*[^}\d\s][^}]*\}\}/.test(body)) throw new ToolError("Use numbered variables like {{1}}, not names.");
  if (vars.some((n, i) => n !== i + 1)) throw new ToolError("Variables must be numbered {{1}}, {{2}}… with none skipped.");
  if (/^\s*\{\{\d+\}\}|\{\{\d+\}\}\s*$/.test(body)) throw new ToolError("WhatsApp rejects a body that starts or ends with a variable; add words around it.");
  const examples = (Array.isArray(input.examples) ? input.examples : []).map((e) => clip(e, 60)).filter(Boolean);
  if (examples.length < vars.length) throw new ToolError(`Give ${vars.length} example value(s), one for each variable.`);
  const header = clip(input.header, 60);
  if (/\{\{/.test(header)) throw new ToolError("Keep the header free of variables.");
  if (/\p{Extended_Pictographic}|[*_~`]/u.test(header)) throw new ToolError("WhatsApp does not allow emojis or *formatting* in a header; use plain words there (emojis are fine in the body).");
  const footer = clip(input.footer, 60);
  const buttons = [];
  for (const b of (Array.isArray(input.buttons) ? input.buttons : []).slice(0, 3)) {
    const text = clip(b.text, 25);
    if (!text) continue;
    if (b.type === "URL") {
      if (!/^https:\/\/[^\s]+$/i.test(String(b.url || ""))) throw new ToolError(`The "${text}" button needs a full https:// link.`);
      buttons.push({ type: "URL", text, url: String(b.url).trim() });
    } else if (b.type === "PHONE_NUMBER") {
      const phone = String(b.phone || "").replace(/\D/g, "");
      if (phone.length < 10) throw new ToolError(`The "${text}" button needs a phone number with country code.`);
      buttons.push({ type: "PHONE_NUMBER", text, phoneNumber: phone });
    } else {
      buttons.push({ type: "QUICK_REPLY", text });
    }
  }
  const payload = {
    name,
    category,
    language,
    templateType: "DEFAULT",
    parameterFormat: "POSITIONAL",
    headerType: header ? "TEXT" : "NONE",
    headerText: header || undefined,
    bodyText: body,
    footerText: footer || undefined,
    buttons,
    exampleBodyValues: examples.slice(0, vars.length),
  };
  const card = {
    kind: "create_template",
    title: `New template: ${name}`,
    summary: `${category === "MARKETING" ? "Marketing" : "Utility"} · ${language}${vars.length ? ` · ${vars.length} variable${vars.length === 1 ? "" : "s"}` : ""}`,
    preview: { header: header || null, body, footer: footer || null, buttons: buttons.map((b) => b.text), examples: examples.slice(0, vars.length) },
    payload,
  };
  return { card, result: "Shown to the owner as a card. Nothing is submitted until they tap Submit; Meta then reviews it (usually minutes, up to 24 hours)." };
}

function proposeAgentKnowledge(ctx, input = {}) {
  const text = String(input.text || "").trim().slice(0, 4000);
  const faqs = (Array.isArray(input.faqs) ? input.faqs : [])
    .map((f) => ({ question: clip(f.question, 300), answer: String(f.answer || "").trim().slice(0, 1000) }))
    .filter((f) => f.question && f.answer)
    .slice(0, 10);
  if (!text && !faqs.length) throw new ToolError("Give some facts or FAQs to add.");
  const card = {
    kind: "add_agent_knowledge",
    title: "Add to your AI chatbot",
    summary: [text ? `${text.length.toLocaleString("en-IN")} characters of facts` : "", faqs.length ? `${faqs.length} FAQ${faqs.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "),
    preview: { text, faqs },
    payload: { text, faqs },
  };
  return { card, result: "Shown to the owner as a card. Nothing changes until they tap Add." };
}

/* ------------------------------------------------------------------ dispatch */
const READ = {
  get_account_overview: accountOverview,
  list_templates: listTemplates,
  list_campaigns: listCampaigns,
  get_campaign_report: campaignReport,
  list_audiences: listAudiences,
  find_leads: findLeads,
  get_message_stats: messageStats,
};
const PROPOSE = {
  propose_template: proposeTemplate,
  propose_agent_knowledge: proposeAgentKnowledge,
};

/**
 * Runs one tool for this owner. Returns { result, card? }: result goes back to the AI, a card goes to
 * the owner. Throws ToolError for a problem the AI can fix by trying again differently.
 */
async function run(name, input, ctx) {
  if (READ[name]) return { result: await READ[name](ctx, input || {}) };
  if (PROPOSE[name]) return PROPOSE[name](ctx, input || {});
  throw new ToolError(`There is no tool called ${name}.`);
}

module.exports = { TOOLS, run, ToolError, slug };
