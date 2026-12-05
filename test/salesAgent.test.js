// WhatsApp Sales Agent: the AI chatbot answers from the owner's knowledge base, collects the details the
// owner asked for onto the customer's contact, labels hot leads, hands chats to a person when it should,
// and tells the owner. Claude and WhatsApp are stand-ins here: nothing is sent and no AI is paid for.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
let h;
let f;
let ai;
let agent;
let bot;
let access;
let cloud;
let models;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  f = require("./helpers/securityFixtures");
  ai = require("../src/services/ai/aiGateway");
  agent = require("../src/services/whatsappSalesAgent");
  bot = require("../src/services/whatsappBotService");
  access = require("../src/services/whatsappChatbotAccess");
  cloud = require("../src/services/whatsappCloudApiService");
  models = {
    Config: require("../src/models/whatsappChatbotConfigModel"),
    Account: require("../src/models/whatsappAccountModel"),
    Conversation: require("../src/models/whatsappConversationModel"),
    Message: require("../src/models/whatsappMessageModel"),
    Contact: require("../src/models/whatsappContactModel"),
    Field: require("../src/models/whatsappContactFieldModel"),
    Label: require("../src/models/whatsappLabelModel"),
    Notification: require("../src/models/notificationModel"),
  };
});

after(async () => {
  if (h) await h.close();
});

beforeEach(() => {
  if (skip) return;
  agent.resetForTests();
  delete process.env.ANTHROPIC_API_KEY;
  ai.resetForTests();
});

const CONFIG = {
  businessName: "Sharma Sweets",
  fallbackMessage: "A team member will reply soon.",
  systemPrompt: "Reply in Hinglish.",
  knowledge: "Kaju katli ₹900/kg. Gift boxes from ₹499. Free delivery in Jaipur above ₹999. Open 9am to 10pm.",
  knowledgeSources: [{ url: "https://sharmasweets.in/", title: "Sharma Sweets", text: "Since 1980, pure desi ghee." }],
  faqs: [{ question: "Do you deliver?", answer: "Yes, across Jaipur." }],
  sales: { goal: "sell", collect: ["name", "requirement", "city"], handoffHotLeads: true, notifyLeads: true },
};

