// Super admin AI controls: AI on or off, each feature on or off with its own Claude model, the budgets,
// and customers whose AI is turned off. The gateway obeys them before it calls any AI. No real AI is
// called: Claude and OpenAI are stand-ins.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
let h;
let ai;
let f;
let AiUsage;
let AiSettings;
let Audit;
let settings;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  ai = require("../src/services/ai/aiGateway");
  settings = require("../src/services/ai/aiSettings");
  f = require("./helpers/securityFixtures");
  AiUsage = require("../src/models/aiUsageModel");
  AiSettings = require("../src/models/aiSettingsModel");
  Audit = require("../src/models/whatsappAdminAuditModel");
});

after(async () => {
  if (h) await h.close();
});

beforeEach(async () => {
  if (skip) return;
  for (const k of ["AI_PROVIDER", "AI_MODEL", "AI_MODEL_CHATBOT", "AI_MODEL_AD_COPY", "AI_MONTHLY_BUDGET_USD", "AI_USER_DAILY_BUDGET_USD", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) delete process.env[k];
  ai.resetForTests();
  await AiUsage.deleteMany({});
  await AiSettings.deleteMany({});
});

function fakeClaude() {
  const calls = [];
  const respond = (params) => {
    calls.push(params);
    return {
      model: params.model,
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
  };
  return { calls, messages: { create: async (p) => respond(p) }, beta: { messages: { create: async (p) => respond(p) } }, models: { retrieve: async () => ({}) } };
}

function fakeOpenAI() {
  const calls = [];
  return { calls, chat: { completions: { create: async (body) => { calls.push(body); return { choices: [{ message: { content: "openai" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }; } } } };
}

const req = (extra = {}) => ({ feature: "chatbot", system: "Shop bot.", messages: [{ role: "user", content: "Hi" }], maxTokens: 100, ...extra });

test("the admin's switches stop AI before any provider is called: all AI, one feature (and its test chat), one customer", { skip }, async () => {
  const customer = await f.makeUser({ name: "Blocked shop" });
  const other = await f.makeUser({ name: "Fine shop" });
  const claude = fakeClaude();
  const openai = fakeOpenAI();

  await settings.update({ enabled: false });
  await assert.rejects(ai.complete(req(), { anthropic: claude }), (e) => e.status === 503 && e.code === "off");
  await assert.rejects(ai.complete(req(), { openai }), (e) => e.status === 503 && e.code === "off", "the OpenAI fallback is off too");

  await settings.update({ enabled: true, "features.chatbot": { enabled: false, model: "" } });
  await assert.rejects(ai.complete(req(), { anthropic: claude }), (e) => e.code === "feature_off");
  await assert.rejects(ai.complete(req({ feature: "chatbot_test" }), { anthropic: claude }), (e) => e.code === "feature_off", "the test chat follows its feature");
  assert.equal((await ai.complete(req({ feature: "ad_copy" }), { anthropic: claude })).text, "ok", "other features still answer");

  await settings.setBlocked(customer._id, true);
  await assert.rejects(ai.complete(req({ feature: "ad_copy", userId: customer._id }), { anthropic: claude }), (e) => e.status === 403 && e.code === "user_off");
  assert.equal((await ai.complete(req({ feature: "ad_copy", userId: other._id }), { anthropic: claude })).text, "ok");
  await settings.setBlocked(customer._id, false);
  assert.equal((await ai.complete(req({ feature: "ad_copy", userId: customer._id }), { anthropic: claude })).text, "ok", "turned back on");

  assert.equal(claude.calls.length, 3, "Claude was only called for allowed requests");
  assert.equal(openai.calls.length, 0);
});

test("the admin's model wins over the server's, a test chat uses its feature's model, and empty means the server's", { skip }, async () => {
  process.env.AI_MODEL_CHATBOT = "claude-haiku-5-5";
  const claude = fakeClaude();
  await ai.complete(req(), { anthropic: claude });
  assert.equal(claude.calls[0].model, "claude-haiku-5-5", "server setting while the admin has none");

  await settings.update({ "features.chatbot": { enabled: true, model: "claude-sonnet-5-5" } });
  await ai.complete(req(), { anthropic: claude });
  await ai.complete(req({ feature: "chatbot_test" }), { anthropic: claude });
  assert.equal(claude.calls[1].model, "claude-sonnet-5-5");
  assert.equal(claude.calls[2].model, "claude-sonnet-5-5");
  const s = await settings.current();
  assert.equal(ai.modelSource("chatbot", s), "admin");
  assert.equal(ai.modelSource("ad_copy", s), "default");

  await settings.update({ "features.chatbot": { enabled: true, model: "" } });
  await ai.complete(req(), { anthropic: claude });
  assert.equal(claude.calls[3].model, "claude-haiku-5-5");
});

test("the admin's budgets replace the server's: a used-up monthly or daily budget is a 429 for Claude-only requests", { skip }, async () => {
  const customer = await f.makeUser({ name: "Spender" });
  const claude = fakeClaude();
  await AiUsage.create({ provider: "anthropic", feature: "chatbot", model: "claude-opus-5-5", userId: customer._id, costUsd: 1.5 });
  // Server default is $2 a day per customer: allowed.
  await ai.complete(req({ userId: customer._id }), { anthropic: claude });
  await settings.update({ userDailyBudgetUsd: 1 });
  ai.resetForTests();
  await assert.rejects(ai.complete(req({ userId: customer._id, tools: [{ name: "x", input_schema: { type: "object" } }] }), { anthropic: claude }), (e) => e.status === 429);
  await settings.update({ userDailyBudgetUsd: null, monthlyBudgetUsd: 1 });
  ai.resetForTests();
  await assert.rejects(ai.complete(req({ tools: [{ name: "x", input_schema: { type: "object" } }] }), { anthropic: claude }), (e) => e.status === 429 && /monthly/.test(e.message));
  const status = await ai.status({ anthropic: claude });
  assert.equal(status.budget.monthlyUsd, 1);
  assert.equal(status.budget.userDailyUsd, 2);
});

test("HTTP: WA_ADMIN only; settings are checked, saved, audited and shown; a customer's AI can be turned off and on", { skip }, async () => {
  const admin = await f.makeAdmin({ name: "Root" });
  const customer = await f.makeUser({ name: "Chai Shop" });
  const token = f.tokenFor(admin);
  assert.equal((await h.call("GET", "/api/admin/whatsapp/ai/settings", { token: f.tokenFor(customer) })).status, 401);
  assert.equal((await h.call("PUT", "/api/admin/whatsapp/ai/settings", { token: f.tokenFor(customer), body: { enabled: false } })).status, 401);

  const first = await h.call("GET", "/api/admin/whatsapp/ai/settings", { token });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.data.enabled, true);
  assert.equal(first.body.data.serverMonthlyBudgetUsd, 150);
  assert.ok(first.body.data.features.some((x) => x.key === "wa_assistant" && x.enabled && x.effectiveModel === "claude-opus-5-5"));
  assert.ok(!first.body.data.features.some((x) => x.key === "chatbot_test"), "test chats follow their feature");
  assert.deepEqual(first.body.data.models.map((m) => m.id).sort(), ["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);

  for (const body of [
    { enabled: "no" },
    { features: { spaceship: { enabled: false } } },
    { features: { chatbot: { model: "gpt-4o" } } },
    { features: { chatbot: { enabled: "off" } } },
    { monthlyBudgetUsd: 0 },
    { userDailyBudgetUsd: -1 },
    {},
  ]) {
    const res = await h.call("PUT", "/api/admin/whatsapp/ai/settings", { token, body });
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.text}`);
  }

  const saved = await h.call("PUT", "/api/admin/whatsapp/ai/settings", {
    token,
    body: { features: { chatbot: { model: "claude-haiku-5-5" }, ads_agent: { enabled: false } }, monthlyBudgetUsd: 80, userDailyBudgetUsd: "" },
  });
  assert.equal(saved.status, 200, saved.text);
  const chatbot = saved.body.data.features.find((x) => x.key === "chatbot");
  assert.deepEqual([chatbot.model, chatbot.effectiveModel, chatbot.source, chatbot.enabled], ["claude-haiku-5-5", "claude-haiku-5-5", "admin", true]);
  assert.equal(saved.body.data.features.find((x) => x.key === "ads_agent").enabled, false);
  assert.equal(saved.body.data.monthlyBudgetUsd, 80);
  assert.equal(saved.body.data.userDailyBudgetUsd, null);
  const log = await Audit.findOne({ action: "ai.settings" }).lean();
  assert.equal(log.adminName, "Root");
  assert.deepEqual(Object.keys(log.details).sort(), ["ads_agent", "chatbot", "monthlyBudgetUsd"]);

  assert.equal((await h.call("PUT", `/api/admin/whatsapp/ai/customers/${customer._id}`, { token, body: { aiEnabled: "x" } })).status, 400);
  assert.equal((await h.call("PUT", "/api/admin/whatsapp/ai/customers/64b000000000000000000999", { token, body: { aiEnabled: false } })).status, 404);
  const off = await h.call("PUT", `/api/admin/whatsapp/ai/customers/${customer._id}`, { token, body: { aiEnabled: false } });
  assert.equal(off.status, 200, off.text);
  const shown = await h.call("GET", "/api/admin/whatsapp/ai/settings", { token });
  assert.deepEqual(shown.body.data.customersOff.map((c) => c.name), ["Chai Shop"]);
  await AiUsage.create({ provider: "anthropic", feature: "chatbot", model: "claude-haiku-5-5", userId: customer._id, costUsd: 0.01 });
  const usage = await h.call("GET", "/api/admin/whatsapp/ai/usage?days=7", { token });
  assert.equal(usage.body.data.topCustomers[0].aiEnabled, false);
  assert.ok(await Audit.findOne({ action: "ai.customer_off", userId: customer._id }).lean());
  await h.call("PUT", `/api/admin/whatsapp/ai/customers/${customer._id}`, { token, body: { aiEnabled: true } });
  assert.equal((await AiSettings.findOne({ key: "global" }).lean()).blockedUsers.length, 0);
  const st = await h.call("GET", "/api/admin/whatsapp/ai/status", { token });
  assert.equal(st.body.data.aiEnabled, true);
  assert.deepEqual(st.body.data.featuresOff, ["ads_agent"]);
  assert.equal(st.body.data.features.chatbot, "claude-haiku-5-5");
});
