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
  const fields = await models.Field.find({ userId: owner._id }).lean();
  assert.deepEqual(fields.map((x) => x.key).sort(), ["ai_city", "ai_intent", "ai_requirement"]);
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
  assert.deepEqual(saved.body.data.sales, { goal: "sell", collect: ["name", "city"], handoffHotLeads: true, notifyLeads: false });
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
