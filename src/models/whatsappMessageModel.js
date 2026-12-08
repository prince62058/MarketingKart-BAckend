const mongoose = require("mongoose");

const whatsappMessageSchema = new mongoose.Schema(
  {
    campaignId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "whatsappCampaign",
      required: false, // Optional for direct CRM messages
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "whatsappConversation",
      required: false, // Optional for campaign broadcasts without a UI thread yet
    },
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "business",
      required: false,
    },
    phoneNumberId: {
      type: String,
      required: false,
      index: true,
    },
    // Phone in E.164 format e.g. "919876543210"
    to: {
      type: String,
      required: true,
    },
    contactName: {
      type: String,
      default: "",
    },
    // Resolved variable values for this contact e.g. { "1": "Ravi", "2": "9876543210" }
    variables: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    // New fields for 2-way CRM
    direction: {
      type: String,
      enum: ["INBOUND", "OUTBOUND"],
      default: "OUTBOUND",
    },
    type: {
      type: String,
      enum: ["TEXT", "TEMPLATE", "MEDIA", "INTERACTIVE", "UNKNOWN"],
      default: "TEMPLATE",
    },
    textBody: {
      type: String, // Contents of free-form text or the template text sent
      default: "",
    },
    source: String,
    // The template a TEMPLATE message used (campaigns, drips, API), shown and searched in admin.
    templateName: { type: String, default: "" },
    // Who typed an inbox reply: the owner or a teammate seat, shown on the bubble.
    sentBy: {
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel" },
      name: String,
    },
    mediaId: String,
    mediaUrl: {
      type: String,
      default: null,
    },
    mediaType: {
      type: String,
      default: null,
    },
    // wamid returned by Meta after send
    metaMessageId: {
      type: String,
      default: null,
      sparse: true,
    },
    status: {
      type: String,
      enum: ["QUEUED", "SENT", "DELIVERED", "READ", "FAILED"],
      default: "QUEUED",
    },
    errorCode: {
      type: String,
      default: null,
    },
    errorMessage: {
      type: String,
      default: null,
    },
    sentAt: { type: Date, default: null },
    // Set while the campaign worker is sending this message, so a duplicate job never sends it twice.
    sendingAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    readAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    // reserved until Meta says delivered (kept) or failed (released). Settled only once.
    billingState: {
      type: String,
      enum: ["none", "reserved", "settled", "released"],
      default: "none",
    },
    billCategory: { type: String, default: null },
    billSource: { type: String, default: null },
    billPaise: { type: Number, default: 0 },
    // Set on messages a customer's own app sent with a project key, so a failed
    // delivery can return the wallet or plan credit to that account.
    billUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "userModel",
      default: null,
      index: true,
    },
  },
  { timestamps: true }
);

whatsappMessageSchema.index({ campaignId: 1 });
whatsappMessageSchema.index({ metaMessageId: 1 }, { sparse: true });
whatsappMessageSchema.index({ status: 1 });
whatsappMessageSchema.index({ to: 1 });
whatsappMessageSchema.index({ phoneNumberId: 1, to: 1, direction: 1, createdAt: -1 });
whatsappMessageSchema.index({ createdAt: -1 });
// The chat thread, newest first: inbox, automations and the AI bot read a conversation this way.
whatsappMessageSchema.index({ conversationId: 1, createdAt: -1 });
whatsappMessageSchema.index({ phoneNumberId: 1, createdAt: -1 });
whatsappMessageSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model("whatsappMessage", whatsappMessageSchema);
