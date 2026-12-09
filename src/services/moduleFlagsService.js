const ModuleFlags = require("../models/moduleFlagsModel");
const logger = require("../utils/logger");

const MODULES = ["metaAds", "whatsapp", "aiVideo", "rcs", "googleAds"];

const DEFAULT_MESSAGES = Object.freeze({
  metaAds: "Meta Ads is under maintenance. Please try again shortly.",
  whatsapp: "WhatsApp Marketing is under maintenance. Please try again shortly.",
  aiVideo: "AI Video Generation is under maintenance. Please try again shortly.",
  rcs: "RCS Messaging is under maintenance. Please try again shortly.",
  googleAds: "Google Ads is under maintenance. Please try again shortly.",
});

const DEFAULTS = Object.freeze({
  metaAds: true,
  whatsapp: true,
  aiVideo: true,
  rcs: true,
  googleAds: true,
  messages: { ...DEFAULT_MESSAGES },
});

const CACHE_MS = 10 * 1000;
let cache = null;

function merge(stored) {
  const out = {
    metaAds: DEFAULTS.metaAds,
    whatsapp: DEFAULTS.whatsapp,
    aiVideo: DEFAULTS.aiVideo,
    rcs: DEFAULTS.rcs,
    googleAds: DEFAULTS.googleAds,
    messages: { ...DEFAULT_MESSAGES },
    updatedBy: null,
    updatedAt: null,
  };
  if (!stored) return out;
  for (const key of MODULES) {
    if (typeof stored[key] === "boolean") out[key] = stored[key];
  }
  if (stored.messages && typeof stored.messages === "object") {
    for (const key of MODULES) {
      if (typeof stored.messages[key] === "string" && stored.messages[key].trim()) {
        out.messages[key] = stored.messages[key].trim().slice(0, 280);
      }
    }
  }
  // Who last changed Module Controls, and when.
  if (typeof stored.updatedBy === "string" && stored.updatedBy) out.updatedBy = stored.updatedBy;
  if (stored.updatedAt) out.updatedAt = stored.updatedAt;
  return out;
}

async function get({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const stored = await ModuleFlags.findOne({ key: "global" }).lean();
  const value = merge(stored);
  cache = { at: Date.now(), value };
  return value;
}

function peek() {
  return cache ? cache.value : { ...DEFAULTS, messages: { ...DEFAULT_MESSAGES } };
}

function invalidate() {
  cache = null;
}

// What customers' apps see: the switches and messages. Who last changed Module Controls,
// and when, stays on the admin side.
function forApp(flags) {
  const { updatedBy, updatedAt, ...live } = flags || {};
  return live;
}

function broadcast(flags) {
  if (!global.io) return;
  global.io.emit("module:flags", forApp(flags));
  logger.info("module:flags broadcast", {
    metaAds: flags.metaAds,
    whatsapp: flags.whatsapp,
    aiVideo: flags.aiVideo,
    rcs: flags.rcs,
    googleAds: flags.googleAds,
  });
}

async function syncLinkedSettings(flags, changed, admin) {
  // Keep product-specific enabled switches aligned so API guards stay consistent.
  // Only a module whose own switch changed here is synced: AI Video and RCS can also be
  // paused on their own settings pages, and an unrelated write must not turn them back on.
  if (changed.includes("rcs")) {
    try {
      const rcsSettings = require("./rcsSettingsService");
      await rcsSettings.update({ enabled: Boolean(flags.rcs) }, admin);
    } catch (error) {
      logger.warn(`Could not sync RCS enabled flag: ${error.message}`);
    }
  }
  if (changed.includes("aiVideo")) {
    try {
      const aiSettings = require("../modules/aiVideo/aiVideo.settings");
      await aiSettings.update({ enabled: Boolean(flags.aiVideo) }, admin);
    } catch (error) {
      logger.warn(`Could not sync AI Video enabled flag: ${error.message}`);
    }
  }
}

async function update(input, admin) {
  const current = await get({ fresh: true });

  // Write only the paths this request sent, so two admins saving at once do not
  // overwrite each other's flags or messages with a stale copy.
  const patch = {};
  const changed = [];
  for (const key of MODULES) {
    if (typeof input?.[key] === "boolean") {
      patch[key] = input[key];
      if (input[key] !== current[key]) changed.push(key);
    }
  }
  if (input?.messages && typeof input.messages === "object") {
    for (const key of MODULES) {
      if (typeof input.messages[key] === "string") {
        const text = input.messages[key].trim().slice(0, 280);
        patch[`messages.${key}`] = text || DEFAULT_MESSAGES[key];
      }
    }
  }

  if (!Object.keys(patch).length) return current;

  const saved = await ModuleFlags.findOneAndUpdate(
    { key: "global" },
    {
      $set: {
        ...patch,
        updatedBy: (admin && (admin.name || admin.email)) || "admin",
        updatedAt: new Date(),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  invalidate();
  const flags = merge(saved);
  await syncLinkedSettings(flags, changed, admin);
  broadcast(flags);
  return flags;
}

async function setModule(key, enabled, admin) {
  if (!MODULES.includes(key)) {
    const error = new Error(`Unknown module "${key}"`);
    error.status = 400;
    throw error;
  }
  return update({ [key]: Boolean(enabled) }, admin);
}

module.exports = {
  MODULES,
  DEFAULTS,
  DEFAULT_MESSAGES,
  get,
  peek,
  update,
  setModule,
  invalidate,
  broadcast,
  forApp,
};
