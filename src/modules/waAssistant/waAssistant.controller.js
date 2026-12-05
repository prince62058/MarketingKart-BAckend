// POST /api/whatsapp/chat/assistant { messages: [{ role: "user" | "assistant", content }] }
// -> { reply, cards }: the WhatsApp AI Assistant's answer and any drafts for the owner to confirm.
const ai = require("../../services/ai/aiGateway");
const Account = require("../../models/whatsappAccountModel");
const businessModel = require("../../models/businessModel");
const assistant = require("./waAssistant.service");

const PER_HOUR = 60;
const hits = new Map();
function allow(userId) {
  const key = String(userId);
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((at) => now - at < 60 * 60 * 1000);
  if (recent.length >= PER_HOUR) return false;
  recent.push(now);
  hits.set(key, recent);
  return true;
}

exports.chat = async (req, res) => {
  const messages = req.body && req.body.messages;
  if (!Array.isArray(messages) || !messages.length || messages.length > 40) {
    return res.status(400).json({ success: false, message: "Ask the assistant something." });
  }
  if (!ai.available()) return res.status(503).json({ success: false, message: "The AI assistant is not available right now. Please try again later." });
  if (!allow(req.user._id)) return res.status(429).json({ success: false, message: "You have asked the assistant a lot in the last hour. Please try again a little later." });
  try {
    const [account, business] = await Promise.all([
      Account.findOne({ userId: req.user._id }).select("verifiedName businessName").lean(),
      businessModel.findOne({ userId: req.user._id }).select("businessName").lean(),
    ]);
    const out = await assistant.chat({
      userId: req.user._id,
      businessName: account?.verifiedName || account?.businessName || business?.businessName || "",
      messages,
    });
    return res.status(200).json({ success: true, data: { reply: out.reply, cards: out.cards } });
  } catch (error) {
    const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 502;
    const message = status === 502 ? "The assistant could not answer. Please try again." : error.message;
    return res.status(status).json({ success: false, message });
  }
};

exports.resetForTests = () => hits.clear();
