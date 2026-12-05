// What a Click-to-WhatsApp ad brought in on WhatsApp: the chats it started, how the AI Sales Agent rated
// those customers, and the leads and sales reported to Meta for them. The ads review uses it to judge an ad
// by the quality of its leads, not only by how many chats it got.
const Conversation = require("../models/whatsappConversationModel");
const Account = require("../models/whatsappAccountModel");
const Contact = require("../models/whatsappContactModel");
const ConversionEvent = require("../models/whatsappConversionEventModel");

const MAX_CHATS = 5000;

/**
 * adChatResults(adIds) -> { chats, hot, warm, cold, scored, averageScore, leadsReported, sales, salesValue }
 * or null when no chat in MarketingKart came from these ads (the number may not be connected here).
 */
async function adChatResults(adIds, deps = {}) {
  const models = { Conversation, Account, Contact, ConversionEvent, ...deps };
  const ids = [...new Set((adIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) return null;

  const chats = await models.Conversation.find({ "ctwa.adId": { $in: ids } })
    .select("phoneNumberId customerPhone")
    .limit(MAX_CHATS)
    .lean();
  if (!chats.length) return null;

  // Each chat's customer, looked up on the contact list of the account that owns the chat's number.
  const numbers = [...new Set(chats.map((c) => String(c.phoneNumberId || "")).filter(Boolean))];
  const accounts = await models.Account.find({ phoneNumberId: { $in: numbers } }).select("userId phoneNumberId").lean();
  const ownerOf = new Map(accounts.map((a) => [String(a.phoneNumberId), String(a.userId)]));
  const phonesByOwner = new Map();
  for (const c of chats) {
    const owner = ownerOf.get(String(c.phoneNumberId || ""));
    const phone = String(c.customerPhone || "").replace(/\D/g, "");
    if (!owner || !phone) continue;
    if (!phonesByOwner.has(owner)) phonesByOwner.set(owner, new Set());
    phonesByOwner.get(owner).add(phone);
  }
  const contacts = phonesByOwner.size
    ? await models.Contact.find({ $or: [...phonesByOwner].map(([userId, phones]) => ({ userId, phone: { $in: [...phones] } })) })
        .select("custom.ai_intent custom.ai_score")
        .lean()
    : [];

  const count = { hot: 0, warm: 0, cold: 0 };
  let scoreSum = 0;
  let scored = 0;
  for (const c of contacts) {
    const intent = c.custom && c.custom.ai_intent;
    if (count[intent] !== undefined) count[intent] += 1;
    const score = Number(c.custom && c.custom.ai_score);
    if (Number.isFinite(score) && score > 0) {
      scoreSum += score;
      scored += 1;
    }
  }

  const events = await models.ConversionEvent.aggregate([
    { $match: { adId: { $in: ids }, status: "SENT" } },
    { $group: { _id: "$eventName", n: { $sum: 1 }, value: { $sum: "$value" } } },
  ]);
  const byName = Object.fromEntries(events.map((e) => [e._id, e]));

  return {
    chats: chats.length,
    hot: count.hot,
    warm: count.warm,
    cold: count.cold,
    scored,
    averageScore: scored ? Math.round(scoreSum / scored) : null,
    leadsReported: (byName.LeadSubmitted && byName.LeadSubmitted.n) || 0,
    sales: (byName.Purchase && byName.Purchase.n) || 0,
    salesValue: Math.round(((byName.Purchase && byName.Purchase.value) || 0) * 100) / 100,
    capped: chats.length >= MAX_CHATS,
  };
}

module.exports = { adChatResults, MAX_CHATS };
