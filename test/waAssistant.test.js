// WhatsApp AI Assistant: Claude reads the owner's own data through tools and answers; drafts come back as
// cards the owner confirms. Claude is a stand-in here: nothing is paid for and nothing is sent.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
let h;
let f;
let ai;
let tools;
let assistant;
let controller;
let m;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  f = require("./helpers/securityFixtures");
  ai = require("../src/services/ai/aiGateway");
  tools = require("../src/modules/waAssistant/waAssistant.tools");
  assistant = require("../src/modules/waAssistant/waAssistant.service");
  controller = require("../src/modules/waAssistant/waAssistant.controller");
  m = {
    Account: require("../src/models/whatsappAccountModel"),
    Template: require("../src/models/whatsappTemplateModel"),
    Campaign: require("../src/models/whatsappCampaignModel"),
    Contact: require("../src/models/whatsappContactModel"),
    Group: require("../src/models/whatsappContactGroupModel"),
    Message: require("../src/models/whatsappMessageModel"),
    Config: require("../src/models/whatsappChatbotConfigModel"),
  };
});

after(async () => {
  if (h) await h.close();
});

beforeEach(() => {
  if (skip) return;
  controller.resetForTests();
  ai.resetForTests();
});

let n = 0;
async function shop(name) {
  n += 1;
  const owner = await f.makeUser({ name });
  const account = await m.Account.create({ userId: owner._id, phoneNumberId: `PN${n}`, wabaId: `WABA${n}`, accessToken: "t", status: "CONNECTED", phoneNumber: `91980000000${n}`, verifiedName: name });
  const approved = await m.Template.create({ name: `offer_${n}`, language: "en", category: "MARKETING", bodyText: "Hi {{1}}, 20% off this weekend!", status: "APPROVED", createdBy: owner._id, wabaId: `WABA${n}` });
  await m.Template.create({ name: `rejected_${n}`, language: "en", category: "MARKETING", bodyText: "Buy now!!!", status: "REJECTED", rejectedReason: "Promotional content in utility", createdBy: owner._id, wabaId: `WABA${n}` });
  const group = await m.Group.create({ userId: owner._id, name: "Jaipur customers" });
  await m.Contact.create({ userId: owner._id, phone: `9190000${n}0001`, name: "Ravi", groups: [group._id], custom: { ai_intent: "hot", ai_requirement: "10 gift boxes", ai_city: "Jaipur" } });
  await m.Contact.create({ userId: owner._id, phone: `9190000${n}0002`, name: "Asha", groups: [group._id], subscribed: false, custom: { ai_intent: "cold" } });
  const campaign = await m.Campaign.create({ name: "Weekend offer", templateId: approved._id, createdBy: owner._id, status: "COMPLETED", totalContacts: 3, stats: { sent: 3, delivered: 2, read: 1, failed: 1 } });
  await m.Message.create({ campaignId: campaign._id, to: "919000000001", direction: "OUTBOUND", type: "TEMPLATE", status: "FAILED", errorCode: 131026, errorMessage: "Message undeliverable", phoneNumberId: `PN${n}` });
  await m.Message.create({ to: account.phoneNumber, direction: "INBOUND", type: "TEXT", textBody: "price?", phoneNumberId: `PN${n}`, status: "READ" });
  return { owner, account, approved, group, campaign };
}

