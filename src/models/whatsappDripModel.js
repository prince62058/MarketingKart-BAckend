const mongoose = require("mongoose");

// A drip campaign: a sequence of approved templates sent to each enrolled contact, each step
// a delay after the one before. Contacts join by keyword, by hand, from the API, or by being in
// one of its contact groups. Only an Active drip sends.
const stepSchema = new mongoose.Schema(
  {
    templateId: { type: mongoose.Schema.Types.ObjectId, ref: "whatsappTemplate", required: true },
    wait: { type: String, enum: ["now", "duration", "time"], default: "duration" },
    amount: { type: Number, default: 1, min: 0, max: 365 },
    unit: { type: String, enum: ["minutes", "hours", "days"], default: "days" },
    at: { type: String, default: "10:00" },
  },
  { _id: false }
);

const whatsappDripSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, default: "", maxlength: 300 },
    trigger: { type: String, enum: ["Manual", "Keyword", "API"], default: "Manual" },
    keywords: { type: [String], default: [] },
    groups: [{ type: mongoose.Schema.Types.ObjectId, ref: "whatsappContactGroup" }],
    exitOnKeyword: { type: Boolean, default: false },
    exitKeywords: { type: [String], default: [] },
    skipMissed: { type: Boolean, default: true },
    retryPacing: { type: Boolean, default: true },
    steps: { type: [stepSchema], default: [] },
    state: { type: String, enum: ["Draft", "Active", "Paused"], default: "Draft" },
    timezone: { type: String, default: "Asia/Kolkata", maxlength: 60 },
    clientId: { type: String, default: undefined, maxlength: 60 },
    activatedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

whatsappDripSchema.index({ userId: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: "string" } } });
whatsappDripSchema.index({ state: 1, userId: 1 });

module.exports = mongoose.models.whatsappDrip || mongoose.model("whatsappDrip", whatsappDripSchema);
