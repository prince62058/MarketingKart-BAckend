// Suggested replies, autoresponders and keyword chatbots, against the real app and a throwaway mongod:
// the API (sign-in, checks, only your own), the move from a browser, and signed WhatsApp webhooks
// that make a rule reply for real — with the paid AI bot staying quiet when a rule answered.
// axios is replaced for this file, so nothing reaches Meta; every Graph send is recorded.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const SECRET = "webhook-test-secret";
const WABA = "2029384756";
const PNID = "6660001";
const axios = require(path.join(__dirname, "..", "node_modules", "axios"));
const realPost = axios.post;
const realAppend = fs.appendFileSync;
const graph = [];
const aiCalls = [];
let h;
let alice;
let aliceToken;
let bobToken;
let template;

before(async () => {
  if (skip) return;
  axios.post = async (url, body) => {
    if (url.endsWith(`/${PNID}/messages`)) {
      graph.push(body);
      return { data: { messages: [{ id: `wamid.out.${graph.length}` }] } };
    }
    throw new Error(`unexpected network call: POST ${url}`);
  };
  fs.appendFileSync = (file, ...rest) => (String(file).endsWith("webhook_payloads.log") ? undefined : realAppend.call(fs, file, ...rest));
  h = await bootSecurityHarness({ env: { clientSecret: SECRET, WHATSAPP_TOKEN_ENCRYPTION_KEY: "cd".repeat(32) } });
  const bot = require("../src/services/whatsappBotService");
  bot.handleInbound = async (args) => { aiCalls.push(args.textBody); };
  for (const name of ["whatsappAutomation", "whatsappAutomationSend"]) await require("mongoose").models[name]?.syncIndexes();
  const fixtures = require("./helpers/securityFixtures");
  alice = await fixtures.makeUser({ name: "Alice", whatsappWallet: 100 });
  aliceToken = fixtures.tokenFor(alice);
  bobToken = fixtures.tokenFor(await fixtures.makeUser({ name: "Bob" }));
  await fixtures.makeBusiness(alice);
  await require("../src/models/whatsappAccountModel").create({ userId: alice._id, phoneNumberId: PNID, wabaId: WABA, phoneNumber: "+91 91111 55017", accessToken: "t", status: "CONNECTED" });
  template = await require("../src/models/whatsappTemplateModel").create({
    name: "welcome_offer", category: "MARKETING", language: "en", status: "APPROVED", createdBy: alice._id,
    bodyText: "Hi {{1}}, here is 10% off.", components: [{ type: "BODY", text: "Hi {{1}}, here is 10% off.", example: { body_text: [["Asha"]] } }],
  });
});

after(async () => {
  axios.post = realPost;
  fs.appendFileSync = realAppend;
  if (h) await h.close();
});