test("read tools see only the owner's own data: overview, templates, campaigns, report, audiences, leads, messages", { skip }, async () => {
  const a = await shop("Sharma Sweets");
  await shop("Other Shop"); // never visible to Sharma Sweets
  const ctx = { userId: a.owner._id };

  const overview = (await tools.run("get_account_overview", {}, ctx)).result;
  assert.equal(overview.whatsappNumber.name, "Sharma Sweets");
  assert.deepEqual(overview.contacts, { total: 2, subscribed: 1, groups: 1, labels: 0 });
  assert.deepEqual(overview.templates, { APPROVED: 1, REJECTED: 1 });
  assert.equal(overview.campaigns.total, 1);

  const templates = (await tools.run("list_templates", { status: "REJECTED" }, ctx)).result;
  assert.equal(templates.count, 1);
  assert.equal(templates.templates[0].rejectedReason, "Promotional content in utility");
  const all = (await tools.run("list_templates", {}, ctx)).result;
  assert.equal(all.count, 2, "only this owner's two templates");

  const list = (await tools.run("list_campaigns", {}, ctx)).result;
  assert.equal(list.total, 1);
  assert.equal(list.campaigns[0].readRate, "50.0%");

  const report = (await tools.run("get_campaign_report", { campaignId: String(a.campaign._id) }, ctx)).result;
  assert.equal(report.stats.failed, 1);
  assert.equal(report.failureReasons.length, 1);
  assert.equal(report.failureReasons[0].reason, "Message undeliverable");
  assert.equal(report.failureReasons[0].count, 1);
  const other = await m.Campaign.findOne({ createdBy: { $ne: a.owner._id } });
  await assert.rejects(tools.run("get_campaign_report", { campaignId: String(other._id) }, ctx), /No campaign with that id/);
  await assert.rejects(tools.run("get_campaign_report", { campaignId: "nope" }, ctx), tools.ToolError);

  const audiences = (await tools.run("list_audiences", {}, ctx)).result;
  assert.deepEqual(audiences.groups, [{ id: String(a.group._id), name: "Jaipur customers", contacts: 2 }]);
  assert.equal(audiences.contacts.unsubscribed, 1);

  const leads = (await tools.run("find_leads", { intent: "hot" }, ctx)).result;
  assert.equal(leads.count, 1);
  assert.equal(leads.leads[0].needs, "10 gift boxes");

  const stats = (await tools.run("get_message_stats", { days: 7 }, ctx)).result;
  assert.equal(stats.failed, 1);
  assert.equal(stats.received, 1);
  assert.equal(stats.busiestReplyHoursIST.length, 1);

  await assert.rejects(tools.run("delete_everything", {}, ctx), /no tool called/);
});

test("propose_template checks the draft like WhatsApp does and returns a card, not a template", { skip }, async () => {
  const before = await m.Template.countDocuments();
  const ok = tools.run(
    "propose_template",
    { name: "Diwali Offer 2026!", category: "MARKETING", language: "hi", header: "Diwali Dhamaka", body: "Namaste {{1}}, Diwali par {{2}} off. Order karein!", footer: "Reply STOP to opt out", examples: ["Ravi", "20%"], buttons: [{ type: "URL", text: "Shop now", url: "https://shop.example.in" }, { type: "QUICK_REPLY", text: "Call me" }] },
    { userId: "u" }
  );
  const { card } = await ok;
  assert.equal(card.kind, "create_template");
  assert.equal(card.payload.name, "diwali_offer_2026");
  assert.equal(card.payload.headerType, "TEXT");
  assert.deepEqual(card.payload.exampleBodyValues, ["Ravi", "20%"]);
  assert.deepEqual(card.payload.buttons, [{ type: "URL", text: "Shop now", url: "https://shop.example.in" }, { type: "QUICK_REPLY", text: "Call me" }]);
  assert.equal(await m.Template.countDocuments(), before, "nothing is created");

  const bad = (input) => tools.run("propose_template", { name: "x", category: "MARKETING", language: "en", ...input }, {});
  await assert.rejects(bad({ body: "Hi {{1}} and {{3}} here", examples: ["a", "b"] }), /none skipped/);
  await assert.rejects(bad({ body: "{{1}}, your offer is here", examples: ["a"] }), /starts or ends with a variable/);
  await assert.rejects(bad({ body: "Hi {{1}}, offer inside", examples: [] }), /example value/);
  await assert.rejects(bad({ body: "Hi {{name}}, offer inside" }), /numbered variables/);
  await assert.rejects(bad({ body: "x".repeat(1100) }), /1024/);
  await assert.rejects(bad({ header: "Weekend Special 🎉", body: "Offer inside" }), /emojis/);
  await assert.rejects(bad({ body: "Offer inside", buttons: [{ type: "URL", text: "Go", url: "http://insecure.example" }] }), /https/);

  const knowledge = await tools.run("propose_agent_knowledge", { text: "Open 9am to 10pm.", faqs: [{ question: "Delivery?", answer: "Across Jaipur." }] }, {});
  assert.equal(knowledge.card.kind, "add_agent_knowledge");
  assert.deepEqual(knowledge.card.payload, { text: "Open 9am to 10pm.", faqs: [{ question: "Delivery?", answer: "Across Jaipur." }] });
});

