const mongoose = require("mongoose");

// The WhatsApp panel's reply automations for one account:
// quickReply    — a saved message the inbox can insert (never sent on its own);
// autoresponder — replies on a customer's first message / every message / again after N days,
//                 optionally only on some days and hours;
// chatbot       — replies when a message matches keywords, a button, a list row, a form, an ad, ...
const whatsappAutomationSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", required: true, index: true },
    kind: { type: String, enum: ["quickReply", "autoresponder", "chatbot"], required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    status: { type: Boolean, default: true },
    mode: { type: String, enum: ["free", "template"], default: "free" },
    message: { type: mongoose.Schema.Types.Mixed, default: null },
    templateId: { type: mongoose.Schema.Types.ObjectId, ref: "whatsappTemplate", default: null },
    // autoresponder
    condition: { type: String, enum: ["first", "every", "after"], default: "first" },
    afterDays: { type: Number, default: 1, min: 1, max: 365 },
    restrict: { type: Boolean, default: false },
    days: { type: [String], default: [] },
    from: { type: String, default: "09:00" },
    to: { type: String, default: "18:00" },
    timezone: { type: String, default: "Asia/Kolkata", maxlength: 60 },
    // chatbot
    match: { type: String, enum: ["exact", "contains", "button", "list", "flow", "first", "fallback", "ctwa", "catalog"], default: "exact" },
    keywords: { type: [String], default: [] },
    // The record's id in the browser it was moved from, so moving twice never makes a copy.
    clientId: { type: String, default: undefined, maxlength: 60 },
    sends: { type: Number, default: 0 },
    lastSentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

whatsappAutomationSchema.index({ userId: 1, kind: 1, createdAt: -1 });
whatsappAutomationSchema.index({ userId: 1, kind: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: "string" } } });

module.exports = mongoose.models.whatsappAutomation || mongoose.model("whatsappAutomation", whatsappAutomationSchema);
