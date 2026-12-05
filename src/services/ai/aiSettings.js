// The super admin's AI controls as the gateway reads them: cached for a short time so a request does
// not wait on the database, and refreshed at once when the admin saves.
const AiSettings = require("../../models/aiSettingsModel");

const CACHE_MS = 30 * 1000;
let cache = { at: 0, value: null };

function plain(doc) {
  const features = {};
  const raw = doc && doc.features instanceof Map ? Object.fromEntries(doc.features) : (doc && doc.features) || {};
  for (const [key, value] of Object.entries(raw)) {
    features[key] = { enabled: !value || value.enabled !== false, model: String((value && value.model) || "") };
  }
  return {
    enabled: !doc || doc.enabled !== false,
    features,
    monthlyBudgetUsd: doc && Number.isFinite(doc.monthlyBudgetUsd) ? doc.monthlyBudgetUsd : null,
    userDailyBudgetUsd: doc && Number.isFinite(doc.userDailyBudgetUsd) ? doc.userDailyBudgetUsd : null,
    blockedUsers: ((doc && doc.blockedUsers) || []).map(String),
    updatedAt: (doc && doc.updatedAt) || null,
  };
}

/** The controls now (defaults when the admin has never saved any). */
async function current({ fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;
  const doc = await AiSettings.findOne({ key: "global" }).lean();
  cache = { at: Date.now(), value: plain(doc) };
  return cache.value;
}

/** Saves already-checked values ({ enabled, features.<key>, monthlyBudgetUsd, userDailyBudgetUsd }). */
async function update(set, adminId) {
  await AiSettings.updateOne({ key: "global" }, { $set: { ...set, updatedBy: adminId || null } }, { upsert: true });
  return current({ fresh: true });
}

/** Turns AI off (blocked = true) or back on for one customer. */
async function setBlocked(userId, blocked, adminId) {
  const change = blocked ? { $addToSet: { blockedUsers: userId } } : { $pull: { blockedUsers: userId } };
  await AiSettings.updateOne({ key: "global" }, { ...change, $set: { updatedBy: adminId || null } }, { upsert: true });
  return current({ fresh: true });
}

function resetForTests() {
  cache = { at: 0, value: null };
}

module.exports = { current, update, setBlocked, plain, resetForTests, CACHE_MS };