test("the chat loop runs the tools, sends their results back with the AI's own turn, and collects cards", { skip }, async () => {
  const calls = [];
  const thinking = { type: "thinking", thinking: "check templates", signature: "sig" };
  const complete = async (req) => {
    calls.push(JSON.parse(JSON.stringify(req)));
    if (calls.length === 1) {
      return {
        stopReason: "tool_use",
        text: "",
        costUsd: 0.01,
        content: [
          thinking,
          { type: "tool_use", id: "t1", name: "list_templates", input: {} },
          { type: "tool_use", id: "t2", name: "propose_template", input: { name: "weekend", category: "MARKETING", language: "en", body: "Hi {{1}}, weekend sale!", examples: ["Ravi"] } },
          { type: "tool_use", id: "t3", name: "broken_tool", input: {} },
        ],
      };
    }
    return { stopReason: "end_turn", text: "Aapke 2 templates hain. Naya draft neeche hai.", costUsd: 0.02, content: [{ type: "text", text: "Aapke 2 templates hain. Naya draft neeche hai." }] };
  };
  const run = async (name, input, ctx) => {
    if (name === "list_templates") return { result: { count: 2, ctx: String(ctx.userId) } };
    return tools.run(name, input, ctx);
  };
  const out = await assistant.chat(
    { userId: "owner1", businessName: "Sharma Sweets", messages: [{ role: "assistant", content: "Hello!" }, { role: "user", content: "mere templates?" }, { role: "user", content: "aur ek naya bana do" }] },
    { complete, run }
  );
  assert.equal(out.reply, "Aapke 2 templates hain. Naya draft neeche hai.");
  assert.equal(out.cards.length, 1);
  assert.equal(out.cards[0].kind, "create_template");
  assert.equal(out.costUsd, 0.03);
  assert.equal(calls[0].feature, "wa_assistant");
  assert.equal(calls[0].userId, "owner1");
  assert.match(calls[0].system, /Sharma Sweets/);
  assert.ok(calls[0].tools.some((t) => t.name === "propose_template"));
  assert.deepEqual(calls[0].claudeMessages, [{ role: "user", content: "mere templates?\n\naur ek naya bana do" }], "a leading assistant turn is dropped and same-side turns are joined");
  const [, assistantTurn, results] = calls[1].claudeMessages;
  assert.deepEqual(assistantTurn.content[0], thinking, "the AI's turn goes back unchanged, thinking included");
  assert.deepEqual(results.content.map((r) => [r.tool_use_id, Boolean(r.is_error)]), [["t1", false], ["t2", false], ["t3", true]]);
  assert.match(results.content[0].content, /"ctx":"owner1"/, "tools run for the signed-in owner");
  assert.match(results.content[2].content, /no tool called broken_tool/);
});

test("the last round forbids more tools, so the assistant always answers", { skip }, async () => {
  let rounds = 0;
  const complete = async (req) => {
    rounds += 1;
    if (req.toolChoice && req.toolChoice.type === "none") return { stopReason: "end_turn", text: "Itna hi pata chala.", content: [] };
    return { stopReason: "tool_use", text: "", content: [{ type: "tool_use", id: `t${rounds}`, name: "list_templates", input: {} }] };
  };
  const out = await assistant.chat({ userId: "u", messages: [{ role: "user", content: "loop" }] }, { complete, run: async () => ({ result: {} }) });
  assert.equal(out.reply, "Itna hi pata chala.");
  assert.equal(rounds, assistant.MAX_ROUNDS + 1);
});

