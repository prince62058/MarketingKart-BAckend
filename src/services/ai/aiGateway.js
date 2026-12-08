// AI gateway: every AI feature in MarketingKart asks for text through complete().
//
// Claude (Anthropic API) answers when ANTHROPIC_API_KEY is set on the server. The older OpenAI
// path stays as a fallback: when Claude is not configured, fails, refuses, or the AI budget is used
// up, the request goes to OpenAI if OPENAI_API_KEY is set, so no feature stops working.
//
// Every request is written to aiUsage with its tokens and list-price cost, and two caps protect the
// Claude credit:
//   AI_MONTHLY_BUDGET_USD     all Claude spend this calendar month (default 150)
//   AI_USER_DAILY_BUDGET_USD  one customer's Claude spend today (default 2)
//
// Models: AI_MODEL sets the default for every feature (default claude-opus-5-5) and
// AI_MODEL_<FEATURE> overrides one feature, e.g. AI_MODEL_CHATBOT=claude-haiku-5-5.
// AI_PROVIDER=openai keeps everything on OpenAI; AI_PROVIDER=off turns AI off.
//
// The super admin's live controls (aiSettings) come first: AI on or off, each feature on or off with
// its own model, the two budgets, and customers whose AI is turned off. Empty values use the above.
const AnthropicSdk = require("@anthropic-ai/sdk");
const OpenAI = require("openai");
const AiUsage = require("../../models/aiUsageModel");
const aiSettings = require("./aiSettings");
const logger = require("../../utils/logger");

const Anthropic = AnthropicSdk.default || AnthropicSdk;

// US$ per million tokens, list prices (Anthropic 2026-11). Cache writes are 1.25x input (5-minute TTL).
const PRICES = {
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-4o-mini": { in: 0.15, out: 0.6 },
  "gpt-4o": { in: 2.5, out: 10 },
};

// Per-feature defaults: how hard Claude thinks, and the room it gets for thinking plus the answer.
const FEATURES = {
  chatbot: { effort: "low", headroom: 2000 },
  chatbot_test: { effort: "low", headroom: 2000 },
  ad_copy: { effort: "medium", headroom: 4000 },
  ad_media: { effort: "medium", headroom: 4000 },
  interests: { effort: "low", headroom: 1500 },
  campaign_name: { effort: "low", headroom: 1500 },
  template_writer: { effort: "low", headroom: 2000 },
  video_script: { effort: "low", headroom: 2000 },
  developer_chat: { effort: "low", headroom: 2000 },
  ads_agent: { effort: "medium", headroom: 8000 },
  ads_review: { effort: "low", headroom: 3000 },
  wa_assistant: { effort: "medium", headroom: 6000 },
};
const DEFAULT_MODEL = "claude-opus-5-5";
// A dry run (e.g. chatbot_test) follows its live feature's switch and model.
const baseFeature = (feature) => String(feature).replace(/_test$/, "");
// Models that accept the server-side refusal fallback ("default" picks the rescue model by category).
const FALLBACK_CAPABLE = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5"]);

class AiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// A provider's own error (a bad or rotated key gives 401/403, an outage 5xx) is the server's problem,
// never the caller's: it must not reach the panel as a 401, which would sign the customer out.
function forClient(error) {
  if (error instanceof AiError) return error;
  const busy = [429, 529].includes(Number(error?.status)); // 529: Anthropic is overloaded
  const out = new AiError(busy ? 429 : 502, busy ? "The AI is busy right now. Please try again in a minute." : "The AI could not answer. Please try again.", busy ? "provider_busy" : "provider_error");
  out.cause = error;
  return out;
}

const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== "" ? Number(v) : d);

function providerMode() {
  const mode = String(process.env.AI_PROVIDER || "").toLowerCase();
  if (mode === "off" || mode === "openai") return mode;
  return "auto";
}

const CLAUDE_MODELS = () => Object.keys(PRICES).filter((m) => m.startsWith("claude-"));

/** Where a feature's model comes from: the super admin's choice, the server environment, or the default. */
function modelSource(feature, settings) {
  const chosen = settings && settings.features && settings.features[baseFeature(feature)];
  if (chosen && chosen.model && CLAUDE_MODELS().includes(chosen.model)) return "admin";
  const key = `AI_MODEL_${String(feature).toUpperCase()}`;
  if (process.env[key] || process.env[`AI_MODEL_${baseFeature(feature).toUpperCase()}`] || process.env.AI_MODEL) return "env";
  return "default";
}

