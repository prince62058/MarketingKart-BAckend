const mongoose = require("mongoose");
const whatsappChatbotConfigModel = require("../models/whatsappChatbotConfigModel");
const whatsappAccountModel = require("../models/whatsappAccountModel");
const businessModel = require("../models/businessModel");
const User = require("../models/userModel");
const WhatsAppSubscription = require("../models/whatsappSubscriptionModel");
const WhatsAppTransaction = require("../models/whatsappTransactionModel");
const ChatbotPlan = require("../models/whatsappChatbotPlanModel");
const ChatbotSubscription = require("../models/whatsappChatbotSubscriptionModel");
const chatbotAccess = require("../services/whatsappChatbotAccess");
const { whatsappPlanInvoice } = require("../services/serviceInvoiceService");
const { assertPlanEarns } = require("../services/whatsappChatbotPlanCatalog");
const salesAgent = require("../services/whatsappSalesAgent");
const { readWebsite } = require("../modules/adsAgent/adsAgent.website");
const ai = require("../services/ai/aiGateway");

const isAdminUser = (user) => user?.userType === "ADMIN" || user?.role === "ADMIN" || user?.userType === "STAFF";

const DEFAULT_HANDOFF = whatsappChatbotConfigModel.DEFAULT_HANDOFF || [
  "human",
  "agent",
  "talk to person",
  "speak to someone",
  "talk to human",
  "customer care",
  "insan",
  "agent se baat",
];

const sanitizeFaqs = (faqs) => {
  if (!Array.isArray(faqs)) return [];
  return faqs
    .slice(0, 50)
    .map((f) => ({
      question: String(f?.question || "").trim().slice(0, 300),
      answer: String(f?.answer || "").trim().slice(0, 2000),
      keywords: Array.isArray(f?.keywords)
        ? f.keywords.map((k) => String(k || "").trim().toLowerCase()).filter(Boolean).slice(0, 20)
        : [],
    }))
    .filter((f) => f.question && f.answer);
};

const sanitizeKeywords = (keywords) => {
  if (!Array.isArray(keywords)) return [...DEFAULT_HANDOFF];
  const cleaned = keywords
    .map((k) => String(k || "").trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 40);
  return cleaned.length ? cleaned : [...DEFAULT_HANDOFF];
};

const toPublic = (doc) => {
  const obj = doc.toObject ? doc.toObject() : { ...doc };
  return {
    _id: String(obj._id),
    userId: String(obj.userId),
    businessId: obj.businessId ? String(obj.businessId) : null,
    enabled: obj.enabled === true,
    businessName: obj.businessName || "",
    greeting: obj.greeting || "",
    fallbackMessage: obj.fallbackMessage || "",
    faqs: Array.isArray(obj.faqs) ? obj.faqs : [],
    handoffKeywords: Array.isArray(obj.handoffKeywords) && obj.handoffKeywords.length
      ? obj.handoffKeywords
      : [...DEFAULT_HANDOFF],
    systemPrompt: obj.systemPrompt || "",
    knowledge: obj.knowledge || "",
    knowledgeSources: (obj.knowledgeSources || []).map((p) => ({
      _id: String(p._id),
      url: p.url,
      title: p.title || "",
      characters: String(p.text || "").length,
      importedAt: p.importedAt,
    })),
    sales: {
      goal: obj.sales?.goal || "leads",
      collect: Array.isArray(obj.sales?.collect) ? obj.sales.collect : ["name", "requirement"],
      handoffHotLeads: obj.sales?.handoffHotLeads !== false,
      notifyLeads: obj.sales?.notifyLeads !== false,
      reportLeadsToMeta: obj.sales?.reportLeadsToMeta === true,
    },
    updatedAt: obj.updatedAt,
    createdAt: obj.createdAt,
  };
};

const LEAD_FIELDS = whatsappChatbotConfigModel.LEAD_FIELDS;