test("the gateway sends tools to Claude, returns its blocks, and never falls back to OpenAI for a tool request", { skip }, async () => {
  const seen = [];
  const reply = { model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "tool_use", id: "x", name: "list_templates", input: {} }] };
  const fake = { messages: { create: async (p) => { seen.push(p); return reply; } }, beta: { messages: { create: async (p) => { seen.push(p); return reply; } } } };
  const out = await ai.complete({ feature: "wa_assistant", system: "s", claudeMessages: [{ role: "user", content: "hi" }], tools: tools.TOOLS, toolChoice: { type: "none" } }, { anthropic: fake });
  assert.equal(out.stopReason, "tool_use");
  assert.equal(out.content[0].name, "list_templates");
  assert.equal(seen[0].tools.length, tools.TOOLS.length);
  assert.deepEqual(seen[0].tool_choice, { type: "none" });
  assert.deepEqual(seen[0].messages, [{ role: "user", content: "hi" }]);

  const failing = { messages: { create: async () => { throw Object.assign(new Error("overloaded"), { status: 529 }); } }, beta: { messages: { create: async () => { throw Object.assign(new Error("overloaded"), { status: 529 }); } } } };
  let openaiCalled = false;
  const openai = { chat: { completions: { create: async () => { openaiCalled = true; return { choices: [{ message: { content: "x" } }] }; } } } };
  // The caller gets a plain "busy" error, never the provider's own status; the original stays as the cause.
  await assert.rejects(ai.complete({ feature: "wa_assistant", system: "s", claudeMessages: [{ role: "user", content: "hi" }], tools: tools.TOOLS }, { anthropic: failing, openai }), (e) => e.status === 429 && /overloaded/.test(e.cause?.message));
  assert.equal(openaiCalled, false);
  await assert.rejects(ai.complete({ feature: "wa_assistant", system: "s", messages: [{ role: "user", content: "hi" }], tools: tools.TOOLS }, { openai }), /runs on Claude/);
});

test("HTTP: the assistant answers its owner; knowledge cards add facts and new FAQs only", { skip }, async () => {
  const a = await shop("Gupta Bakers");
  const token = f.tokenFor(a.owner);
  const real = ai.complete;
  process.env.ANTHROPIC_API_KEY = "unit";
  try {
    ai.complete = async (req) => {
      assert.equal(String(req.userId), String(a.owner._id));
      assert.match(req.system, /Gupta Bakers/);
      return { stopReason: "end_turn", text: "Aapke paas 2 contacts hain.", content: [] };
    };
    const ok = await h.call("POST", "/api/whatsapp/chat/assistant", { token, body: { messages: [{ role: "user", content: "kitne contacts hain?" }] } });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.body.data, { reply: "Aapke paas 2 contacts hain.", cards: [] });
  } finally {
    ai.complete = real;
    delete process.env.ANTHROPIC_API_KEY;
  }
  const empty = await h.call("POST", "/api/whatsapp/chat/assistant", { token, body: { messages: [] } });
  assert.equal(empty.status, 400);
  const anon = await h.call("POST", "/api/whatsapp/chat/assistant", { body: { messages: [{ role: "user", content: "hi" }] } });
  assert.equal(anon.status, 401);

  await m.Config.create({ userId: a.owner._id, knowledge: "Cakes from ₹500.", faqs: [{ question: "Delivery?", answer: "Yes." }] });
  const added = await h.call("POST", "/api/whatsapp/chat/bot-config/knowledge/append", { token, body: { text: "Open 8am to 9pm.", faqs: [{ question: "delivery?", answer: "dup" }, { question: "Eggless?", answer: "Yes, all cakes." }] } });
  assert.equal(added.status, 200, added.text);
  assert.equal(added.body.data.knowledge, "Cakes from ₹500.\n\nOpen 8am to 9pm.");
  assert.deepEqual(added.body.data.faqs.map((x) => x.question), ["Delivery?", "Eggless?"]);
  await m.Config.updateOne({ userId: a.owner._id }, { $set: { knowledge: "y".repeat(19000) } });
  const tooLong = await h.call("POST", "/api/whatsapp/chat/bot-config/knowledge/append", { token, body: { text: "x".repeat(2000) } });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.body.message, /20,000/);
  const nothing = await h.call("POST", "/api/whatsapp/chat/bot-config/knowledge/append", { token, body: {} });
  assert.equal(nothing.status, 400);
});