function modelFor(feature, settings) {
  const chosen = settings && settings.features && settings.features[baseFeature(feature)];
  if (chosen && chosen.model && CLAUDE_MODELS().includes(chosen.model)) return chosen.model;
  const key = `AI_MODEL_${String(feature).toUpperCase()}`;
  // A dry run (e.g. chatbot_test) uses the same model as the live feature unless it has its own setting.
  if (!process.env[key] && /_test$/.test(String(feature))) return modelFor(String(feature).replace(/_test$/, ""));
  return String(process.env[key] || process.env.AI_MODEL || DEFAULT_MODEL).trim();
}

function priceOf(model, usage) {
  const p = PRICES[model];
  if (!p) return 0;
  const cost =
    (usage.inputTokens * p.in +
      usage.outputTokens * p.out +
      usage.cacheReadTokens * (p.cacheRead ?? p.in) +
      usage.cacheWriteTokens * (p.cacheWrite ?? p.in)) /
    1e6;
  return Math.round(cost * 1e6) / 1e6;
}

let anthropicClient = null;
function anthropic() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  anthropicClient = anthropicClient || new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1 });
  return anthropicClient;
}
let openaiClient = null;
function openai() {
  if (!process.env.OPENAI_API_KEY) return null;
  openaiClient = openaiClient || new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return openaiClient;
}

/* ------------------------------------------------------------------ budget */
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); };
const dayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
let monthCache = { at: 0, month: 0, usd: 0 };

async function claudeSpend(match) {
  const [row] = await AiUsage.aggregate([
    { $match: { provider: "anthropic", ...match } },
    { $group: { _id: null, usd: { $sum: "$costUsd" } } },
  ]);
  return row?.usd || 0;
}

async function monthSpend() {
  const month = monthStart().getTime();
  if (monthCache.month !== month || Date.now() - monthCache.at > 60 * 1000) {
    monthCache = { at: Date.now(), month, usd: await claudeSpend({ createdAt: { $gte: new Date(month) } }) };
  }
  return monthCache.usd;
}

const monthlyBudget = (settings) => (settings && settings.monthlyBudgetUsd != null ? settings.monthlyBudgetUsd : num(process.env.AI_MONTHLY_BUDGET_USD, 150));
const userDailyBudget = (settings) => (settings && settings.userDailyBudgetUsd != null ? settings.userDailyBudgetUsd : num(process.env.AI_USER_DAILY_BUDGET_USD, 2));

/** Why Claude may not be used for this request right now, or null. */
async function budgetBlock(userId, settings) {
  const monthly = monthlyBudget(settings);
  if ((await monthSpend()) >= monthly) return "The monthly AI budget is used up";
  if (userId) {
    const daily = userDailyBudget(settings);
    const today = await claudeSpend({ userId, createdAt: { $gte: dayStart() } });
    if (today >= daily) return "Today's AI limit for this account is used up";
  }
  return null;
}

/* ------------------------------------------------------------------ message shapes */
// Callers pass OpenAI-style messages: content is a string or parts of {type:"text"} and
// {type:"image_url", image_url:{url}} (https or a base64 data URL).
function partsToClaude(content) {
  if (typeof content === "string") return content;
  return (content || []).map((part) => {
    if (part?.type === "image_url") {
      const url = String(part.image_url?.url || part.url || "");
      const m = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(url);
      if (m) return { type: "image", source: { type: "base64", media_type: m[1].toLowerCase(), data: m[2] } };
      return { type: "image", source: { type: "url", url } };
    }
    return { type: "text", text: String(part?.text ?? "") };
  });
}

