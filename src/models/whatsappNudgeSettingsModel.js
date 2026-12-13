// Settings for the company's WhatsApp messages (welcome + follow-ups), edited in the admin panel.
// One document, key "default". Also holds numbers that asked to stop offers.
const mongoose = require("mongoose");

const journey = (delayMinutes) => ({
  enabled: { type: Boolean, default: true },
  delayMinutes: { type: Number, default: delayMinutes, min: 5, max: 60 * 24 * 30 },
});

const settingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    // Master switch for the follow-ups. The welcome has its own switch.
    enabled: { type: Boolean, default: true },
    welcomeEnabled: { type: Boolean, default: true },
    // Phone number id of the company number (connected in the WhatsApp panel). Empty = the
    // WELCOME_WHATSAPP_PHONE_NUMBER_ID env var.
    senderPhoneNumberId: { type: String, default: "" },
    // Number for the "Call Us" button when templates are submitted. Empty = WELCOME_CALL_NUMBER.
    callNumber: { type: String, default: "" },
    // Only send between these hours, India time.
    quietStartHour: { type: Number, default: 10, min: 0, max: 23 },
    quietEndHour: { type: Number, default: 20, min: 1, max: 24 },
    // At most one follow-up per number in this many hours.
    minGapHours: { type: Number, default: 20, min: 1, max: 24 * 7 },
    journeys: {
      checkout: journey(30),
      day1: journey(24 * 60),
      day3: journey(3 * 24 * 60),
      crosssell: journey(2 * 24 * 60),
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

const optOutSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true },
    text: { type: String, default: "" },
  },
  { timestamps: true }
);

module.exports = {
  Settings: mongoose.models.whatsappNudgeSettings || mongoose.model("whatsappNudgeSettings", settingsSchema),
  OptOut: mongoose.models.whatsappNudgeOptOut || mongoose.model("whatsappNudgeOptOut", optOutSchema),
};