/** Checks the Sales Agent settings from a PUT body; only the keys sent are changed. */
function cleanSales(body, current = {}) {
  const sales = {
    goal: current.goal || "leads",
    collect: Array.isArray(current.collect) ? current.collect : ["name", "requirement"],
    handoffHotLeads: current.handoffHotLeads !== false,
    notifyLeads: current.notifyLeads !== false,
    reportLeadsToMeta: current.reportLeadsToMeta === true,
  };
  if (body.goal !== undefined) {
    if (!["answer", "leads", "sell"].includes(body.goal)) throw Object.assign(new Error("Choose what the agent should do: answer, leads or sell."), { status: 400 });
    sales.goal = body.goal;
  }
  if (body.collect !== undefined) {
    if (!Array.isArray(body.collect) || body.collect.some((f) => !LEAD_FIELDS.includes(f))) {
      throw Object.assign(new Error(`Details to collect can be: ${LEAD_FIELDS.join(", ")}.`), { status: 400 });
    }
    sales.collect = LEAD_FIELDS.filter((f) => body.collect.includes(f));
  }
  if (typeof body.handoffHotLeads === "boolean") sales.handoffHotLeads = body.handoffHotLeads;
  if (typeof body.notifyLeads === "boolean") sales.notifyLeads = body.notifyLeads;
  if (typeof body.reportLeadsToMeta === "boolean") sales.reportLeadsToMeta = body.reportLeadsToMeta;
  return sales;
}

// Paid AI calls from the settings screens: keep one customer from running them in a loop.
const hits = new Map();
function allow(kind, userId, perHour) {
  const key = `${kind}:${userId}`;
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((at) => now - at < 60 * 60 * 1000);
  if (recent.length >= perHour) return false;
  recent.push(now);
  hits.set(key, recent);
  return true;
}

async function configFor(userId) {
  let config = await whatsappChatbotConfigModel.findOne({ userId });
  if (!config) {
    const account = await whatsappAccountModel.findOne({ userId, status: "CONNECTED" });
    const business = await businessModel.findOne({ userId }).select("_id");
    config = await whatsappChatbotConfigModel.create(await defaultConfigPayload(userId, business?._id, account));
  }
  return config;
}

const MAX_SOURCES = 5;
const SOURCE_CHARS = 6000;

/** POST /bot-config/knowledge/website { url }: reads a public page into the agent's knowledge. */
exports.importWebsite = async (req, res) => {
  const url = String((req.body || {}).url || "").trim();
  if (!url || url.length > 300) return res.status(400).json({ success: false, message: "Add the link of a page on your website." });
  if (!allow("import", req.user._id, 20)) return res.status(429).json({ success: false, message: "You have imported a lot of pages in the last hour. Please try again later." });
  const config = await configFor(req.user._id);
  if ((config.knowledgeSources || []).length >= MAX_SOURCES) {
    return res.status(400).json({ success: false, message: `The agent can keep up to ${MAX_SOURCES} pages. Remove one first.` });
  }
  let page;
  try {
    page = await readWebsite(url);
  } catch (error) {
    return res.status(error.status || 422).json({ success: false, message: error.message });
  }
  const text = [page.description, page.text].filter(Boolean).join("\n").slice(0, SOURCE_CHARS);
  const sources = (config.knowledgeSources || []).filter((p) => p.url !== page.url);
  sources.push({ url: page.url, title: page.title, text, importedAt: new Date() });
  config.knowledgeSources = sources;
  await config.save();
  const access = await chatbotAccess.presentAccess(await chatbotAccess.findActive(req.user._id));
  return res.status(200).json({ success: true, message: `Read ${text.length.toLocaleString("en-IN")} characters from ${page.title || page.url}.`, data: { ...toPublic(config), access } });
};

/**
 * POST /bot-config/knowledge/append { text?, faqs?: [{ question, answer }] }: adds facts and FAQs to the
 * agent's knowledge (the AI Assistant's "Add to your AI chatbot" card). FAQs already there are skipped.
 */
exports.appendKnowledge = async (req, res) => {
  const body = req.body || {};
  const text = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : "";
  const faqs = sanitizeFaqs(Array.isArray(body.faqs) ? body.faqs.slice(0, 10) : []);
  if (!text && !faqs.length) return res.status(400).json({ success: false, message: "Nothing to add." });
  const config = await configFor(req.user._id);
  if (text) {
    const next = [String(config.knowledge || "").trim(), text].filter(Boolean).join("\n\n");
    if (next.length > 20000) {
      return res.status(400).json({ success: false, message: "The knowledge base would pass 20,000 characters. Shorten it under AI Agent first." });
    }
    config.knowledge = next;
  }
  const key = (q) => String(q || "").trim().toLowerCase();
  const have = new Set((config.faqs || []).map((f) => key(f.question)));
  const fresh = faqs.filter((f) => !have.has(key(f.question)));
  if ((config.faqs || []).length + fresh.length > 50) {
    return res.status(400).json({ success: false, message: "The agent can keep up to 50 FAQs. Remove some under AI Agent first." });
  }
  config.faqs = [...(config.faqs || []), ...fresh];
  await config.save();
  const access = await chatbotAccess.presentAccess(await chatbotAccess.findActive(req.user._id));
  return res.status(200).json({
    success: true,
    message: [text ? "Facts added" : "", fresh.length ? `${fresh.length} FAQ${fresh.length === 1 ? "" : "s"} added` : ""].filter(Boolean).join(", ") || "Already there",
    data: { ...toPublic(config), access },
  });
};

