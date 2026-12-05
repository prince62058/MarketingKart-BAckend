const mongoose = require("mongoose");

// One row per AI request (Claude or the OpenAI fallback): who asked, for which feature, which model
// answered, the tokens it used and what that cost in US dollars at list price. The super admin
// usage page and the budget caps read from here. Rows expire after 180 days.
const aiUsageSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", default: null, index: true },
    feature: { type: String, required: true, index: true },
    provider: { type: String, enum: ["anthropic", "openai"], required: true },
    model: { type: String, required: true },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    cacheReadTokens: { type: Number, default: 0 },
    cacheWriteTokens: { type: Number, default: 0 },
    costUsd: { type: Number, default: 0 },
    ok: { type: Boolean, default: true },
    error: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now },
  },
  { versionKey: false }
);
aiUsageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });
aiUsageSchema.index({ provider: 1, createdAt: -1 });

module.exports = mongoose.models.aiUsage || mongoose.model("aiUsage", aiUsageSchema);
