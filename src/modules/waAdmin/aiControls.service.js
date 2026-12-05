// Super admin AI controls: turn AI on or off, each feature on or off with its Claude model, the monthly
// and per-customer daily budgets, and customers whose AI is turned off. Every change is in the audit log.
const mongoose = require("mongoose");
const ai = require("../../services/ai/aiGateway");
const aiSettings = require("../../services/ai/aiSettings");
const User = require("../../models/userModel");
const { record } = require("./waAdmin.service");

const MODEL_LABEL = {
  "claude-opus-5-5": "Claude Opus 5.5 (best)",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 (balanced)",
  "claude-haiku-5-5": "Claude Haiku 5.5 (fastest, cheapest)",
};

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== "" ? Number(v) : d);
const switchable = () => Object.keys(ai.FEATURES).filter((f) => !/_test$/.test(f));

async function settings() {
  const s = await aiSettings.current({ fresh: true });
  const blocked = s.blockedUsers.length
    ? await User.find({ _id: { $in: s.blockedUsers } }).select("name mobile email").lean()
    : [];
  return {
    enabled: s.enabled,
    monthlyBudgetUsd: s.monthlyBudgetUsd,
    userDailyBudgetUsd: s.userDailyBudgetUsd,
    // What applies when the admin leaves a budget empty.
    serverMonthlyBudgetUsd: num(process.env.AI_MONTHLY_BUDGET_USD, 150),
    serverUserDailyBudgetUsd: num(process.env.AI_USER_DAILY_BUDGET_USD, 2),
    models: ai.CLAUDE_MODELS().map((id) => ({
      id,
      label: MODEL_LABEL[id] || id,
      inputPerMillionUsd: ai.PRICES[id].in,
      outputPerMillionUsd: ai.PRICES[id].out,
    })),
    features: switchable().map((key) => ({
      key,
      enabled: !s.features[key] || s.features[key].enabled !== false,
      model: (s.features[key] && s.features[key].model) || "",
      effectiveModel: ai.modelFor(key, s),
      source: ai.modelSource(key, s),
      serverModel: ai.modelFor(key),
    })),
    customersOff: blocked.map((u) => ({ userId: String(u._id), name: u.name || null, mobile: u.mobile ?? null, email: u.email || null })),
    updatedAt: s.updatedAt,
  };
}

function budget(value, { min, max, label }) {
  if (value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`${label} must be between $${min} and $${max}, or empty for the server setting.`);
  return Math.round(n * 100) / 100;
}

async function saveSettings(admin, body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("Send the AI settings to change.");
  const before = await aiSettings.current({ fresh: true });
  const set = {};
  const changes = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw bad("enabled must be true or false.");
    set.enabled = body.enabled;
    if (before.enabled !== body.enabled) changes.enabled = body.enabled;
  }
  if (body.features !== undefined) {
    if (!body.features || typeof body.features !== "object" || Array.isArray(body.features)) throw bad("features must be an object.");
    const known = switchable();
    const models = ai.CLAUDE_MODELS();
    for (const [key, value] of Object.entries(body.features)) {
      if (!known.includes(key)) throw bad(`Unknown AI feature: ${key}.`);
      if (!value || typeof value !== "object") throw bad(`Check the settings for ${key}.`);
      if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw bad(`${key}: enabled must be true or false.`);
      if (value.model !== undefined && value.model !== "" && !models.includes(value.model)) {
        throw bad(`${key}: the model must be one of ${models.join(", ")}, or empty for the server setting.`);
      }
      const old = before.features[key] || { enabled: true, model: "" };
      const next = {
        enabled: value.enabled !== undefined ? value.enabled : old.enabled,
        model: value.model !== undefined ? value.model : old.model,
      };
      set[`features.${key}`] = next;
      if (next.enabled !== old.enabled || next.model !== old.model) changes[key] = next;
    }
  }
  if (body.monthlyBudgetUsd !== undefined) {
    set.monthlyBudgetUsd = budget(body.monthlyBudgetUsd, { min: 1, max: 100000, label: "The monthly budget" });
    if (set.monthlyBudgetUsd !== before.monthlyBudgetUsd) changes.monthlyBudgetUsd = { from: before.monthlyBudgetUsd, to: set.monthlyBudgetUsd };
  }
  if (body.userDailyBudgetUsd !== undefined) {
    set.userDailyBudgetUsd = budget(body.userDailyBudgetUsd, { min: 0.01, max: 1000, label: "The daily limit per customer" });
    if (set.userDailyBudgetUsd !== before.userDailyBudgetUsd) changes.userDailyBudgetUsd = { from: before.userDailyBudgetUsd, to: set.userDailyBudgetUsd };
  }
  if (!Object.keys(set).length) throw bad("Nothing to change.");
  await aiSettings.update(set, admin && admin._id);
  if (Object.keys(changes).length) await record(admin, "ai.settings", null, changes);
  return settings();
}

async function setCustomer(admin, userId, body = {}) {
  if (!mongoose.Types.ObjectId.isValid(String(userId || ""))) throw Object.assign(new Error("Customer not found"), { status: 404 });
  if (!body || typeof body.aiEnabled !== "boolean") throw bad("aiEnabled must be true or false.");
  const user = await User.findById(userId).select("_id").lean();
  if (!user) throw Object.assign(new Error("Customer not found"), { status: 404 });
  const before = await aiSettings.current({ fresh: true });
  const wasOff = before.blockedUsers.includes(String(user._id));
  await aiSettings.setBlocked(user._id, !body.aiEnabled, admin && admin._id);
  if (wasOff === body.aiEnabled) await record(admin, body.aiEnabled ? "ai.customer_on" : "ai.customer_off", user._id, {});
  return { userId: String(user._id), aiEnabled: body.aiEnabled };
}

module.exports = { settings, saveSettings, setCustomer, MODEL_LABEL };
