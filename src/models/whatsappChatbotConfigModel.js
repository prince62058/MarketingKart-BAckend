const mongoose = require("mongoose");

const faqSchema = new mongoose.Schema(
  {
    question: { type: String, required: true, trim: true },
    answer: { type: String, required: true, trim: true },
    keywords: { type: [String], default: [] },
  },
  { _id: true }
);

// A web page the owner imported into the agent's knowledge (the text is read once, at import).
const knowledgeSourceSchema = new mongoose.Schema(
  {
    url: { type: String, required: true, trim: true },
    title: { type: String, default: "", trim: true },
    text: { type: String, default: "" },
    importedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

// What the customer details the Sales Agent may ask for, in the order it asks.
const LEAD_FIELDS = ["name", "requirement", "city", "email", "budget", "preferredTime"];

const DEFAULT_HANDOFF = [
  "human",
  "agent",
  "talk to person",
  "speak to someone",
  "talk to human",
  "customer care",
  "insan",
  "agent se baat",
];

const whatsappChatbotConfigSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "userModel",
      required: true,
      unique: true,
      index: true,
    },
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "business",
      required: false,
      index: true,
    },
    enabled: {
      type: Boolean,
      default: false,
    },
    businessName: {
      type: String,
      default: "",
      trim: true,
    },
    greeting: {
      type: String,
      default: "Hi! Thanks for messaging us. How can we help you today?",
      trim: true,
    },
    fallbackMessage: {
      type: String,
      default: "Thanks for your message. A team member will get back to you shortly.",
      trim: true,
    },
    faqs: {
      type: [faqSchema],
      default: [],
    },
    handoffKeywords: {
      type: [String],
      default: () => [...DEFAULT_HANDOFF],
    },
    systemPrompt: {
      type: String,
      default: "",
      trim: true,
    },
    // Sales Agent: what the business sells, its prices, timings and policies, in the owner's words.
    knowledge: {
      type: String,
      default: "",
      maxlength: 20000,
    },
    knowledgeSources: {
      type: [knowledgeSourceSchema],
      default: [],
    },
    sales: {
      // answer: only answer questions. leads: also collect the customer's details. sell: also guide to buy or book.
      goal: { type: String, enum: ["answer", "leads", "sell"], default: "leads" },
      collect: { type: [String], enum: LEAD_FIELDS, default: () => ["name", "requirement"] },
      // A ready-to-buy customer is handed to a person, who closes the sale.
      handoffHotLeads: { type: Boolean, default: true },
      notifyLeads: { type: Boolean, default: true },
      // Report a lead the agent finds in a chat from a Click-to-WhatsApp ad to Meta (Conversions API).
      reportLeadsToMeta: { type: Boolean, default: false },
    },
  },
  { timestamps: true }
);

whatsappChatbotConfigSchema.statics.DEFAULT_HANDOFF = DEFAULT_HANDOFF;
whatsappChatbotConfigSchema.statics.LEAD_FIELDS = LEAD_FIELDS;

module.exports = mongoose.model("whatsappChatbotConfig", whatsappChatbotConfigSchema);