/** DELETE /bot-config/knowledge/website/:sourceId */
exports.removeWebsite = async (req, res) => {
  const config = await whatsappChatbotConfigModel.findOne({ userId: req.user._id });
  if (!config) return res.status(404).json({ success: false, message: "Not found" });
  const before = (config.knowledgeSources || []).length;
  config.knowledgeSources = (config.knowledgeSources || []).filter((p) => String(p._id) !== String(req.params.sourceId));
  if (config.knowledgeSources.length === before) return res.status(404).json({ success: false, message: "Not found" });
  await config.save();
  const access = await chatbotAccess.presentAccess(await chatbotAccess.findActive(req.user._id));
  return res.status(200).json({ success: true, data: { ...toPublic(config), access } });
};

/**
 * POST /bot-config/test { message, history?: [{ role, content }] }: what the agent would answer, with what
 * it would learn. Nothing is sent, saved or taken from the reply credits; the AI cost is metered.
 */
exports.testAgent = async (req, res) => {
  const body = req.body || {};
  const message = String(body.message || "").trim();
  if (!message || message.length > 1000) return res.status(400).json({ success: false, message: "Type a customer message to test (up to 1,000 characters)." });
  const history = Array.isArray(body.history)
    ? body.history
        .slice(-10)
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
        .map((m) => ({ role: m.role, content: m.content.slice(0, 800) }))
    : [];
  if (!ai.available()) return res.status(503).json({ success: false, message: "The AI is not available right now. Please try again later." });
  if (!allow("test", req.user._id, 40)) return res.status(429).json({ success: false, message: "You have tested the agent a lot in the last hour. Please try again later." });
  const config = await configFor(req.user._id);
  const platform = await chatbotAccess.content();
  const effective = {
    ...config.toObject(),
    fallbackMessage: config.fallbackMessage || platform.fallbackMessage,
    // The app's shared answers are added after the owner's own, without repeating one the owner already has.
    faqs: [
      ...(config.faqs || []),
      ...(platform.faqs || []).filter(
        (faq) => !(config.faqs || []).some((own) => String(own.question || "").trim().toLowerCase() === String(faq.question || "").trim().toLowerCase())
      ),
    ],
  };
  try {
    const out = await salesAgent.reply({
      config: effective,
      platform: { systemPrompt: platform.systemPrompt, faqs: platform.faqs },
      text: message,
      history,
      userId: req.user._id,
      feature: "chatbot_test",
    });
    return res.status(200).json({ success: true, data: out });
  } catch (error) {
    return res.status(error.status && error.status < 600 ? error.status : 502).json({ success: false, message: error.status ? error.message : "The AI could not answer. Please try again." });
  }
};

const defaultConfigPayload = async (userId, businessId, account) => {
  const platform = await chatbotAccess.content();
  return {
    userId,
    businessId: businessId || undefined,
    enabled: false,
    businessName: account?.businessName || account?.verifiedName || "",
    greeting: platform.greeting || "Hi! Thanks for messaging us. How can we help you today?",
    fallbackMessage: platform.fallbackMessage || "Thanks for your message. A team member will get back to you shortly.",
    faqs: platform.faqs || [],
    handoffKeywords: platform.handoffKeywords?.length ? platform.handoffKeywords : [...DEFAULT_HANDOFF],
    systemPrompt: platform.systemPrompt || "",
  };
};

exports.getBotConfig = async (req, res) => {
  try {
    const userId = req.user._id;
    let config = await whatsappChatbotConfigModel.findOne({ userId });
    if (!config) {
      const account = await whatsappAccountModel.findOne({ userId, status: "CONNECTED" });
      const business = await businessModel.findOne({ userId }).select("_id");
      config = await whatsappChatbotConfigModel.create(
        await defaultConfigPayload(userId, business?._id, account)
      );
    }
    const access = await chatbotAccess.presentAccess(await chatbotAccess.findActive(userId));
    return res.status(200).json({ success: true, data: { ...toPublic(config), access } });
  } catch (error) {
    console.error("[BotConfig] getBotConfig:", error);
    return res.status(500).json({ success: false, message: error.message || "Could not load chatbot settings" });
  }
};

