const ai = require("./ai/aiGateway");
const whatsappChatbotConfigModel = require("../models/whatsappChatbotConfigModel");
const whatsappAccountModel = require("../models/whatsappAccountModel");
const whatsappConversationModel = require("../models/whatsappConversationModel");
const whatsappMessageModel = require("../models/whatsappMessageModel");
const whatsappCloudApiService = require("./whatsappCloudApiService");
const logger = require("../utils/logger");
const chatbotAccess = require("./whatsappChatbotAccess");
const salesAgent = require("./whatsappSalesAgent");
const conversions = require("./whatsappConversionService");

const normalize = (text) =>
  String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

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

function matchesHandoff(text, keywords) {
  const normalized = normalize(text);
  if (!normalized) return false;
  const list = Array.isArray(keywords) && keywords.length ? keywords : DEFAULT_HANDOFF;
  return list.some((kw) => {
    const needle = normalize(kw);
    return needle && (normalized === needle || normalized.includes(needle));
  });
}

function mergeFaqs(primary, extra) {
  const out = Array.isArray(primary) ? [...primary] : [];
  const seen = new Set(out.map((faq) => String(faq?.question || "").trim().toLowerCase()).filter(Boolean));
  for (const faq of extra || []) {
    const key = String(faq?.question || "").trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(faq);
  }
  return out;
}

function matchFaq(text, faqs) {
  if (!Array.isArray(faqs) || !faqs.length) return null;
  const normalized = normalize(text);
  if (!normalized) return null;

  let best = null;
  let bestScore = 0;

  for (const faq of faqs) {
    const question = normalize(faq.question);
    const keywords = Array.isArray(faq.keywords) ? faq.keywords.map(normalize).filter(Boolean) : [];
    let score = 0;

    if (question && (normalized === question || normalized.includes(question) || question.includes(normalized))) {
      score += 10;
    }
    for (const kw of keywords) {
      if (normalized.includes(kw) || kw.includes(normalized)) score += 4;
    }
    // Token overlap with question
    if (question) {
      const qTokens = question.split(" ").filter((t) => t.length > 2);
      const hits = qTokens.filter((t) => normalized.includes(t)).length;
      if (qTokens.length) score += (hits / qTokens.length) * 6;
    }

    if (score > bestScore) {
      bestScore = score;
      best = faq;
    }
  }

  return bestScore >= 4 ? best : null;
}

function tidyReply(text) {
  return String(text || "")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitClauses(text) {
  const clean = String(text || "").replace(/[:,\s]+$/, "").trim();
  if (clean.length < 40) return null;
  const parts = clean
    .split(/,\s+/)
    .map((part) => part.replace(/\.$/, "").trim())
    .filter((part) => part.length > 8);
  if (parts.length < 3) return null;
  return parts.map((part, index) => `${index + 1}. ${part}`).join("\n");
}

function arrangeReply(text) {
  const raw = tidyReply(text);
  if (!raw) return raw;
  if ((raw.match(/\n/g) || []).length >= 2) return raw;

  const planRe = /(?:^|[,:]|\baur\b)\s*([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)?)\s*₹\s*([\d,]+)(?:\s*\(([^)]+)\))?/g;
  const plans = [];
  let match;
  let firstIndex = -1;
  while ((match = planRe.exec(raw))) {
    if (firstIndex < 0) firstIndex = match.index;
    plans.push({
      name: match[1].trim(),
      price: match[2],
      detail: String(match[3] || "").trim(),
    });
  }

  if (plans.length >= 2) {
    const lines = [];
    const intro = firstIndex > 0
      ? raw.slice(0, firstIndex).replace(/(?:packages?|plans?)\s+(?:hain|hai)?\s*$/i, "").replace(/[:,.\s]+$/, "").trim()
      : "";
    const steps = splitClauses(intro);
    if (steps) lines.push("*Steps*", "", steps, "");
    lines.push("*Plans*", "");
    for (const plan of plans) {
      lines.push(`*${plan.name}*`);
      lines.push(plan.detail ? `₹${plan.price} · ${plan.detail}` : `₹${plan.price}`);
      lines.push("");
    }
    if (/kaunsa|inme se|koi bhi|which plan/i.test(raw)) lines.push("Which plan would you like?");
    return tidyReply(lines.join("\n"));
  }

  const steps = splitClauses(raw);
  if (steps) return tidyReply(`*Details*\n\n${steps}`);
  return raw;
}