function toClaudeMessages(messages) {
  const out = (messages || [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant"))
    .map((m) => ({ role: m.role, content: partsToClaude(m.content) }));
  while (out.length && out[0].role !== "user") out.shift(); // the first turn must be the customer's
  return out;
}

function textOf(response) {
  return (response.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

/** Pulls the first JSON object out of a reply that may carry extra text around it. */
function parseJsonLoose(text) {
  const raw = String(text || "").trim();
  try { return JSON.parse(raw); } catch (_) { /* fall through */ }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch (_) { /* fall through */ }
  }
  return null;
}

/* ------------------------------------------------------------------ providers */
async function viaClaude(client, req, model) {
  const feature = FEATURES[req.feature] || { effort: "medium", headroom: 3000 };
  const outputConfig = { effort: req.effort || feature.effort };
  const schema = req.json && typeof req.json === "object" ? req.json : null;
  if (schema) outputConfig.format = { type: "json_schema", schema };
  const system = req.json && !schema
    ? `${req.system}\n\nReply with one JSON object only, no other text.`
    : req.system;

  const params = {
    model,
    // Opus 5.5 always thinks; give it room for that on top of the visible answer.
    max_tokens: Math.min(16000, (req.maxTokens || 800) + feature.headroom),
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    // A tool-using caller keeps its own Claude-shaped turns (tool_use / tool_result blocks, and the
    // thinking blocks that came with them), passed back unchanged.
    messages: req.claudeMessages || toClaudeMessages(req.messages),
    output_config: outputConfig,
  };
  if (Array.isArray(req.tools) && req.tools.length) {
    params.tools = req.tools;
    if (req.toolChoice) params.tool_choice = req.toolChoice;
  }
  if (!params.messages.length) throw new AiError(400, "Nothing to send to the AI", "empty");

  let response;
  if (FALLBACK_CAPABLE.has(model)) {
    response = await client.beta.messages.create(
      { ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" },
      { timeout: req.timeoutMs || 60000 }
    );
  } else {
    response = await client.messages.create(params, { timeout: req.timeoutMs || 60000 });
  }

  const u = response.usage || {};
  const usage = {
    inputTokens: u.input_tokens || 0,
    outputTokens: u.output_tokens || 0,
    cacheReadTokens: u.cache_read_input_tokens || 0,
    cacheWriteTokens: u.cache_creation_input_tokens || 0,
  };
  const servedBy = response.model || model;
  if (response.stop_reason === "refusal") {
    const err = new AiError(422, "The AI declined this request", "refusal");
    err.usage = usage;
    err.model = servedBy;
    throw err;
  }
  const text = textOf(response);
  return {
    text,
    json: req.json ? parseJsonLoose(text) : null,
    usage,
    model: servedBy,
    truncated: response.stop_reason === "max_tokens",
    content: response.content || [],
    stopReason: response.stop_reason,
  };
}

async function viaOpenAI(client, req) {
  const legacy = req.legacy || {};
  const model = legacy.model || "gpt-4o-mini";
  const body = {
    model,
    messages: [{ role: "system", content: req.system }, ...(req.messages || [])],
  };
  if (legacy.temperature !== undefined) body.temperature = legacy.temperature;
  if (req.maxTokens) body.max_tokens = req.maxTokens;
  if (req.json) body.response_format = { type: "json_object" };
  const completion = await client.chat.completions.create(body, legacy.timeout ? { timeout: legacy.timeout } : undefined);
  const text = String(completion.choices?.[0]?.message?.content || "").trim();
  const usage = {
    inputTokens: completion.usage?.prompt_tokens || 0,
    outputTokens: completion.usage?.completion_tokens || 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  return { text, json: req.json ? parseJsonLoose(text) : null, usage, model };
}

async function record(row) {
  try {
    await AiUsage.create(row);
    if (row.provider === "anthropic") monthCache.usd += row.costUsd || 0;
  } catch (error) {
    logger.error(`[AI] could not record usage: ${error.message}`);
  }
}

/**
 * complete(request, clients?) -> { text, json, provider, model, usage, costUsd }
 *
 * request: { feature, userId?, system, messages, maxTokens?, json?: true | JSONSchema,
 *            effort?, timeoutMs?, legacy?: { model, temperature, timeout },
 *            tools?, toolChoice?, claudeMessages? }
 * A request with tools runs on Claude only (no OpenAI fallback) and its result also carries
 * content (Claude's blocks) and stopReason.
 * clients: { anthropic?, openai? } stand-ins for tests; an injected openai client alone means
 *          the request goes to that client.
 *
 * Throws AiError: 503 when no AI is available, 429 when only Claude was possible and its budget
 * is used up, or the provider's own error when the last provider tried fails.
 */
async function complete(req, clients = {}) {
  if (!req || !req.feature || !req.system) throw new AiError(400, "AI request is missing feature or system", "bad_request");
  const mode = providerMode();
  if (mode === "off") throw new AiError(503, "AI is turned off on this server", "off");
  // The super admin's switches. A problem reading them never stops AI: the server settings apply then.
  const settings = await aiSettings.current().catch((error) => {
    logger.error(`[AI] could not read the AI controls: ${error.message}`);
    return null;
  });
  if (settings) {
    if (settings.enabled === false) throw new AiError(503, "AI is turned off right now. Please try again later.", "off");
    const feature = settings.features[baseFeature(req.feature)];
    if (feature && feature.enabled === false) throw new AiError(503, "This AI feature is turned off right now. Please try again later.", "feature_off");
    if (req.userId && settings.blockedUsers.includes(String(req.userId))) throw new AiError(403, "AI features are turned off for this account. Please contact support.", "user_off");
  }

  const injectedOpenAI = clients.openai || null;
  const claudeClient = mode === "openai" || (injectedOpenAI && !clients.anthropic) ? null : clients.anthropic || anthropic();
  const openaiClientNow = injectedOpenAI || (mode !== "off" ? openai() : null);
  const userId = req.userId || null;
  let claudeProblem = null;

  if (claudeClient) {
    const blocked = await budgetBlock(userId, settings).catch(() => null);
    if (blocked) {
      claudeProblem = new AiError(429, blocked, "budget");
    } else {
      const model = modelFor(req.feature, settings);
      try {
        const out = await viaClaude(claudeClient, req, model);
        const costUsd = priceOf(out.model, out.usage);
        await record({ userId, feature: req.feature, provider: "anthropic", model: out.model, ...out.usage, costUsd });
        return { ...out, provider: "anthropic", costUsd };
      } catch (error) {
        claudeProblem = error;
        const usage = error.usage || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
        await record({ userId, feature: req.feature, provider: "anthropic", model: error.model || model, ...usage, costUsd: priceOf(error.model || model, usage), ok: false, error: String(error.message || error).slice(0, 300) });
        logger.error(`[AI] Claude failed for ${req.feature}: ${error.message}`);
      }
    }
  }

  if (openaiClientNow && !(Array.isArray(req.tools) && req.tools.length)) {
    try {
      const out = await viaOpenAI(openaiClientNow, req);
      const costUsd = priceOf(out.model, out.usage);
      if (!injectedOpenAI) await record({ userId, feature: req.feature, provider: "openai", model: out.model, ...out.usage, costUsd });
      return { ...out, provider: "openai", costUsd };
    } catch (error) {
      if (!injectedOpenAI) await record({ userId, feature: req.feature, provider: "openai", model: req.legacy?.model || "gpt-4o-mini", ok: false, error: String(error.message || error).slice(0, 300) });
      throw forClient(error);
    }
  }

  if (claudeProblem) throw forClient(claudeProblem);
  if (Array.isArray(req.tools) && req.tools.length) throw new AiError(503, "This AI feature runs on Claude, which is not set up on the server", "needs_claude");
  throw new AiError(503, "AI is not configured on the server", "not_configured");
}

/** For the super admin: is a Claude key set, and does it work? Makes one free models call. */
async function status(clients = {}) {
  const client = clients.anthropic || anthropic();
  const settings = await aiSettings.current().catch(() => null);
  const defaultModel = modelFor("default");
  const features = Object.fromEntries(Object.keys(FEATURES).map((f) => [f, modelFor(f, settings)]));
  const monthly = monthlyBudget(settings);
  const spent = await monthSpend().catch(() => 0);
  const base = {
    provider: providerMode() === "openai" ? "openai" : client ? "anthropic" : process.env.OPENAI_API_KEY ? "openai" : "none",
    claudeKeySet: Boolean(client),
    openaiFallback: Boolean(process.env.OPENAI_API_KEY),
    defaultModel,
    features,
    budget: { monthlyUsd: monthly, spentThisMonthUsd: Math.round(spent * 100) / 100, userDailyUsd: userDailyBudget(settings) },
    aiEnabled: !settings || settings.enabled !== false,
    featuresOff: settings ? Object.keys(settings.features).filter((f) => settings.features[f].enabled === false) : [],
    customersOff: settings ? settings.blockedUsers.length : 0,
  };
  if (!client) return { ...base, check: { ok: false, error: "ANTHROPIC_API_KEY is not set on the server" } };
  try {
    await client.models.retrieve(defaultModel);
    return { ...base, check: { ok: true } };
  } catch (error) {
    const auth = error instanceof Anthropic.AuthenticationError || error?.status === 401;
    return { ...base, check: { ok: false, error: auth ? "The Claude API key was rejected: it may be expired, deleted or mistyped. Check it under Keys in Claude Console." : String(error.message || error).slice(0, 200) } };
  }
}

/** True when some AI provider could answer (Claude, or the OpenAI fallback). */
function available() {
  const mode = providerMode();
  if (mode === "off") return false;
  if (mode === "openai") return Boolean(process.env.OPENAI_API_KEY);
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);
}

function resetForTests() {
  anthropicClient = null;
  openaiClient = null;
  monthCache = { at: 0, month: 0, usd: 0 };
  aiSettings.resetForTests();
}

module.exports = { complete, status, available, modelFor, modelSource, monthlyBudget, userDailyBudget, CLAUDE_MODELS, priceOf, parseJsonLoose, toClaudeMessages, AiError, PRICES, FEATURES, resetForTests };