exports.updateBotConfig = async (req, res) => {
  try {
    const userId = req.user._id;
    const body = req.body || {};

    const updates = {};
    if (typeof body.enabled === "boolean") {
      if (body.enabled) {
        const access = await chatbotAccess.findActive(userId);
        if (!access) {
          return res.status(403).json({
            success: false,
            message: "Buy a chatbot plan to turn the AI agent on.",
          });
        }
      }
      updates.enabled = body.enabled;
    }
    if (typeof body.businessName === "string") updates.businessName = body.businessName.trim().slice(0, 120);
    if (typeof body.greeting === "string") updates.greeting = body.greeting.trim().slice(0, 500);
    if (typeof body.fallbackMessage === "string") updates.fallbackMessage = body.fallbackMessage.trim().slice(0, 500);
    if (typeof body.systemPrompt === "string") updates.systemPrompt = body.systemPrompt.trim().slice(0, 1000);
    if (body.faqs !== undefined) updates.faqs = sanitizeFaqs(body.faqs);
    if (body.handoffKeywords !== undefined) updates.handoffKeywords = sanitizeKeywords(body.handoffKeywords);
    if (body.knowledge !== undefined) {
      if (typeof body.knowledge !== "string" || body.knowledge.length > 20000) {
        return res.status(400).json({ success: false, message: "Keep the knowledge base under 20,000 characters." });
      }
      updates.knowledge = body.knowledge.trim();
    }

    let config = await whatsappChatbotConfigModel.findOne({ userId });
    if (body.sales !== undefined) {
      if (!body.sales || typeof body.sales !== "object") return res.status(400).json({ success: false, message: "Check the sales settings." });
      try {
        updates.sales = cleanSales(body.sales, config?.sales || {});
      } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
      }
    }
    if (!config) {
      const account = await whatsappAccountModel.findOne({ userId, status: "CONNECTED" });
      const business = await businessModel.findOne({ userId }).select("_id");
      config = await whatsappChatbotConfigModel.create({
        ...(await defaultConfigPayload(userId, business?._id, account)),
        ...updates,
      });
    } else {
      Object.assign(config, updates);
      await config.save();
    }

    const access = await chatbotAccess.presentAccess(await chatbotAccess.findActive(userId));
    return res.status(200).json({ success: true, data: { ...toPublic(config), access } });
  } catch (error) {
    console.error("[BotConfig] updateBotConfig:", error);
    return res.status(500).json({ success: false, message: error.message || "Could not save chatbot settings" });
  }
};

function planCode(title) {
  const slug = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 36);
  const base = slug ? (slug.startsWith("chatbot") ? slug : `chatbot_${slug}`) : "chatbot";
  return `${base}_${Date.now().toString(36)}`;
}

function cleanPlanInput(body) {
  const features = Array.isArray(body.features)
    ? body.features
    : String(body.features || "").split(",");
  return {
    title: String(body.title || "").trim().slice(0, 80),
    price: Number(body.price),
    duration: Math.max(1, Math.floor(Number(body.duration) || 30)),
    replyCredits: Math.floor(Number(body.replyCredits) || 0),
    features: features.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 12),
    subtitle: String(body.subtitle || "").trim().slice(0, 80),
    badge: String(body.badge || "").trim().slice(0, 24) || null,
    color: String(body.color || "#059669").trim().slice(0, 20),
    sortOrder: Math.floor(Number(body.sortOrder) || 0),
  };
}

exports.getChatbotPlans = async (req, res) => {
  try {
    await chatbotAccess.ensurePlans();
    const includeHidden = req.query.all === "true" && isAdminUser(req.user);
    const filter = includeHidden ? {} : { disable: false, price: { $gt: 0 } };
    const plans = await ChatbotPlan.find(filter).sort({ sortOrder: 1, price: 1 }).lean();
    const extraReplyRupees = await chatbotAccess.extraReplyRupees();
    return res.status(200).json({
      success: true,
      extraReplyRupees,
      data: plans.map((plan) => ({ ...plan, extraReplyRupees })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || "Could not load chatbot plans" });
  }
};

exports.getChatbotSubscription = async (req, res) => {
  try {
    const sub = await chatbotAccess.findActive(req.user._id);
    return res.status(200).json({ success: true, data: await chatbotAccess.presentAccess(sub) });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || "Could not load chatbot plan" });
  }
};

exports.createChatbotPlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can create chatbot plans" });
    }
    const input = cleanPlanInput(req.body || {});
    if (!input.title) return res.status(400).json({ success: false, message: "Plan title is required" });
    assertPlanEarns(input);
    const plan = await ChatbotPlan.create({ ...input, code: planCode(input.title), disable: false });
    return res.status(201).json({ success: true, data: plan });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

