const mongoose = require("mongoose");

// When an automation last replied in a chat: "only on first message", "resend after N days"
// and the too-soon guard read it.
const whatsappAutomationSendSchema = new mongoose.Schema(
  {
    ruleId: { type: mongoose.Schema.Types.ObjectId, required: true },
    conversationId: { type: mongoose.Schema.Types.ObjectId, ref: "whatsappConversation", required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", required: true },
    count: { type: Number, default: 0 },
    lastAt: { type: Date, default: null },
  },
  { timestamps: true }
);

whatsappAutomationSendSchema.index({ ruleId: 1, conversationId: 1 }, { unique: true });

module.exports = mongoose.models.whatsappAutomationSend || mongoose.model("whatsappAutomationSend", whatsappAutomationSendSchema);