test("propose_campaign: an approved template to the subscribed contacts of the owner's groups, with the cost, and nothing sent", { skip }, async () => {
  const a = await shop("Campaign Shop");
  const b = await shop("Someone Else");
  const ctx = { userId: a.owner._id };
  const campaignsBefore = await m.Campaign.countDocuments();
  const at = new Date(Date.now() + 2 * 3600000).toISOString();
  const { card, result } = await tools.run("propose_campaign", { name: "Weekend blast", templateId: String(a.approved._id), groupIds: [String(a.group._id), String(b.group._id)], variables: { 1: "name" }, sendAt: at }, ctx);
  assert.equal(card.kind, "launch_campaign");
  assert.equal(card.preview.contacts, 1, "only subscribed contacts of the owner's own group");
  assert.deepEqual(card.preview.groups, ["Jaipur customers"]);
  assert.deepEqual(card.payload, { name: "Weekend blast", templateId: String(a.approved._id), groups: [String(a.group._id)], variableMapping: { 1: "name" }, scheduledAt: at });
  assert.deepEqual(card.preview.fill, [{ variable: "1", from: "contact", value: "name" }]);
  assert.equal(typeof result.costRupees, "number");
  assert.equal(typeof result.affordable, "boolean");
  assert.equal(await m.Campaign.countDocuments(), campaignsBefore, "nothing is launched");

  const run = (input) => tools.run("propose_campaign", { name: "x", templateId: String(a.approved._id), groupIds: [String(a.group._id)], variables: { 1: "name" }, ...input }, ctx);
  const rejected = await m.Template.findOne({ createdBy: a.owner._id, status: "REJECTED" });
  await assert.rejects(run({ templateId: String(rejected._id) }), /only APPROVED/);
  await assert.rejects(run({ templateId: String(b.approved._id) }), /No template with that id/);
  await assert.rejects(run({ variables: {} }), /fills \{\{1\}\}/);
  await assert.rejects(run({ groupIds: [String(b.group._id)] }), /contact groups/);
  await assert.rejects(run({ sendAt: new Date(Date.now() - 60000).toISOString() }), /5 minutes/);
  const media = await m.Template.create({ name: `media_${Date.now()}`, language: "en", category: "MARKETING", bodyText: "Look!", headerType: "IMAGE", status: "APPROVED", createdBy: a.owner._id, wabaId: a.account.wabaId });
  await assert.rejects(run({ templateId: String(media._id), variables: {} }), /launch it from Campaigns/);
});

test("a bad provider key comes back as 502, not as a 401 that would sign the customer out", { skip }, async () => {
  const ai = require("../src/services/ai/aiGateway");
  const badKey = { messages: { create: async () => { throw Object.assign(new Error("invalid x-api-key"), { status: 401 }); } }, beta: { messages: { create: async () => { throw Object.assign(new Error("invalid x-api-key"), { status: 401 }); } } } };
  await assert.rejects(
    ai.complete({ feature: "wa_assistant", system: "s", claudeMessages: [{ role: "user", content: "hi" }], tools: [{ name: "t", description: "d", input_schema: { type: "object", properties: {} } }] }, { anthropic: badKey }),
    (e) => e.status === 502 && !/x-api-key/.test(e.message) && /x-api-key/.test(e.cause?.message),
  );
});