exports.updateChatbotPlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can update chatbot plans" });
    }
    const current = await ChatbotPlan.findById(req.params.planId);
    if (!current) return res.status(404).json({ success: false, message: "Plan not found" });
    const input = cleanPlanInput({ ...current.toObject(), ...req.body });
    if (!input.title) return res.status(400).json({ success: false, message: "Plan title is required" });
    assertPlanEarns(input);
    Object.assign(current, input);
    await current.save();
    return res.status(200).json({ success: true, data: current });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

exports.toggleChatbotPlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can change chatbot plans" });
    }
    const plan = await ChatbotPlan.findById(req.params.planId);
    if (!plan) return res.status(404).json({ success: false, message: "Plan not found" });
    plan.disable = !plan.disable;
    await plan.save();
    return res.status(200).json({ success: true, data: plan });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getChatbotSettings = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can view chatbot pricing" });
    }
    const platform = await chatbotAccess.content();
    return res.status(200).json({
      success: true,
      data: { extraReplyRupees: await chatbotAccess.extraReplyRupees(), ...platform },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateChatbotSettings = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can change chatbot pricing" });
    }
    const body = req.body || {};
    let extraReplyRupees = await chatbotAccess.extraReplyRupees();
    if (body.extraReplyRupees !== undefined) {
      extraReplyRupees = await chatbotAccess.saveExtraReplyRupees(body.extraReplyRupees);
    }
    const hasContent = ["greeting", "fallbackMessage", "systemPrompt", "handoffKeywords", "faqs"].some(
      (key) => body[key] !== undefined
    );
    const platform = hasContent ? await chatbotAccess.saveContent(body) : await chatbotAccess.content();
    return res.status(200).json({ success: true, data: { extraReplyRupees, ...platform } });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

exports.purchaseChatbotPlan = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    await chatbotAccess.ensurePlans();
    const userId = req.user._id;
    const plan = await ChatbotPlan.findById(req.body.planId);
    if (!plan || plan.disable) throw new Error("Plan not found or disabled");
    if (!(plan.price > 0) || !(plan.replyCredits > 0)) throw new Error("This chatbot plan is not available");

    const messagePlan = await WhatsAppSubscription.findOne({
      userId,
      status: "ACTIVE",
      endDate: { $gt: new Date() },
    }).lean();
    if (!messagePlan) {
      throw new Error("Buy a WhatsApp plan first. The chatbot is an add-on on that plan.");
    }

    const user = await User.findById(userId).session(session);
    if (!user) throw new Error("User not found");
    const prevBal = parseFloat(user.whatsappWallet || 0);
    if (prevBal < plan.price) throw new Error("Insufficient wallet balance");
    const newBal = parseFloat((prevBal - plan.price).toFixed(2));

    const [txn] = await WhatsAppTransaction.create(
      [{
        type: "DEBIT",
        amount: plan.price,
        userId,
        transactionId: `wa_chatbot_${Date.now()}`,
        mode: "PLAN_PURCHASE",
        description: `Chatbot plan purchased: ${plan.title}`,
        previousBalance: prevBal,
        newBalance: newBal,
      }],
      { session }
    );

    const endDate = new Date();
    endDate.setDate(endDate.getDate() + (plan.duration || 30));
    await ChatbotSubscription.updateMany(
      { userId, status: "ACTIVE" },
      { status: "EXPIRED" },
      { session }
    );
    await ChatbotSubscription.create(
      [{
        userId,
        planId: plan._id,
        status: "ACTIVE",
        startDate: new Date(),
        endDate,
        transactionId: txn._id,
        replyCredits: plan.replyCredits,
        replyAllowance: plan.replyCredits,
      }],
      { session }
    );

    user.whatsappWallet = newBal;
    await user.save({ session });
    await session.commitTransaction();

    whatsappPlanInvoice({
      userId,
      planTitle: `Chatbot ${plan.title}`,
      amount: plan.price,
      days: plan.duration || 30,
      replies: plan.replyCredits,
      transactionId: txn._id,
      planId: plan._id,
    }).catch((invoiceErr) => console.error("Chatbot plan invoice failed:", invoiceErr.message));

    return res.status(200).json({
      success: true,
      message: `${plan.title} is now active.`,
      data: {
        walletBalance: newBal,
        plan: plan.title,
        expiresAt: endDate,
        amount: plan.price,
        replies: plan.replyCredits,
      },
    });
  } catch (error) {
    await session.abortTransaction();
    return res.status(400).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};