/** The reply text only (the Sales Agent's answer, or the fallback message when the AI cannot answer). */
async function generateAiReply({ textBody, config, customerName, history, platform }) {
  const fallback = config.fallbackMessage || "Thanks for your message. A team member will get back to you shortly.";
  try {
    const out = await salesAgent.reply({ config, platform, text: textBody, history, customerName, userId: config.userId });
    return tidyReply(out.reply) || fallback;
  } catch (err) {
    logger.error("[whatsappBot] AI reply failed", { message: err?.message || String(err) });
    return fallback;
  }
}

function emitBotMessage({ account, conversation, message, textBody }) {
  if (!global.io) return;

  const convObj = {
    _id: String(conversation._id),
    businessId: conversation.businessId,
    customerPhone: conversation.customerPhone,
    customerName:
      conversation.customerName && conversation.customerName !== "Unknown"
        ? conversation.customerName
        : conversation.customerPhone,
    contactPhone: conversation.customerPhone,
    contactName:
      conversation.customerName && conversation.customerName !== "Unknown"
        ? conversation.customerName
        : conversation.customerPhone,
    lastMessage: String(textBody).substring(0, 50),
    lastMessageAt: conversation.lastMessageAt || new Date(),
    unreadCount: conversation.unreadCount || 0,
    status: conversation.status || "OPEN",
    isBotActive: conversation.isBotActive ?? true,
  };

  const payload = {
    conversationId: String(conversation._id),
    customerPhone: conversation.customerPhone,
    customerName: convObj.customerName,
    textBody,
    content: textBody,
    direction: "OUTBOUND",
    type: "TEXT",
    messageType: "TEXT",
    status: "SENT",
    senderType: "BOT",
    source: "BOT",
    createdAt: message.createdAt || new Date(),
    sentAt: message.sentAt || new Date(),
    _id: String(message._id),
    message,
    conversation: convObj,
  };

  if (conversation.businessId) {
    global.io.to(`business:${conversation.businessId}`).emit("newWhatsAppMessage", payload);
    global.io.to(`business:${conversation.businessId}`).emit("conversationUpdated", convObj);
  }
  if (account?.userId) {
    global.io.to(`user:${account.userId}`).emit("newWhatsAppMessage", payload);
    global.io.to(`user:${account.userId}`).emit("conversationUpdated", convObj);
  }
  global.io.to(`conversation:${conversation._id}`).emit("newWhatsAppMessage", payload);
  global.io.to(`conversation:${conversation._id}`).emit("chatMessage", payload);
}

function emitConversationUpdated(account, conversation) {
  if (!global.io) return;
  const convObj = {
    _id: String(conversation._id),
    businessId: conversation.businessId,
    customerPhone: conversation.customerPhone,
    customerName:
      conversation.customerName && conversation.customerName !== "Unknown"
        ? conversation.customerName
        : conversation.customerPhone,
    contactPhone: conversation.customerPhone,
    contactName:
      conversation.customerName && conversation.customerName !== "Unknown"
        ? conversation.customerName
        : conversation.customerPhone,
    lastMessage: conversation.lastMessage,
    lastMessageAt: conversation.lastMessageAt,
    unreadCount: conversation.unreadCount || 0,
    status: conversation.status || "OPEN",
    isBotActive: conversation.isBotActive ?? true,
  };
  if (conversation.businessId) {
    global.io.to(`business:${conversation.businessId}`).emit("conversationUpdated", convObj);
  }
  if (account?.userId) {
    global.io.to(`user:${account.userId}`).emit("conversationUpdated", convObj);
  }
  global.io.to(`conversation:${conversation._id}`).emit("conversationUpdated", convObj);
}