test("the system prompt carries the owner's knowledge, pages, FAQs, goal and details to collect, and nothing about another business", { skip }, () => {
  const text = agent.systemPrompt(CONFIG, { systemPrompt: "Be polite." });
  assert.match(text, /Kaju katli ₹900\/kg/);
  assert.match(text, /Since 1980, pure desi ghee/);
  assert.match(text, /Q: Do you deliver\?/);
  assert.match(text, /guide a ready customer to the next step/);
  assert.match(text, /their name; what they need .*; their city or area/);
  assert.match(text, /Owner's instructions:\nReply in Hinglish\./);
  assert.match(text, /Notes from the app this chatbot runs on [^\n]*\nBe polite\./);
  assert.doesNotMatch(text, /Create Ad|MarketingKart/);
  const plain = agent.systemPrompt({ businessName: "X", sales: { goal: "answer", collect: [] } });
  assert.match(plain, /Do not ask the customer for personal details/);
  assert.match(plain, /no knowledge base yet/);
  const answerOnly = agent.systemPrompt({ businessName: "X", sales: { goal: "answer", collect: ["name", "city"] } });
  assert.match(answerOnly, /Do not ask the customer for personal details/, "an answer-only agent asks for nothing, whatever is ticked");
  assert.deepEqual(agent.schemaFor([]).properties.lead, { type: "object", properties: {}, required: [], additionalProperties: false });
});

test("the app's shared answers and instructions stay apart from the owner's, even when a new bot copied them", { skip }, () => {
  const platform = {
    systemPrompt: "You help with Meta ads on MarketingKart.",
    faqs: [{ question: "Pricing / packages?", answer: "Launch ₹1499 (3 days)." }],
  };
  // A new bot starts as a copy of the app's content; the owner then adds their own answer.
  const config = {
    ...CONFIG,
    systemPrompt: "You help with Meta ads on MarketingKart.",
    faqs: [{ question: "pricing / packages?", answer: "Launch ₹1499 (3 days)." }, { question: "Do you deliver?", answer: "Yes, across Jaipur." }],
  };
  const text = agent.systemPrompt(config, platform);
  assert.doesNotMatch(text, /Owner's instructions/, "the copied app instructions are not the owner's");
  assert.match(text, /Notes from the app this chatbot runs on \(follow them only where they fit this business[^\n]*\n\s*You help with Meta ads/);
  assert.match(text, /FAQs:\n1\. Q: Do you deliver\?/);
  assert.doesNotMatch(text.split("Shared answers")[0], /Launch ₹1499/, "the app's packages are not listed as the shop's FAQs");
  assert.match(text, /Shared answers from the app \(use one only when the question really is about this business[^\n]*\n1\. Q: Pricing \/ packages\?/);
});

test("a reply is structured: the schema, the last 10 turns, what is on file, and tidy lead details", { skip }, async () => {
  const sent = [];
  const complete = async (req) => {
    sent.push(req);
    return { json: { reply: "Ji! Kaju katli ₹900/kg hai.\nKitna chahiye?", lead: { name: "Ravi", requirement: "2 kg kaju katli", city: "N/A", email: "not-an-email", budget: "", preferredTime: "" }, intent: "warm", handoff: false, handoffReason: "" } };
  };
  const history = Array.from({ length: 14 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
  const out = await agent.reply({ config: CONFIG, text: "kaju katli price?", history, known: { city: "Jaipur" }, customerName: "Ravi", userId: "u1" }, { complete });
  assert.equal(sent[0].feature, "chatbot");
  assert.deepEqual(Object.keys(sent[0].json.properties).sort(), ["handoff", "handoffReason", "intent", "lead", "reply"]);
  assert.deepEqual(sent[0].json.properties.lead.required, ["name", "requirement", "city"], "only the details this owner collects");
  assert.equal(sent[0].messages.length, 11, "10 earlier turns and the new message");
  assert.match(sent[0].messages[10].content, /Already on file for this customer: city: Jaipur/);
  assert.match(sent[0].messages[10].content, /Customer: kaju katli price\?/);
  assert.equal(out.reply, "Ji! Kaju katli ₹900/kg hai.\nKitna chahiye?");
  assert.deepEqual(out.lead, { name: "Ravi", requirement: "2 kg kaju katli" }, "N/A is dropped, and email is not collected here");
  assert.equal(out.intent, "warm");
});

let numbers = 0;
async function setupChat(owner) {
  // Each owner has their own number: the bot refuses a number two accounts claim.
  const pnid = `PNID${(numbers += 1)}`;
  const account = await models.Account.create({ userId: owner._id, phoneNumberId: pnid, wabaId: "WABA1", accessToken: "token-x", status: "CONNECTED" });
  await models.Config.create({ userId: owner._id, enabled: true, ...CONFIG });
  const conversation = await models.Conversation.create({ wabaId: "WABA1", phoneNumberId: pnid, customerPhone: "919812345678", customerName: "Ravi" });
  await models.Message.create({ conversationId: conversation._id, to: "919812345678", direction: "INBOUND", type: "TEXT", textBody: "2 kg kaju katli chahiye, Jaipur me" });
  return { account, conversation };
}

function stubWorld(answer) {
  const real = { complete: ai.complete, findActive: access.findActive, consumeReply: access.consumeReply, refundReply: access.refundReply, send: cloud.sendTextMessage };
  const sentTexts = [];
  ai.complete = async () => ({ json: answer, provider: "anthropic" });
  access.findActive = async () => ({ _id: "sub1" });
  access.consumeReply = async () => ({ ok: true, source: "plan", amount: 1 });
  access.refundReply = async () => {};
  cloud.sendTextMessage = async (to, body) => {
    sentTexts.push({ to, body });
    return { messages: [{ id: `wamid.${sentTexts.length}` }] };
  };
  return {
    sentTexts,
    restore() {
      ai.complete = real.complete;
      access.findActive = real.findActive;
      access.consumeReply = real.consumeReply;
      access.refundReply = real.refundReply;
      cloud.sendTextMessage = real.send;
    },
  };
}

test("a hot lead: reply sent, details saved on the contact, Hot lead label, chat handed over, owner told once", { skip }, async () => {
  const owner = await f.makeUser({ name: "Owner" });
  const { conversation } = await setupChat(owner);
  const world = stubWorld({
    reply: "Bilkul! Hamari team abhi aapka order confirm karegi.",
    lead: { name: "Ravi Kumar", requirement: "2 kg kaju katli", city: "Jaipur", email: "", budget: "", preferredTime: "" },
    intent: "hot",
    handoff: true,
    handoffReason: "Ready to order 2 kg",
  });
  try {
    await bot.handleInbound({ conversation, textBody: "2 kg kaju katli chahiye, Jaipur me", phoneNumberId: conversation.phoneNumberId, msgType: "TEXT" });
  } finally {
    world.restore();
  }
  assert.deepEqual(world.sentTexts, [{ to: "919812345678", body: "Bilkul! Hamari team abhi aapka order confirm karegi." }]);
  const contact = await models.Contact.findOne({ userId: owner._id, phone: "919812345678" }).lean();
  assert.equal(contact.name, "Ravi Kumar");
  assert.equal(contact.custom.ai_requirement, "2 kg kaju katli");
  assert.equal(contact.custom.ai_city, "Jaipur");
  assert.equal(contact.custom.ai_intent, "hot");
  assert.equal(contact.custom.ai_score, 90, "hot (60) with every asked detail (30), first message");
  const fields = await models.Field.find({ userId: owner._id }).lean();
  assert.deepEqual(fields.map((x) => x.key).sort(), ["ai_city", "ai_intent", "ai_requirement", "ai_score"]);
  assert.equal(fields.find((x) => x.key === "ai_score").type, "Number");
  const chat = await models.Conversation.findById(conversation._id).lean();
  assert.equal(chat.isBotActive, false, "a person takes over");
  const label = await models.Label.findOne({ userId: owner._id, name: "Hot lead" }).lean();
  assert.ok(chat.labels.some((id) => String(id) === String(label._id)));
  const alerts = await models.Notification.find({ userId: owner._id }).lean();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /handed a chat to you: Ravi Kumar/);
  assert.match(alerts[0].message, /Ready to order 2 kg/);
});

test("when the AI fails the customer still gets the fallback, and nothing is saved", { skip }, async () => {
  const owner = await f.makeUser({ name: "Owner 2" });
  const { conversation } = await setupChat(owner);
  const world = stubWorld({});
  ai.complete = async () => { throw Object.assign(new Error("overloaded"), { status: 529 }); };
  try {
    await bot.handleInbound({ conversation, textBody: "price?", phoneNumberId: conversation.phoneNumberId, msgType: "TEXT" });
  } finally {
    world.restore();
  }
  assert.deepEqual(world.sentTexts.map((x) => x.body), ["A team member will reply soon."]);
  assert.equal(await models.Contact.countDocuments({ userId: owner._id }), 0);
});

test("HTTP: knowledge and sales settings are saved and checked; the test chat answers without sending; private links are refused", { skip }, async () => {
  const owner = await f.makeUser({ name: "Owner 3" });
  const token = f.tokenFor(owner);
  const saved = await h.call("PUT", "/api/whatsapp/chat/bot-config", { token, body: { knowledge: "Cakes from ₹500.", sales: { goal: "sell", collect: ["name", "city"], notifyLeads: false } } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.data.knowledge, "Cakes from ₹500.");
  assert.deepEqual(saved.body.data.sales, { goal: "sell", collect: ["name", "city"], handoffHotLeads: true, notifyLeads: false, reportLeadsToMeta: false });
  const reporting = await h.call("PUT", "/api/whatsapp/chat/bot-config", { token, body: { sales: { reportLeadsToMeta: true } } });
  assert.equal(reporting.status, 200, reporting.text);
  assert.equal(reporting.body.data.sales.reportLeadsToMeta, true);
  assert.equal(reporting.body.data.sales.notifyLeads, false, "other sales settings are kept");
  const badGoal = await h.call("PUT", "/api/whatsapp/chat/bot-config", { token, body: { sales: { goal: "spam" } } });
  assert.equal(badGoal.status, 400);
  const badField = await h.call("PUT", "/api/whatsapp/chat/bot-config", { token, body: { sales: { collect: ["aadhaar"] } } });
  assert.equal(badField.status, 400);

  const real = ai.complete;
  process.env.ANTHROPIC_API_KEY = "unit";
  try {
    ai.complete = async (req) => {
      assert.equal(req.feature, "chatbot_test");
      assert.match(req.system, /Cakes from ₹500/);
      assert.deepEqual(req.json.properties.lead.required, ["name", "city"]);
      return { json: { reply: "Cakes start at ₹500.", lead: { name: "", requirement: "a cake", city: "Pune" }, intent: "warm", handoff: false, handoffReason: "" } };
    };
    const tried = await h.call("POST", "/api/whatsapp/chat/bot-config/test", { token, body: { message: "cake price?", history: [{ role: "user", content: "hi" }, { role: "assistant", content: "Hello!" }] } });
    assert.equal(tried.status, 200, tried.text);
    assert.equal(tried.body.data.reply, "Cakes start at ₹500.");
    assert.deepEqual(tried.body.data.lead, { city: "Pune" }, "only the details this owner collects");
  } finally {
    ai.complete = real;
  }
  assert.equal(await models.Contact.countDocuments({ userId: owner._id }), 0, "a test saves nothing");

  const privateLink = await h.call("POST", "/api/whatsapp/chat/bot-config/knowledge/website", { token, body: { url: "http://169.254.169.254/latest" } });
  assert.equal(privateLink.status, 400);
  const missing = await h.call("DELETE", "/api/whatsapp/chat/bot-config/knowledge/website/64b000000000000000000000", { token });
  assert.equal(missing.status, 404);
});

test("lead score: intent, the asked details given, and engagement, the same every time", { skip }, () => {
  const collect = ["name", "requirement", "city"];
  const all = { name: "Ravi", requirement: "2 kg", city: "Jaipur" };
  assert.equal(agent.leadScore({ intent: "hot", have: all, collect, customerMessages: 1 }), 90);
  assert.equal(agent.leadScore({ intent: "hot", have: all, collect, customerMessages: 6 }), 100);
  assert.equal(agent.leadScore({ intent: "warm", have: { city: "Pune" }, collect, customerMessages: 3 }), 50, "35 + 10 for one of three details + 5");
  assert.equal(agent.leadScore({ intent: "cold", have: {}, collect }), 10);
  assert.equal(agent.leadScore({ intent: "none", have: all, collect, customerMessages: 9 }), 0);
  assert.equal(agent.leadScore({ intent: "hot", have: {}, collect: [], customerMessages: 5 }), 70, "nothing to collect: intent and engagement only");
  assert.equal(agent.hasAllDetails({ have: all, collect }), true);
  assert.equal(agent.hasAllDetails({ have: { name: "Ravi", city: " " }, collect: ["name", "city"] }), false);
  assert.equal(agent.hasAllDetails({ have: all, collect: [] }), false, "nothing was asked");
});

test("AI leads from ads go to Meta only when the owner turned it on, for hot or fully detailed warm leads, and a later 'thanks' keeps the score", { skip }, async () => {
  const conversions = require("../src/services/whatsappConversionService");
  const real = conversions.reportAiLead;
  const reported = [];
  conversions.reportAiLead = async ({ userId, conversation }) => {
    reported.push({ userId: String(userId), conversationId: String(conversation._id) });
    return { status: 201 };
  };
  const say = async (conversation, json) => {
    const world = stubWorld({ reply: "Ji, bataiye.", handoff: false, handoffReason: "", ...json });
    try {
      await bot.handleInbound({ conversation, textBody: `msg ${Math.random()}`, phoneNumberId: conversation.phoneNumberId, msgType: "TEXT" });
    } finally {
      world.restore();
    }
  };
  try {
    // Off (the default): a hot lead is saved but not reported.
    const off = await f.makeUser({ name: "Owner off" });
    const a = await setupChat(off);
    await say(a.conversation, { lead: { name: "Ravi", requirement: "1 kg", city: "Jaipur" }, intent: "hot", handoff: false });
    assert.equal(reported.length, 0);

    const on = await f.makeUser({ name: "Owner on" });
    const b = await setupChat(on);
    await models.Config.updateOne({ userId: on._id }, { $set: { "sales.reportLeadsToMeta": true, "sales.handoffHotLeads": false } });
    // Warm with a detail missing: not a lead for Meta yet.
    await say(b.conversation, { lead: { name: "Ravi", requirement: "", city: "" }, intent: "warm" });
    assert.equal(reported.length, 0);
    // Warm with every asked detail: reported.
    await say(b.conversation, { lead: { name: "Ravi", requirement: "gift boxes", city: "Jaipur" }, intent: "warm" });
    assert.deepEqual(reported, [{ userId: String(on._id), conversationId: String(b.conversation._id) }]);
    const scored = await models.Contact.findOne({ userId: on._id, phone: "919812345678" }).lean();
    assert.ok(scored.custom.ai_score >= 65, `warm with every detail scores at least 65, got ${scored.custom.ai_score}`);
    // "Thanks": not a sales message, so the score and the intent stay.
    await say(b.conversation, { lead: { name: "", requirement: "", city: "" }, intent: "none" });
    const after = await models.Contact.findOne({ userId: on._id, phone: "919812345678" }).lean();
    assert.equal(after.custom.ai_score, scored.custom.ai_score);
    assert.equal(after.custom.ai_intent, "warm");
    assert.equal(reported.length, 1);
  } finally {
    conversions.reportAiLead = real;
  }
});

test("reportAiLead: sends LeadSubmitted for an ad chat once, marked as reported by the AI; chats not from an ad are left alone", { skip }, async () => {
  const conversions = require("../src/services/whatsappConversionService");
  const Event = require("../src/models/whatsappConversionEventModel");
  const owner = await f.makeUser({ name: "Ad owner" });
  const business = await f.makeBusiness(owner);
  const account = await models.Account.create({ userId: owner._id, phoneNumberId: "PN-AD", wabaId: "1029384756", accessToken: "tok", status: "CONNECTED", connectedVia: "EMBEDDED_SIGNUP" });
  const fromAd = await models.Conversation.create({
    businessId: business._id, wabaId: "1029384756", phoneNumberId: "PN-AD", customerPhone: "919800011111",
    ctwa: { clid: "CLID-1", adId: "120200000001", headline: "Diwali boxes", capturedAt: new Date() },
  });
  const organic = await models.Conversation.create({ businessId: business._id, wabaId: "1029384756", phoneNumberId: "PN-AD", customerPhone: "919800022222" });
  const posts = [];
  const graph = {
    get: async () => ({ data: [{ id: "555000111" }] }),
    post: async (path, body) => {
      posts.push({ path, body });
      return { events_received: 1, fbtrace_id: "trace" };
    },
  };
  const deps = { Conversation: models.Conversation, Business: require("../src/models/businessModel"), Account: models.Account, ConversionEvent: Event, graph, now: () => new Date(), config: () => ({}) };

  const first = await conversions.reportAiLead({ userId: owner._id, conversation: fromAd }, deps);
  assert.equal(first.status, 201, JSON.stringify(first));
  assert.equal(first.body.data.source, "ai");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, "/555000111/events");
  assert.equal(posts[0].body.data[0].event_name, "LeadSubmitted");
  assert.equal(posts[0].body.data[0].user_data.ctwa_clid, "CLID-1");
  const saved = await Event.findOne({ conversationId: fromAd._id }).lean();
  assert.equal(saved.source, "ai");
  assert.equal(saved.adId, "120200000001");

  assert.equal(await conversions.reportAiLead({ userId: owner._id, conversation: fromAd }, deps), null, "a chat is reported once");
  assert.equal(posts.length, 1);

  const notAd = await conversions.reportAiLead({ userId: owner._id, conversation: organic }, deps);
  assert.equal(notAd.status, 409);
  assert.equal(notAd.body.code, "NOT_FROM_AD");
  assert.equal(await Event.countDocuments({ conversationId: organic._id }), 0);
  assert.ok(account);
});
