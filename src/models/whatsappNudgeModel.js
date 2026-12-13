// Company follow-up WhatsApps (abandoned payment, no purchase yet, cross-sell) waiting to go out
// from the MarketingKart.ai number. One row per planned message; the sender loop picks due rows.
const mongoose = require("mongoose");

const whatsappNudgeSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", default: null },
    name: { type: String, default: "" },
    product: { type: String, enum: ["meta_ads", "whatsapp", "ai_video", "google_ads"], required: true },
    kind: { type: String, enum: ["checkout", "day1", "day3", "crosssell"], required: true },
    template: { type: String, required: true },
    dueAt: { type: Date, required: true },
    status: { type: String, enum: ["PENDING", "SENDING", "SENT", "FAILED", "CANCELLED", "SKIPPED"], default: "PENDING" },
    // Why it was planned (signed up, payment started, enquiry, purchase) and when that happened.
    reason: { type: String, default: "" },
    since: { type: Date, default: Date.now },
    orderId: { type: String, default: "" },
    inquiryId: { type: mongoose.Schema.Types.ObjectId, default: null },
    note: { type: String, default: "" },
    wamid: { type: String, default: null },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

whatsappNudgeSchema.index({ status: 1, dueAt: 1 });
whatsappNudgeSchema.index({ phone: 1, template: 1, createdAt: -1 });
whatsappNudgeSchema.index({ phone: 1, sentAt: -1 });
// Only one planned (not yet sent) message per number and template.
whatsappNudgeSchema.index({ phone: 1, template: 1 }, { unique: true, partialFilterExpression: { status: "PENDING" } });

module.exports = mongoose.models.whatsappNudge || mongoose.model("whatsappNudge", whatsappNudgeSchema);