async function sendBotText({ account, conversation, text }) {
  const body = String(text || "").trim().slice(0, 4000);
  if (!body) return null;

  const credentials = {
    accessToken: account.accessToken,
    phoneNumberId: account.phoneNumberId,
  };

  const metaResponse = await whatsappCloudApiService.sendTextMessage(
    conversation.customerPhone,
    body,
    credentials
  );
  const wamid = metaResponse.messages?.[0]?.id;

  const message = await whatsappMessageModel.create({
    conversationId: conversation._id,
    businessId: conversation.businessId,
    phoneNumberId: conversation.phoneNumberId,
    to: conversation.customerPhone,
    contactName: conversation.customerName,
    direction: "OUTBOUND",
    type: "TEXT",
    textBody: body,
    source: "BOT",
    metaMessageId: wamid,
    status: "SENT",
    sentAt: new Date(),
  });

  conversation.lastMessage = body.substring(0, 50);
  conversation.lastMessageAt = new Date();
  await conversation.save();

  emitBotMessage({ account, conversation, message, textBody: body });
  return message;
}

/**
 * Fire-and-forget friendly: FAQ first, then the AI gateway (Claude), when conversation is in AI mode.
 */
async function handleInbound({ conversation, textBody, phoneNumberId, msgType }) {
  try {
    if (!conversation || conversation.isBotActive === false) return;
    if (msgType && msgType !== "TEXT") return;

    const text = String(textBody || "").trim();
    if (!text) return;

    const accounts = await whatsappAccountModel
      .find({
        phoneNumberId: phoneNumberId || conversation.phoneNumberId,
        status: "CONNECTED",
      })
      .limit(2);
    if (accounts.length !== 1 || !accounts[0].userId) return;
    const account = accounts[0];

    const chatbotPlan = await chatbotAccess.findActive(account.userId);
    if (!chatbotPlan) return;

    const config = await whatsappChatbotConfigModel.findOne({ userId: account.userId });
    if (!config || config.enabled !== true) return;

    const platform = await chatbotAccess.content();
    const effectiveConfig = {
      ...config.toObject(),
      greeting: config.greeting || platform.greeting,
      fallbackMessage: config.fallbackMessage || platform.fallbackMessage,
      faqs: mergeFaqs(config.faqs, platform.faqs),
      handoffKeywords: config.handoffKeywords?.length ? config.handoffKeywords : platform.handoffKeywords,
    };

    // Human handoff
    if (matchesHandoff(text, effectiveConfig.handoffKeywords)) {
      conversation.isBotActive = false;
      await conversation.save();
      emitConversationUpdated(account, conversation);
      await sendBotText({
        account,
        conversation,
        text: "Connecting you to a team member. Someone will reply shortly.",
      });
      return;
    }

    // Greeting on short hellos when no FAQ hit
    const normalized = normalize(text);
    const isGreeting = /^(hi|hello|hey|namaste|namaskar|hii|helo)\b/.test(normalized);
    if (isGreeting && effectiveConfig.greeting && normalized.split(" ").length <= 3) {
      const faqHit = matchFaq(text, effectiveConfig.faqs);
      if (!faqHit) {
        await sendBotText({ account, conversation, text: effectiveConfig.greeting });
        return;
      }
    }

    const recent = await whatsappMessageModel
      .find({ conversationId: conversation._id })
      .sort({ createdAt: -1 })
      .limit(11)
      .select("direction textBody")
      .lean();
    const history = recent
      .reverse()
      .map((m) => ({
        role: m.direction === "INBOUND" ? "user" : "assistant",
        content: String(m.textBody || "").trim(),
      }))
      .filter((m) => m.content && !m.content.startsWith("["));
    if (history.length && history[history.length - 1].role === "user" && history[history.length - 1].content === text) {
      history.pop();
    }
    const taken = await chatbotAccess.consumeReply(account.userId);
    if (!taken.ok) return;

    const fallback = effectiveConfig.fallbackMessage || "Thanks for your message. A team member will get back to you shortly.";
    let answer = null;
    try {
      const known = await salesAgent.knownDetails(account.userId, String(conversation.customerPhone || "").replace(/\D/g, ""));
      answer = await salesAgent.reply({
        config: effectiveConfig,
        platform: { systemPrompt: platform.systemPrompt, faqs: platform.faqs },
        text,
        history,
        known,
        customerName: conversation.customerName && conversation.customerName !== "Unknown" ? conversation.customerName : "",
        userId: account.userId,
      });
    } catch (err) {
      logger.error("[whatsappBot] AI reply failed", { message: err?.message || String(err) });
    }
    // The agent formats its own WhatsApp message; arrangeReply's plan-card rewrite is not applied to it.
    let aiReply = answer ? tidyReply(answer.reply) || fallback : fallback;

    const lastBot = [...history].reverse().find((m) => m.role === "assistant");
    const compact = (value) =>
      String(value || "")
        .toLowerCase()
        .replace(/[^a-z0-9₹\u0900-\u097f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    const previous = compact(lastBot?.content);
    const next = compact(aiReply);
    if (previous && next && (previous === next || previous.includes(next) || next.includes(previous))) {
      aiReply = "I have shared that just above. Is there anything else I can help you with?";
    }
    try {
      await sendBotText({ account, conversation, text: aiReply });
    } catch (err) {
      await chatbotAccess.refundReply(account.userId, taken.source, taken.amount);
      throw err;
    }

    // This message plus the customer's earlier ones in the recent history.
    const customerMessages = history.filter((m) => m.role === "user").length + 1;
    if (answer) await afterReply({ account, conversation, config: effectiveConfig, answer, customerMessages });
  } catch (err) {
    logger.error("[whatsappBot] handleInbound failed", { message: err?.message || String(err) });
    console.error("[whatsappBot] handleInbound failed:", err?.message || err);
  }
}

/**
 * What the Sales Agent learned from a reply: the customer's details and lead score go on their contact, a
 * hot lead gets the "Hot lead" label, a chat the agent hands over stops getting AI replies, the owner is
 * told, and (if the owner turned it on) a real lead from a Click-to-WhatsApp ad is reported to Meta.
 * Never throws: the customer already has their reply.
 */
async function afterReply({ account, conversation, config, answer, customerMessages = 1 }) {
  const sales = config.sales || {};
  try {
    let saved = null;
    if (sales.goal !== "answer" || answer.intent === "hot") {
      saved = await salesAgent.saveLead({
        userId: account.userId,
        conversation,
        lead: answer.lead,
        intent: answer.intent,
        collect: salesAgent.collectFor(config),
        customerMessages,
      });
    }
    // A real lead: ready to buy, or interested and has given every detail the owner asked for.
    const qualified = answer.intent === "hot" || (answer.intent === "warm" && saved?.complete);
    if (sales.reportLeadsToMeta === true && saved && qualified) {
      const sent = await conversions.reportAiLead({ userId: account.userId, conversation });
      const code = sent && sent.body && sent.body.code;
      if (sent && sent.status >= 400 && code !== "NOT_FROM_AD") {
        logger.warn("[whatsappBot] reporting the AI lead to Meta failed", { conversationId: String(conversation._id), code });
      }
    }
    if (answer.handoff) {
      conversation.isBotActive = false;
      await conversation.save();
      emitConversationUpdated(account, conversation);
    }
    if (answer.handoff || (answer.intent === "hot" && sales.notifyLeads !== false)) {
      await salesAgent.alertOwner({
        userId: account.userId,
        businessId: conversation.businessId,
        conversation,
        intent: answer.intent,
        handoff: answer.handoff,
        handoffReason: answer.handoffReason,
        lead: answer.lead,
      });
    }
  } catch (err) {
    logger.error("[whatsappBot] saving what the agent learned failed", { message: err?.message || String(err) });
  }
}

/**
 * When the agent flips a chat to AI, answer the customer's latest message.
 * The switch used to only save a flag, so an already-open chat never got a reply.
 */
async function answerPendingWithAi(conversation) {
  if (!conversation || conversation.isBotActive === false) return null;

  const last = await whatsappMessageModel
    .findOne({ conversationId: conversation._id })
    .sort({ createdAt: -1 })
    .lean();
  if (!last || last.direction !== "INBOUND") return null;

  const text = String(last.textBody || "").trim();
  if (!text || text.startsWith("[")) return null;

  // Same path as a live customer message: greeting, then FAQ, then business-only AI.
  await handleInbound({
    conversation,
    textBody: text,
    phoneNumberId: conversation.phoneNumberId,
    msgType: "TEXT",
  });
  return true;
}

module.exports = {
  handleInbound,
  afterReply,
  answerPendingWithAi,
  generateAiReply,
  arrangeReply,
  matchFaq,
  matchesHandoff,
};
