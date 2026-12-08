const mongoose = require("mongoose");

// A scheduled template broadcast to typed numbers or a contact group, once or on repeat.
// Each time it is due it starts a normal campaign (same checks, billing and delivery report).
const runSchema = new mongoose.Schema(
  {
    at: Date,
    campaignId: { type: mongoose.Schema.Types.ObjectId, ref: "whatsappCampaign", default: null },
    count: { type: Number, default: 0 },
    error: { type: String, default: "" },
  },
  { _id: false }
);

const whatsappReminderSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    templateId: { type: mongoose.Schema.Types.ObjectId, ref: "whatsappTemplate", required: true },
    target: { type: String, enum: ["numbers", "group"], default: "numbers" },
    numbers: { type: String, default: "", maxlength: 60000 },
    groupId: { type: mongoose.Schema.Types.ObjectId, ref: "whatsappContactGroup", default: null },
    // The first send on the customer's wall clock ("2026-12-01T09:30") and its time zone.
    at: { type: String, required: true },
    timezone: { type: String, default: "Asia/Kolkata", maxlength: 60 },
    repeat: { type: String, enum: ["Once", "Daily", "Weekly", "Monthly", "Yearly", "Custom"], default: "Once" },
    weekdays: { type: [String], default: [] },
    every: { type: Number, default: 1, min: 1, max: 365 },
    everyUnit: { type: String, enum: ["days", "weeks", "months"], default: "days" },
    endsOn: { type: String, default: "" },
    status: { type: Boolean, default: true },
    nextAt: { type: Date, default: null },
    lastSent: { type: Date, default: null },
    sends: { type: Number, default: 0 },
    failures: { type: Number, default: 0 },
    runs: { type: [runSchema], default: [] },
    clientId: { type: String, default: undefined, maxlength: 60 },
  },
  { timestamps: true }
);

whatsappReminderSchema.index({ status: 1, nextAt: 1 });
whatsappReminderSchema.index({ userId: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: "string" } } });

module.exports = mongoose.models.whatsappReminder || mongoose.model("whatsappReminder", whatsappReminderSchema);