let seq = 0;
function inbound(from, message) {
  seq += 1;
  return {
    object: "whatsapp_business_account",
    entry: [{ id: WABA, changes: [{ field: "messages", value: {
      messaging_product: "whatsapp",
      metadata: { display_phone_number: "919111155017", phone_number_id: PNID },
      contacts: [{ profile: { name: "Asha" }, wa_id: from }],
      messages: [{ from, id: `wamid.in.${seq}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
    } }] }],
  };
}
const text = (body) => ({ type: "text", text: { body } });
const post = (payload) => h.call("POST", "/api/whatsapp/webhook", {
  body: payload,
  headers: { "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", SECRET).update(JSON.stringify(payload)).digest("hex")}` },
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function settle(count) {
  for (let i = 0; i < 60 && graph.length < count; i += 1) await wait(50);
  await wait(150);
}
const reply = (name, extra = {}) => ({ name, message: { type: "text", text: `Hello {{contact.name}}, ${name}` }, ...extra });

/* ---------- pure logic ---------- */
test("a message is classified from the webhook body", () => {
  const { describe } = require("../src/services/whatsappAutomationService");
  assert.deepEqual(describe({ type: "text", text: { body: "Price?" } }), { kind: "text", text: "Price?", ctwa: false });
  assert.equal(describe({ type: "interactive", interactive: { type: "button_reply", button_reply: { title: "Yes" } } }).kind, "button");
  assert.equal(describe({ type: "interactive", interactive: { type: "list_reply", list_reply: { title: "Shoes" } } }).kind, "list");
  assert.equal(describe({ type: "button", button: { text: "Stop" } }).kind, "button");
  assert.equal(describe({ type: "order" }).kind, "order");
  assert.equal(describe({ type: "image", referral: { ctwa_clid: "x" } }).ctwa, true);
});

test("the best rule goes first: exact, button, form, order, ad, contains, first, autoresponder, fallback", () => {
  const { candidates } = require("../src/services/whatsappAutomationService");
  const at = (i) => new Date(Date.UTC(2026, 0, 1, 0, i));
  const rules = [
    { _id: "fb", kind: "chatbot", match: "fallback", keywords: [], createdAt: at(1) },
    { _id: "ar", kind: "autoresponder", restrict: false, createdAt: at(2) },
    { _id: "contains", kind: "chatbot", match: "contains", keywords: ["price"], createdAt: at(3) },
    { _id: "exact", kind: "chatbot", match: "exact", keywords: ["price list"], createdAt: at(4) },
    { _id: "first", kind: "chatbot", match: "first", keywords: [], createdAt: at(5) },
    { _id: "btn", kind: "chatbot", match: "button", keywords: ["price list"], createdAt: at(6) },
  ];
  const ids = (event, opts) => candidates(rules, event, opts).map((r) => r._id);
  assert.deepEqual(ids({ kind: "text", text: " PRICE   list " }, { isFirst: true }), ["exact", "contains", "first", "ar", "fb"]);
  assert.deepEqual(ids({ kind: "button", text: "Price list" }, { isFirst: false }), ["exact", "btn", "contains", "ar", "fb"]);
  assert.deepEqual(ids({ kind: "text", text: "enterprise" }, { isFirst: false }), ["ar", "fb"]);
});

test("hours are read in the rule's time zone", () => {
  const { withinHours } = require("../src/services/whatsappAutomationService");
  const rule = { restrict: true, days: ["Mon"], from: "09:00", to: "18:00", timezone: "Asia/Kolkata" };
  assert.equal(withinHours(rule, new Date("2026-11-30T04:00:00Z")), true); // Mon 09:30 IST
  assert.equal(withinHours(rule, new Date("2026-11-30T03:00:00Z")), false); // Mon 08:30 IST
  assert.equal(withinHours(rule, new Date("2026-11-29T05:00:00Z")), false); // Sun
  assert.equal(withinHours({ ...rule, restrict: false }, new Date("2026-11-29T05:00:00Z")), true);
});

test("first / every / after-N-days and the too-soon guard", () => {
  const { allowedBySends } = require("../src/services/whatsappAutomationService");
  const now = new Date("2026-11-28T10:00:00Z");
  const ago = (ms) => ({ lastAt: new Date(now.getTime() - ms) });
  const day = 24 * 60 * 60 * 1000;
  assert.equal(allowedBySends({ kind: "autoresponder", condition: "first" }, null, now), true);
  assert.equal(allowedBySends({ kind: "autoresponder", condition: "first" }, ago(day), now), false);
  assert.equal(allowedBySends({ kind: "autoresponder", condition: "every" }, ago(60000), now), true);
  assert.equal(allowedBySends({ kind: "autoresponder", condition: "every" }, ago(1000), now), false);
  assert.equal(allowedBySends({ kind: "autoresponder", condition: "after", afterDays: 2 }, ago(day), now), false);
  assert.equal(allowedBySends({ kind: "autoresponder", condition: "after", afterDays: 2 }, ago(2 * day), now), true);
  assert.equal(allowedBySends({ kind: "chatbot" }, ago(1000), now), false);
});

test("every message type becomes a valid Cloud API body", () => {
  const { cleanMessage, payloadsFor } = require("../src/services/whatsappSessionMessage");
  const p = (m) => payloadsFor(cleanMessage(m), { name: "Asha", phone: "919800000001" });
  assert.deepEqual(p({ type: "text", text: "Hi {{contact.name}} , welcome" })[0].content, { preview_url: true, body: "Hi Asha, welcome" });
  const btn = p({ type: "interactive", text: "Pick", buttonType: "reply", buttons: [{ text: "Yes" }, { text: "" }, { text: "No" }], header: { type: "TEXT", text: "Hey" }, footer: "f" })[0].content;
  assert.deepEqual(btn.action.buttons.map((b) => b.reply.title), ["Yes", "No"]);
  assert.equal(btn.header.text, "Hey");
  const list = p({ type: "interactive", text: "Menu", buttonType: "list", buttons: [{ text: "A" }], header: { type: "IMAGE", url: "https://x.test/a.png" } })[0].content;
  assert.equal(list.type, "list");
  assert.equal(list.header, undefined);
  assert.equal(p({ type: "interactive", text: "Go", buttonType: "cta", buttons: [{ text: "Open", url: "https://x.test" }] })[0].content.action.parameters.url, "https://x.test");
  assert.deepEqual(p({ type: "document", mediaUrl: "https://x.test/a.pdf", caption: "c", fileName: "a.pdf" })[0].content, { link: "https://x.test/a.pdf", caption: "c", filename: "a.pdf" });
  assert.equal(p({ type: "carousel", cards: [{ url: "https://x.test/1.png", text: "One" }, { url: "https://x.test/2.png", text: "Two", button: "Buy" }] }).length, 2);
  assert.equal(p({ type: "location", lat: "28.6", lng: "77.2", place: "Shop" })[0].content.latitude, 28.6);
  assert.equal(p({ type: "contact", contactName: "Desk", contactPhone: "+91 98765 43210" })[0].content[0].phones[0].phone, "+919876543210");
  assert.throws(() => cleanMessage({ type: "interactive", text: "x", buttonType: "cta", buttons: [{ text: "Go", url: "javascript:alert(1)" }] }));
  assert.throws(() => cleanMessage({ type: "image", mediaUrl: "" }));
  assert.throws(() => cleanMessage({ type: "nope" }));
});

/* ---------- API ---------- */
test("the automation API needs a sign-in", { skip }, async () => {
  for (const kind of ["quick-replies", "autoresponders", "chatbots"]) {
    for (const [method, p] of [["GET", ""], ["POST", ""], ["POST", "/import"], ["PUT", "/64b000000000000000000001"], ["DELETE", "/64b000000000000000000001"]]) {
      const r = await h.call(method, `/api/whatsapp/${kind}${p}`, { body: method === "GET" || method === "DELETE" ? undefined : {} });
      assert.equal(r.status, 401, `${method} ${kind}${p}`);
    }
  }
});

test("suggested replies: create, check, edit, only your own, delete", { skip }, async () => {
  const bad = await h.call("POST", "/api/whatsapp/quick-replies", { token: aliceToken, body: { name: "x", message: { type: "text", text: "  " } } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.message, "Message content is required.");
  const made = await h.call("POST", "/api/whatsapp/quick-replies", { token: aliceToken, body: reply("Greeting", { mode: "template" }) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.data.mode, "free");
  assert.equal(made.body.data.id, made.body.data._id);
  const id = made.body.data.id;
  const bobList = await h.call("GET", "/api/whatsapp/quick-replies", { token: bobToken });
  assert.deepEqual(bobList.body.data, []);
  const bobEdit = await h.call("PUT", `/api/whatsapp/quick-replies/${id}`, { token: bobToken, body: reply("Mine") });
  assert.equal(bobEdit.status, 404);
  const bobDel = await h.call("DELETE", `/api/whatsapp/quick-replies/${id}`, { token: bobToken });
  assert.equal(bobDel.status, 404);
  const edit = await h.call("PUT", `/api/whatsapp/quick-replies/${id}`, { token: aliceToken, body: { name: "Hello" } });
  assert.equal(edit.body.data.name, "Hello");
  assert.equal(edit.body.data.message.text, "Hello {{contact.name}}, Greeting");
  const del = await h.call("DELETE", `/api/whatsapp/quick-replies/${id}`, { token: aliceToken });
  assert.equal(del.status, 200);
  assert.deepEqual((await h.call("GET", "/api/whatsapp/quick-replies", { token: aliceToken })).body.data, []);
});

test("template mode needs one of your own approved templates", { skip }, async () => {
  const Template = require("../src/models/whatsappTemplateModel");
  const pending = await Template.create({ name: "pending_one", category: "UTILITY", language: "en", status: "PENDING", createdBy: alice._id, bodyText: "x" });
  const bobs = await Template.create({ name: "bobs_one", category: "UTILITY", language: "en", status: "APPROVED", createdBy: new (require("mongoose").Types.ObjectId)(), bodyText: "x" });
  for (const [templateId, status] of [["", 400], [String(pending._id), 400], [String(bobs._id), 400]]) {
    const r = await h.call("POST", "/api/whatsapp/autoresponders", { token: aliceToken, body: { name: "T", mode: "template", templateId } });
    assert.equal(r.status, status, templateId);
  }
  const ok = await h.call("POST", "/api/whatsapp/autoresponders", { token: aliceToken, body: { name: "T", mode: "template", templateId: String(template._id), status: false } });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.data.message, null);
  assert.equal(ok.body.data.status, false);
  await h.call("DELETE", `/api/whatsapp/autoresponders/${ok.body.data.id}`, { token: aliceToken });
});

test("chatbots need keywords for keyword matches; autoresponder hours are checked", { skip }, async () => {
  const noKw = await h.call("POST", "/api/whatsapp/chatbots", { token: aliceToken, body: reply("Bot", { match: "exact", keywords: [] }) });
  assert.equal(noKw.status, 400);
  const fallback = await h.call("POST", "/api/whatsapp/chatbots", { token: aliceToken, body: reply("Bot", { match: "fallback", keywords: ["ignored"] }) });
  assert.deepEqual(fallback.body.data.keywords, []);
  await h.call("DELETE", `/api/whatsapp/chatbots/${fallback.body.data.id}`, { token: aliceToken });
  const noDays = await h.call("POST", "/api/whatsapp/autoresponders", { token: aliceToken, body: reply("Away", { restrict: true, days: [] }) });
  assert.equal(noDays.body.message, "Please select at least one day");
  const badHours = await h.call("POST", "/api/whatsapp/autoresponders", { token: aliceToken, body: reply("Away", { restrict: true, days: ["Mon"], from: "18:00", to: "09:00" }) });
  assert.equal(badHours.body.message, "End time must be after start time");
  const tz = await h.call("POST", "/api/whatsapp/autoresponders", { token: aliceToken, body: reply("Away", { timezone: "Mars/Olympus" }) });
  assert.equal(tz.body.data.timezone, "Asia/Kolkata");
  await h.call("DELETE", `/api/whatsapp/autoresponders/${tz.body.data.id}`, { token: aliceToken });
});

test("records saved in a browser move once; broken ones are reported", { skip }, async () => {
  const rows = [
    { id: "local1", name: "Hi", message: { type: "text", text: "Hi there" }, createdAt: "2026-11-01T10:00:00.000Z" },
    { id: "local2", name: "", message: { type: "text", text: "x" } },
    { id: "local3", name: "Pic", message: { type: "image", mediaUrl: "" } },
  ];
  const first = await h.call("POST", "/api/whatsapp/quick-replies/import", { token: aliceToken, body: { rows } });
  assert.equal(first.status, 200);
  assert.equal(first.body.data.imported, 1);
  assert.deepEqual(first.body.data.failed.map((f) => f.id), ["local2", "local3"]);
  const again = await h.call("POST", "/api/whatsapp/quick-replies/import", { token: aliceToken, body: { rows } });
  assert.equal(again.body.data.imported, 0);
  assert.equal(again.body.data.skipped, 1);
  const list = (await h.call("GET", "/api/whatsapp/quick-replies", { token: aliceToken })).body.data;
  assert.equal(list.length, 1);
  assert.equal(new Date(list[0].createdAt).toISOString(), "2026-11-01T10:00:00.000Z");
  const bob = await h.call("GET", "/api/whatsapp/quick-replies", { token: bobToken });
  assert.equal(bob.body.data.length, 0);
  // Bob moving the same browser ids makes his own copies, never touches Alice's.
  const bobMove = await h.call("POST", "/api/whatsapp/quick-replies/import", { token: bobToken, body: { rows: rows.slice(0, 1) } });
  assert.equal(bobMove.body.data.imported, 1);
});

/* ---------- Runner, through the real webhook ---------- */
test("a keyword chatbot replies from the webhook and the AI bot stays quiet", { skip }, async () => {
  const made = await h.call("POST", "/api/whatsapp/chatbots", { token: aliceToken, body: reply("Prices", { match: "contains", keywords: ["price"] }) });
  assert.equal(made.status, 201);
  graph.length = 0;
  aiCalls.length = 0;
  assert.equal((await post(inbound("919800000101", text("What is the PRICE?")))).status, 200);
  await settle(1);
  assert.equal(graph.length, 1);
  assert.equal(graph[0].to, "919800000101");
  assert.deepEqual(graph[0].text, { preview_url: true, body: "Hello Asha, Prices" });
  assert.deepEqual(aiCalls, []);
  const Message = require("../src/models/whatsappMessageModel");
  const out = await Message.findOne({ to: "919800000101", direction: "OUTBOUND" }).lean();
  assert.equal(out.source, "CHATBOT");
  assert.ok(out.conversationId);
  const rule = (await h.call("GET", "/api/whatsapp/chatbots", { token: aliceToken })).body.data[0];
  assert.equal(rule.sends, 1);

  // No rule matches → the AI bot gets the message instead.
  await wait(5100);
  await post(inbound("919800000101", text("good morning")));
  for (let i = 0; i < 40 && !aiCalls.length; i += 1) await wait(50);
  assert.deepEqual(aiCalls, ["good morning"]);
  assert.equal(graph.length, 1);

  // Switched off → it no longer answers.
  await h.call("PUT", `/api/whatsapp/chatbots/${rule.id}`, { token: aliceToken, body: { status: false } });
  await post(inbound("919800000101", text("price please")));
  await wait(400);
  assert.equal(graph.length, 1);
  await h.call("DELETE", `/api/whatsapp/chatbots/${rule.id}`, { token: aliceToken });
});

test("a first-message autoresponder answers a new customer once, with buttons", { skip }, async () => {
  const made = await h.call("POST", "/api/whatsapp/autoresponders", { token: aliceToken, body: {
    name: "Welcome", condition: "first",
    message: { type: "interactive", text: "Welcome {{contact.name}}!", buttonType: "reply", buttons: [{ text: "Catalogue" }, { text: "Talk to us" }], header: { type: "NONE" } },
  } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  graph.length = 0;
  aiCalls.length = 0;
  await post(inbound("919800000202", text("hello")));
  await settle(1);
  assert.equal(graph.length, 1);
  assert.equal(graph[0].type, "interactive");
  assert.equal(graph[0].interactive.body.text, "Welcome Asha!");
  assert.deepEqual(aiCalls, []);
  await wait(5100);
  await post(inbound("919800000202", text("hello again")));
  for (let i = 0; i < 40 && !aiCalls.length; i += 1) await wait(50);
  assert.equal(graph.length, 1, "first-message rule must not repeat");
  assert.deepEqual(aiCalls, ["hello again"]);
  await h.call("DELETE", `/api/whatsapp/autoresponders/${made.body.data.id}`, { token: aliceToken });
});

test("a button tap matches a button chatbot; a template reply is billed to the wallet", { skip }, async () => {
  const made = await h.call("POST", "/api/whatsapp/chatbots", { token: aliceToken, body: { name: "Offer", match: "button", keywords: ["Catalogue"], mode: "template", templateId: String(template._id) } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  graph.length = 0;
  await post(inbound("919800000303", { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "btn0", title: "Catalogue" } } }));
  await settle(1);
  assert.equal(graph.length, 1);
  assert.equal(graph[0].type, "template");
  assert.equal(graph[0].template.name, "welcome_offer");
  assert.equal(graph[0].template.components[0].parameters[0].text, "Asha");
  const msg = await require("../src/models/whatsappMessageModel").findOne({ to: "919800000303", direction: "OUTBOUND" }).lean();
  assert.equal(msg.source, "CHATBOT");
  assert.equal(msg.billingState, "reserved");
  assert.ok(msg.conversationId);
  // The same text typed (not tapped) is not a button reply.
  await wait(5100);
  await post(inbound("919800000303", text("Catalogue")));
  await wait(400);
  assert.equal(graph.length, 1);
  await h.call("DELETE", `/api/whatsapp/chatbots/${made.body.data.id}`, { token: aliceToken });
});

test("a chat handed to a person gets no automated replies; a switched-off feature sends nothing", { skip }, async () => {
  const made = await h.call("POST", "/api/whatsapp/chatbots", { token: aliceToken, body: reply("Any", { match: "fallback" }) });
  const Conversation = require("../src/models/whatsappConversationModel");
  graph.length = 0;
  await post(inbound("919800000404", text("one")));
  await settle(1);
  assert.equal(graph.length, 1);
  await Conversation.updateOne({ customerPhone: "919800000404" }, { $set: { isBotActive: false } });
  await wait(5100);
  await post(inbound("919800000404", text("two")));
  await wait(400);
  assert.equal(graph.length, 1);

  // Super admin switches Chatbot off for Alice: the API refuses and the runner sends nothing.
  await Conversation.updateOne({ customerPhone: "919800000404" }, { $set: { isBotActive: true } });
  const controls = require("../src/services/whatsappControls");
  await controls.updateControl(alice._id, { features: { chatbot: false } }, alice._id);
  controls.invalidate?.(alice._id);
  const blocked = await h.call("POST", "/api/whatsapp/chatbots", { token: aliceToken, body: reply("Blocked", { match: "fallback" }) });
  assert.equal(blocked.status, 403);
  await post(inbound("919800000404", text("three")));
  await wait(400);
  assert.equal(graph.length, 1);
  await controls.updateControl(alice._id, { features: { chatbot: null } }, alice._id);
  controls.invalidate?.(alice._id);
  await require("../src/models/whatsappAutomationModel").deleteMany({ _id: made.body.data.id });
});

test("a suggested reply is sent into a chat as built; only into your own chats", { skip }, async () => {
  const Conversation = require("../src/models/whatsappConversationModel");
  const conv = await Conversation.findOne({ customerPhone: "919800000101" }).lean();
  const made = await h.call("POST", "/api/whatsapp/quick-replies", { token: aliceToken, body: { name: "Map", message: { type: "location", lat: "28.61", lng: "77.2", place: "Our store" } } });
  const id = made.body.data.id;
  graph.length = 0;
  const bob = await h.call("POST", `/api/whatsapp/quick-replies/${id}/send`, { token: bobToken, body: { conversationId: String(conv._id) } });
  assert.equal(bob.status, 404);
  const notMine = await h.call("POST", `/api/whatsapp/quick-replies/${id}/send`, { token: aliceToken, body: { conversationId: "64b000000000000000000001" } });
  assert.equal(notMine.status, 404);
  const ok = await h.call("POST", `/api/whatsapp/quick-replies/${id}/send`, { token: aliceToken, body: { conversationId: String(conv._id) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.data.messages[0].textBody, "📍 Our store");
  assert.equal(graph.length, 1);
  assert.equal(graph[0].type, "location");
  assert.equal(graph[0].location.name, "Our store");
  const stored = await require("../src/models/whatsappMessageModel").findById(ok.body.data.messages[0]._id).lean();
  assert.equal(String(stored.conversationId), String(conv._id));
  assert.equal(stored.source, "QUICK_REPLY");
});
