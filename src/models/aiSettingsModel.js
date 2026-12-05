const mongoose = require("mongoose");

// The super admin's live AI controls: one document (key "global"). An empty model or budget falls back
// to the server environment (AI_MODEL_<FEATURE>, AI_MODEL, AI_MONTHLY_BUDGET_USD, AI_USER_DAILY_BUDGET_USD).
const featureSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: true },
    // A Claude model id, or "" for the server's setting.
    model: { type: String, default: "" },
  },
  { _id: false }
);

const aiSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "global", unique: true },
    // Off stops every AI feature (Claude and the OpenAI fallback).
    enabled: { type: Boolean, default: true },
    features: { type: Map, of: featureSchema, default: {} },
    monthlyBudgetUsd: { type: Number, default: null },
    userDailyBudgetUsd: { type: Number, default: null },
    // Customers whose AI features are turned off.
    blockedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "userModel" }],
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "userModel" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("aiSettings", aiSettingsSchema);
