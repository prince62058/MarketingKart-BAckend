const mongoose = require("mongoose");

// What a customer can type to stop (or start again) messages from this account, and the reply sent.
const whatsappOptSettingsSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", required: true, unique: true },
    unsubOn: { type: Boolean, default: true },
    unsubKeywords: { type: [String], default: undefined },
    unsubMessage: { type: String, default: undefined },
    subOn: { type: Boolean, default: true },
    subKeywords: { type: [String], default: undefined },
    subMessage: { type: String, default: undefined },
  },
  { timestamps: true }
);

module.exports = mongoose.models.whatsappOptSettings || mongoose.model("whatsappOptSettings", whatsappOptSettingsSchema);
