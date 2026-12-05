// AI gateway: Claude answers through it, every request is metered, the budget caps hold, and the
// OpenAI path takes over when Claude can't answer. No real API is called: Claude and OpenAI are
// stand-ins that record what they were sent.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
let h;
let ai;
let AiUsage;
let f;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  ai = require("../src/services/ai/aiGateway");
  AiUsage = require("../src/models/aiUsageModel");
  f = require("./helpers/securityFixtures");
});

after(async () => {
  if (h) await h.close();
});

beforeEach(async () => {
  if (skip) return;
  for (const k of ["AI_PROVIDER", "AI_MODEL", "AI_MODEL_CHATBOT", "AI_MONTHLY_BUDGET_USD", "AI_USER_DAILY_BUDGET_USD", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) delete process.env[k];
  ai.resetForTests();
  await AiUsage.deleteMany({});
});

function fakeClaude(reply = {}) {
  const calls = [];
  const respond = (params, beta) => {
    calls.push({ ...params, beta });
    if (reply.throw) throw reply.throw;
    return {
      model: params.model,
      stop_reason: reply.stop_reason || "end_turn",
      content: [{ type: "thinking", thinking: "" }, { type: "text", text: reply.text ?? "Hello from Claude" }],
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    };
  };
  return {
    calls,
    messages: { create: async (p) => respond(p, false) },
    beta: { messages: { create: async (p) => respond(p, true) } },
    models: { retrieve: async () => { if (reply.retrieveThrows) throw reply.retrieveThrows; return { id: "claude-opus-5-5" }; } },
  };
}

function fakeOpenAI(text = "Hello from OpenAI") {
  const calls = [];
  return {
    calls,
    chat: { completions: { create: async (body) => { calls.push(body); return { choices: [{ message: { content: text } }], usage: { prompt_tokens: 50, completion_tokens: 10 } }; } } },
  };
}

const req = (extra = {}) => ({ feature: "chatbot", system: "You are a shop bot.", messages: [{ role: "user", content: "Price?" }], maxTokens: 300, ...extra });

test("Claude answers on Opus 5.5 with the refusal fallback, low effort for chat, and a cached system prompt", { skip }, async () => {
  const claude = fakeClaude();
  const out = await ai.complete(req({ userId: null }), { anthropic: claude });
  assert.equal(out.provider, "anthropic");
  assert.equal(out.text, "Hello from Claude");
  const sent = claude.calls[0];
  assert.equal(sent.model, "claude-opus-5-5");
  assert.equal(sent.beta, true);
  assert.deepEqual(sent.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(sent.fallbacks, "default");
  assert.equal(sent.output_config.effort, "low");
  assert.equal(sent.system[0].cache_control.type, "ephemeral");
  assert.equal(sent.temperature, undefined, "no sampling parameters");
  assert.ok(sent.max_tokens > 300, "room for thinking on top of the answer");
  // 1000 in x $4 + 200 out x $20 per million
  assert.equal(out.costUsd, 0.008);
  const row = await AiUsage.findOne({}).lean();
  assert.equal(row.provider, "anthropic");
  assert.equal(row.feature, "chatbot");
  assert.equal(row.costUsd, 0.008);
});

test("a JSON schema becomes structured output, and photos become Claude image blocks", { skip }, async () => {
  const claude = fakeClaude({ text: '{"name":"Diwali Flash Sale"}' });
  const schema = { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false };
  const out = await ai.complete(
    req({
      feature: "ad_media",
      json: schema,
      messages: [
        { role: "assistant", content: "earlier bot line is dropped: first turn must be the customer's" },
        { role: "user", content: [{ type: "text", text: "Write ad" }, { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJD" } }, { type: "image_url", image_url: { url: "https://cdn.example.com/a.png" } }] },
      ],
    }),
    { anthropic: claude }
  );
  assert.deepEqual(out.json, { name: "Diwali Flash Sale" });
  const sent = claude.calls[0];
  assert.deepEqual(sent.output_config.format, { type: "json_schema", schema });
  assert.equal(sent.output_config.effort, "medium");
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0].role, "user");
  assert.deepEqual(sent.messages[0].content[1], { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } });
  assert.deepEqual(sent.messages[0].content[2], { type: "image", source: { type: "url", url: "https://cdn.example.com/a.png" } });
});

test("a feature can be moved to another model; Haiku goes without the fallback beta", { skip }, async () => {
  process.env.AI_MODEL_CHATBOT = "claude-haiku-5-5";
  const claude = fakeClaude();
  const out = await ai.complete(req(), { anthropic: claude });
  assert.equal(claude.calls[0].model, "claude-haiku-5-5");
  assert.equal(claude.calls[0].beta, false);
  assert.equal(claude.calls[0].fallbacks, undefined);
  assert.equal(out.costUsd, 0.0002); // 1000 x $0.10 + 200 x $0.50 per million
});

test("a refusal or a Claude error falls back to OpenAI, and both are recorded", { skip }, async () => {
  process.env.OPENAI_API_KEY = "unit";
  const openai = fakeOpenAI();
  const refusal = await ai.complete(req(), { anthropic: fakeClaude({ stop_reason: "refusal" }), openai });
  assert.equal(refusal.provider, "openai");
  assert.equal(openai.calls[0].model, "gpt-4o-mini");
  const err = Object.assign(new Error("overloaded"), { status: 529 });
  const failed = await ai.complete(req(), { anthropic: fakeClaude({ throw: err }), openai });
  assert.equal(failed.provider, "openai");
  const claudeRows = await AiUsage.find({ provider: "anthropic" }).lean();
  assert.equal(claudeRows.length, 2);
  assert.ok(claudeRows.every((r) => r.ok === false));
});

test("the monthly budget stops Claude: OpenAI takes over, or a 429 when there is no fallback", { skip }, async () => {
  process.env.AI_MONTHLY_BUDGET_USD = "0.01";
  await AiUsage.create({ provider: "anthropic", feature: "chatbot", model: "claude-opus-5-5", costUsd: 0.02 });
  ai.resetForTests();
  const claude = fakeClaude();
  await assert.rejects(ai.complete(req(), { anthropic: claude }), (e) => e.status === 429);
  assert.equal(claude.calls.length, 0, "Claude was not called");
  process.env.OPENAI_API_KEY = "unit";
  const out = await ai.complete(req(), { anthropic: claude, openai: fakeOpenAI() });
  assert.equal(out.provider, "openai");
});

test("one customer's daily cap does not block other customers", { skip }, async () => {
  process.env.AI_USER_DAILY_BUDGET_USD = "0.01";
  const heavy = await f.makeUser({ name: "Heavy user" });
  const light = await f.makeUser({ name: "Light user" });
  await AiUsage.create({ provider: "anthropic", feature: "chatbot", model: "claude-opus-5-5", userId: heavy._id, costUsd: 0.05 });
  await assert.rejects(ai.complete(req({ userId: heavy._id }), { anthropic: fakeClaude() }), (e) => e.status === 429 && /Today/.test(e.message));
  const ok = await ai.complete(req({ userId: light._id }), { anthropic: fakeClaude() });
  assert.equal(ok.provider, "anthropic");
});

test("no provider configured is a 503; AI_PROVIDER=off turns AI off", { skip }, async () => {
  await assert.rejects(ai.complete(req()), (e) => e.status === 503);
  assert.equal(ai.available(), false);
  process.env.ANTHROPIC_API_KEY = "unit";
  assert.equal(ai.available(), true);
  process.env.AI_PROVIDER = "off";
  assert.equal(ai.available(), false);
  await assert.rejects(ai.complete(req(), { anthropic: fakeClaude() }), (e) => e.status === 503);
});

test("status reports a working key, a rejected key, and a missing key without exposing it", { skip }, async () => {
  const good = await ai.status({ anthropic: fakeClaude() });
  assert.equal(good.check.ok, true);
  assert.equal(good.defaultModel, "claude-opus-5-5");
  assert.equal(good.features.chatbot, "claude-opus-5-5");
  const bad = await ai.status({ anthropic: fakeClaude({ retrieveThrows: Object.assign(new Error("invalid x-api-key"), { status: 401 }) }) });
  assert.equal(bad.check.ok, false);
  assert.match(bad.check.error, /Claude Console/);
  const none = await ai.status();
  assert.equal(none.claudeKeySet, false);
  assert.match(none.check.error, /ANTHROPIC_API_KEY/);
  assert.ok(!JSON.stringify(none).includes("unit"), "no key in the response");
});

test("super admin AI routes: WA_ADMIN only, and usage adds up by feature, model and customer", { skip }, async () => {
  const admin = await f.makeAdmin({ name: "Root" });
  const customer = await f.makeUser({ name: "Shop" });
  await AiUsage.create([
    { provider: "anthropic", feature: "chatbot", model: "claude-opus-5-5", userId: customer._id, inputTokens: 1000, outputTokens: 200, costUsd: 0.008 },
    { provider: "anthropic", feature: "ad_copy", model: "claude-opus-5-5", userId: customer._id, inputTokens: 2000, outputTokens: 500, costUsd: 0.018 },
    { provider: "openai", feature: "chatbot", model: "gpt-4o-mini", costUsd: 0.0001, ok: false },
  ]);
  assert.equal((await h.call("GET", "/api/admin/whatsapp/ai/usage", { token: f.tokenFor(customer) })).status, 401);
  const res = await h.call("GET", "/api/admin/whatsapp/ai/usage?days=7", { token: f.tokenFor(admin) });
  assert.equal(res.status, 200, res.text);
  const d = res.body.data;
  assert.equal(d.providers.anthropic.requests, 2);
  assert.equal(d.providers.anthropic.costUsd, 0.026);
  assert.equal(d.providers.openai.failed, 1);
  assert.equal(d.features[0].feature, "ad_copy");
  assert.equal(d.topCustomers[0].name, "Shop");
  assert.equal(d.topCustomers[0].costUsd, 0.026);
  const st = await h.call("GET", "/api/admin/whatsapp/ai/status", { token: f.tokenFor(admin) });
  assert.equal(st.status, 200, st.text);
  assert.equal(st.body.data.claudeKeySet, false);
});

test("the campaign name helper uses the gateway and maps a used-up budget to a 429", { skip }, async () => {
  const customer = await f.makeUser({ name: "Shop" });
  const real = ai.complete;
  try {
    ai.complete = async (r) => {
      assert.equal(r.feature, "campaign_name");
      assert.equal(String(r.userId), String(customer._id));
      return { json: { name: "Diwali Flash Sale - VIP" }, text: "" };
    };
    const ok = await h.call("POST", "/api/whatsapp/campaigns/ai-fill", { token: f.tokenFor(customer), body: { prompt: "diwali sale vip" } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.data.name, "Diwali Flash Sale - VIP");
    ai.complete = async () => { throw Object.assign(new Error("Today's AI limit for this account is used up"), { status: 429 }); };
    const limited = await h.call("POST", "/api/whatsapp/campaigns/ai-fill", { token: f.tokenFor(customer), body: { prompt: "diwali" } });
    assert.equal(limited.status, 429);
  } finally {
    ai.complete = real;
  }
});
