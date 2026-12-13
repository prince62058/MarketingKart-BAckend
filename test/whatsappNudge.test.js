// Company WhatsApp follow-ups: unfinished payments, no purchase after sign-in, cross-sells after a
// purchase, Google Ads enquiries, "Stop Offers", and the admin page's API. Real app models on a
// throwaway mongod; the Meta calls are fakes.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let h;
let fx;
let nudges;
let sender;
let Nudge;
let Settings;
let OptOut;
let Claim;
let cloud;
let sends = [];
let sendError = null;
let uploads = [];
let remoteTemplates = [];

/** A time `hours` (India time) on the day `daysAhead` from today. */
function istAt(hours, daysAhead = 1) {
  const d = new Date(Date.now() + 330 * MIN + daysAhead * DAY);
  d.setUTCHours(hours, 0, 0, 0);
  return d.getTime() - 330 * MIN;
}

async function setSettings(fields) {
  await Settings.updateOne({ key: "default" }, { $set: fields }, { upsert: true });
  sender.clearCache();
}

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  fx = require("./helpers/securityFixtures");
  cloud = require("../src/services/whatsappCloudApiService");
  cloud.sendTemplateMessage = async (to, name, language, components, credentials) => {
    if (sendError) { const e = sendError; sendError = null; throw e; }
    sends.push({ to, name, language, components, credentials });
    return { messages: [{ id: `wamid.${sends.length}` }] };
  };
  cloud.syncTemplatesFromMeta = async () => remoteTemplates;
  cloud.uploadTemplateToMeta = async (data) => {
    uploads.push(data);
    return { id: `t-${uploads.length}`, status: "PENDING" };
  };
  nudges = require("../src/services/whatsappNudgeService");
  sender = require("../src/services/companyWhatsappSender");
  Nudge = require("../src/models/whatsappNudgeModel");
  ({ Settings, OptOut } = require("../src/models/whatsappNudgeSettingsModel"));
  ({ Claim } = require("../src/helpers/paymentClaim"));
  await Promise.all([Nudge.syncIndexes(), Settings.syncIndexes(), OptOut.syncIndexes(), require("../src/models/whatsappWelcomeModel").syncIndexes()]);
  const owner = await fx.makeUser({ name: "MarketingKart" });
  await require("../src/models/whatsappAccountModel").create({ userId: owner._id, phoneNumberId: "pn-company", wabaId: "waba-company", phoneNumber: "+91 91111 55016", verifiedName: "MarketingKart.ai", accessToken: "company-token", status: "CONNECTED" });
});

after(async () => {
  delete process.env.WELCOME_WHATSAPP_PHONE_NUMBER_ID;
  if (h) await h.close();
});

beforeEach(async () => {
  sends = [];
  uploads = [];
  sendError = null;
  remoteTemplates = [];
  if (skip) return;
  await Promise.all([Nudge.deleteMany({}), OptOut.deleteMany({}), Claim.deleteMany({})]);
  // Sending hours all day, so a test's "now" never falls outside them unless it means to.
  await Settings.deleteMany({});
  await setSettings({ senderPhoneNumberId: "pn-company", quietStartHour: 0, quietEndHour: 24 });
});

const pending = (filter = {}) => Nudge.find({ status: "PENDING", ...filter }).sort({ dueAt: 1 }).lean();

// ── Catalogue ────────────────────────────────────────────────────────────────

test("15 templates that Meta will accept, each with its image", () => {
  const catalog = require("../src/services/whatsappNudgeCatalog");
  assert.equal(catalog.TEMPLATES.length, 15);
  const root = path.join(__dirname, "..");
  for (const t of catalog.TEMPLATES) {
    assert.match(t.name, /^mk_(meta_ads|whatsapp|ai_video|google_ads)_(checkout|day1|day3|crosssell)$/);
    assert.ok(fs.existsSync(path.join(root, "public", t.image)), `${t.image} missing`);
    const c = catalog.templateComponents(t, { imageUrl: `https://api.marketingkart.in${t.image}`, callNumber: null });
    assert.equal(c[0].format, "IMAGE");
    const body = c[1].text;
    assert.ok(body.length <= 1024, `${t.name} body too long`);
    assert.deepEqual(body.match(/\{\{\d+\}\}/g), ["{{1}}"], `${t.name} needs exactly {{1}}`);
    assert.ok(!/^\s*\{\{|\}\}\s*$/.test(body), `${t.name} may not start or end with a variable`);
    assert.ok(c[2].text.length <= 60);
    const buttons = c[3].buttons;
    assert.deepEqual(buttons.map((b) => b.type), ["URL", "QUICK_REPLY", "QUICK_REPLY"]);
    for (const b of buttons) assert.ok(b.text.length <= 25, `${t.name} button "${b.text}" too long`);
    assert.match(buttons[0].url, /^https:\/\/(play\.google\.com|whatsapp\.marketingkart\.in)/);
    assert.equal(buttons[2].text, "Stop Offers");
    const withCall = catalog.templateComponents(t, { imageUrl: "x", callNumber: "+919111155016" })[3].buttons;
    assert.deepEqual(withCall.map((b) => b.type), ["URL", "PHONE_NUMBER", "QUICK_REPLY"]);
  }
});

test("a send fills a safe first name", () => {
  const { sendComponents } = require("../src/services/whatsappNudgeCatalog");
  assert.equal(sendComponents("img", "Asha Rao")[1].parameters[0].text, "Asha");
  assert.equal(sendComponents("img", "")[1].parameters[0].text, "there");
  assert.equal(sendComponents("img", "User 9876")[1].parameters[0].text, "there");
  assert.equal(sendComponents("img", "9876543210")[1].parameters[0].text, "there");
});

test("messages are moved into the sending hours, India time", { skip }, () => {
  const s = { quietStartHour: 10, quietEndHour: 20 };
  const at = (h) => istAt(h, 1);
  assert.equal(nudges.intoSendingHours(new Date(at(15)), s).getTime(), at(15));
  assert.equal(nudges.intoSendingHours(new Date(at(8)), s).getTime(), at(10));
  assert.equal(nudges.intoSendingHours(new Date(at(22)), s).getTime(), istAt(10, 2));
  assert.equal(nudges.intoSendingHours(new Date(at(20)), s).getTime(), istAt(10, 2));
});

// ── Planning ─────────────────────────────────────────────────────────────────

test("a sign-in plans day 1 and day 3, once", { skip }, async () => {
  const user = await fx.makeUser({ name: "Asha Rao", mobile: "9876500101" });
  await nudges.signedUp(user, "meta_ads");
  const first = await pending();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await nudges.signedUp(user, "meta_ads");
  const rows = await pending();
  assert.deepEqual(rows.map((r) => r.dueAt.getTime()), first.map((r) => r.dueAt.getTime()), "signing in again does not push the reminders back");
  assert.deepEqual(rows.map((r) => r.template), ["mk_meta_ads_day1", "mk_meta_ads_day3"]);
  assert.equal(rows[0].phone, "919876500101");
  assert.ok(rows[0].dueAt - Date.now() > 23 * HOUR && rows[0].dueAt - Date.now() < 25 * HOUR);
  assert.ok(rows[1].dueAt - Date.now() > 71 * HOUR);
});

test("staff accounts and switched-off journeys are not planned", { skip }, async () => {
  const admin = await fx.makeAdmin();
  assert.deepEqual(await nudges.signedUp(admin, "meta_ads"), []);
  await setSettings({ "journeys.checkout.enabled": false });
  const user = await fx.makeUser();
  assert.deepEqual(await nudges.checkoutStarted(user, "whatsapp", { orderId: "order_x" }), { skipped: "checkout is off" });
  await setSettings({ enabled: false });
  assert.deepEqual(await nudges.checkoutStarted(user, "whatsapp", { orderId: "order_x" }), { skipped: "follow-ups are off" });
  assert.equal((await pending()).length, 0);
});

// ── Sending ──────────────────────────────────────────────────────────────────

test("an unfinished payment gets one reminder from the company number", { skip }, async () => {
  const user = await fx.makeUser({ name: "Ravi Kumar", mobile: "9876500102" });
  await nudges.checkoutStarted(user, "whatsapp", { orderId: "order_1" });
  const [row] = await pending();
  assert.ok(row.dueAt - Date.now() >= 29 * MIN && row.dueAt - Date.now() <= 31 * MIN);

  assert.deepEqual(await nudges.processDue({ now: Date.now() }), { handled: 0 }); // not due yet
  await nudges.processDue({ now: row.dueAt.getTime() + MIN });
  assert.equal(sends.length, 1);
  const s = sends[0];
  assert.equal(s.to, "919876500102");
  assert.equal(s.name, "mk_whatsapp_checkout");
  assert.equal(s.language, "en");
  assert.equal(s.credentials.phoneNumberId, "pn-company");
  assert.equal(s.components[0].parameters[0].image.link, "https://api.marketingkart.in/images/nudges/whatsapp_checkout.jpg");
  assert.equal(s.components[1].parameters[0].text, "Ravi");
  const done = await Nudge.findById(row._id).lean();
  assert.equal(done.status, "SENT");
  assert.equal(done.wamid, "wamid.1");

  await nudges.processDue({ now: row.dueAt.getTime() + 2 * MIN });
  assert.equal(sends.length, 1, "sent once");
  // The same reminder again within a week is not planned.
  assert.deepEqual(await nudges.checkoutStarted(user, "whatsapp", { orderId: "order_2" }), { skipped: "already sent" });
});

test("paying before the reminder cancels it", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500103" });
  await nudges.checkoutStarted(user, "ai_video", { orderId: "order_3" });
  await nudges.signedUp(user, "ai_video");
  await Claim.create({ paymentId: "pay_3", orderId: "order_3", userId: user._id, purpose: "ai_video" });
  for (const row of await pending()) await nudges.processDue({ now: row.dueAt.getTime() + MIN });
  assert.equal(sends.length, 0);
  const rows = await Nudge.find({ phone: "919876500103" }).lean();
  assert.ok(rows.length === 3 && rows.every((r) => r.status === "CANCELLED" && r.note === "bought since"));
});

test("an older customer of the product gets no sign-in reminders", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500120" });
  await Claim.create({ paymentId: "pay_old", orderId: "order_old", userId: user._id, purpose: "whatsapp_wallet" });
  await Claim.collection.updateOne({ orderId: "order_old" }, { $set: { createdAt: new Date(Date.now() - 30 * DAY) } });
  await nudges.signedUp(user, "whatsapp");
  const [day1] = await pending();
  await nudges.processDue({ now: day1.dueAt.getTime() + MIN });
  assert.equal(sends.length, 0);
  assert.equal((await Nudge.findById(day1._id).lean()).note, "already uses this product");
});

test("a purchase plans cross-sells a week apart, and skips products already bought", { skip }, async () => {
  const user = await fx.makeUser({ name: "Meena", mobile: "9876500104" });
  await Claim.create({ paymentId: "pay_4", orderId: "order_4", userId: user._id, purpose: "wallet" });
  await nudges.purchased({ userId: user._id, purpose: "wallet", orderId: "order_4" });
  const rows = await pending();
  assert.deepEqual(rows.map((r) => r.template), ["mk_whatsapp_crosssell", "mk_ai_video_crosssell", "mk_google_ads_crosssell"]);
  assert.ok(rows[1].dueAt - rows[0].dueAt >= 7 * DAY - HOUR);

  // They also bought WhatsApp in the meantime: that offer is dropped, the AI video one goes out.
  await Claim.create({ paymentId: "pay_5", orderId: "order_5", userId: user._id, purpose: "whatsapp_wallet" });
  await nudges.processDue({ now: rows[0].dueAt.getTime() + MIN });
  assert.equal((await Nudge.findById(rows[0]._id).lean()).note, "already uses this product");
  await nudges.processDue({ now: rows[1].dueAt.getTime() + MIN });
  assert.deepEqual(sends.map((s) => s.name), ["mk_ai_video_crosssell"]);
});

test("a cross-sell for a payment that was rolled back is cancelled", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500105" });
  await nudges.purchased({ userId: user._id, purpose: "ai_video", orderId: "order_gone" });
  const [first] = await pending();
  await nudges.processDue({ now: first.dueAt.getTime() + MIN });
  assert.equal(sends.length, 0);
  assert.equal((await Nudge.findById(first._id).lean()).note, "payment not found");
});

test("at most one message a day per number", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500106" });
  await nudges.checkoutStarted(user, "meta_ads", { orderId: "o6" });
  await nudges.checkoutStarted(user, "whatsapp", { orderId: "o7" });
  const rows = await pending();
  const now = rows[1].dueAt.getTime() + MIN;
  await nudges.processDue({ now });
  assert.equal(sends.length, 1);
  const waiting = await pending();
  assert.equal(waiting.length, 1);
  assert.ok(waiting[0].dueAt.getTime() - Date.now() >= 20 * HOUR - MIN);
  assert.equal(waiting[0].attempts, 0, "waiting is not a failed try");
});

test("outside sending hours a message waits for the morning", { skip }, async () => {
  await setSettings({ quietStartHour: 10, quietEndHour: 20 });
  const user = await fx.makeUser({ mobile: "9876500107" });
  await nudges.checkoutStarted(user, "meta_ads", { orderId: "o8" });
  const [row] = await pending();
  await Nudge.updateOne({ _id: row._id }, { $set: { dueAt: new Date(istAt(22) - HOUR) } });
  await nudges.processDue({ now: istAt(22) });
  assert.equal(sends.length, 0);
  const [moved] = await pending();
  const due = moved.dueAt.getTime();
  assert.ok(due >= istAt(10, 2) && due < istAt(10, 2) + 21 * MIN);
});

test("with no company number connected, messages wait; too-late ones are dropped", { skip }, async () => {
  await setSettings({ senderPhoneNumberId: "" });
  const user = await fx.makeUser({ mobile: "9876500108" });
  await nudges.checkoutStarted(user, "meta_ads", { orderId: "o9" });
  const [row] = await pending();
  await nudges.processDue({ now: row.dueAt.getTime() + MIN });
  const [waiting] = await pending();
  assert.equal(waiting.note, "company number not connected");
  assert.equal(waiting.attempts, 0);
  await nudges.processDue({ now: waiting.dueAt.getTime() + 2 * DAY });
  assert.equal((await Nudge.findById(row._id).lean()).status, "SKIPPED");
  assert.equal(sends.length, 0);
});

test("a template that is not approved yet marks the message failed", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500109" });
  await nudges.checkoutStarted(user, "meta_ads", { orderId: "o10" });
  const [row] = await pending();
  sendError = Object.assign(new Error("(#132001) Template name does not exist in the translation"), { code: 132001 });
  await nudges.processDue({ now: row.dueAt.getTime() + MIN });
  const failed = await Nudge.findById(row._id).lean();
  assert.equal(failed.status, "FAILED");
  assert.match(failed.note, /^template not approved yet/);
});

test("the company number's daily limit makes messages wait, not fail", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500110" });
  await nudges.checkoutStarted(user, "meta_ads", { orderId: "o11" });
  const [row] = await pending();
  sendError = Object.assign(new Error("Daily message limit reached"), { code: "DAILY_LIMIT", status: 429 });
  await nudges.processDue({ now: row.dueAt.getTime() + MIN });
  const [waiting] = await pending();
  assert.equal(String(waiting._id), String(row._id));
  assert.equal(waiting.attempts, 0);
});

// ── Stop Offers ──────────────────────────────────────────────────────────────

test("'Stop Offers' to the company number stops all follow-ups for that number", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500111" });
  await nudges.signedUp(user, "whatsapp");
  assert.deepEqual(await nudges.onInbound({ phoneNumberId: "pn-other", from: "919876500111", text: "Stop Offers" }), { ignored: true });
  assert.deepEqual(await nudges.onInbound({ phoneNumberId: "pn-company", from: "919876500111", text: "stop offers please call me" }), { ignored: true });
  assert.equal((await pending()).length, 2);
  assert.deepEqual(await nudges.onInbound({ phoneNumberId: "pn-company", from: "919876500111", text: "Stop Offers" }), { optedOut: true });
  assert.equal((await pending()).length, 0);
  assert.deepEqual(await nudges.checkoutStarted(user, "meta_ads", { orderId: "o12" }), { skipped: "opted out" });
  assert.ok(nudges.STOP_WORDS.test("STOP"));
  assert.ok(nudges.STOP_WORDS.test("unsubscribe"));
});

// ── Hooks in the app ─────────────────────────────────────────────────────────

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

test("a Google Ads enquiry gets a thank-you and a reminder, dropped once the team calls", { skip }, async () => {
  const r = await h.call("POST", "/api/googleAdsInquiry", {
    body: { businessName: "Rao Dental", contactPerson: "Dr Asha Rao", phone: "9876500112", email: "asha@example.test" },
  });
  assert.equal(r.status, 201, r.text);
  await settle();
  const rows = await pending({ phone: "919876500112" });
  assert.deepEqual(rows.map((x) => x.template), ["mk_google_ads_checkout", "mk_google_ads_day1"]);
  await nudges.processDue({ now: rows[0].dueAt.getTime() + MIN });
  assert.equal(sends[0].components[1].parameters[0].text, "Dr");
  await require("../src/models/googleAdsInquiryModel").updateOne({ _id: rows[1].inquiryId }, { $set: { status: "CONTACTED" } });
  await nudges.processDue({ now: rows[1].dueAt.getTime() + MIN });
  assert.equal(sends.length, 1);
  assert.equal((await Nudge.findById(rows[1]._id).lean()).note, "our team is already on it");
});

test("opening a WhatsApp wallet payment plans the reminder", { skip }, async () => {
  // A stand-in for Razorpay's create-order call.
  const http = require("node:http");
  const rzp = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "order_wa_1", entity: "order", amount: body.amount, currency: "INR", status: "created" }));
    });
  });
  await new Promise((resolve) => rzp.listen(0, "127.0.0.1", resolve));
  process.env.RAZORPAY_API_BASE_URL = `http://127.0.0.1:${rzp.address().port}`;
  try {
    const user = await fx.makeUser({ name: "Kiran", mobile: "9876500113" });
    const controller = require("../src/controllers/whatsappWalletController");
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await controller.createOrder({ user, body: { amount: 500 } }, res);
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    await settle();
    const [row] = await pending({ phone: "919876500113" });
    assert.equal(row?.template, "mk_whatsapp_checkout");
    assert.equal(row.orderId, "order_wa_1");
  } finally {
    delete process.env.RAZORPAY_API_BASE_URL;
    await new Promise((resolve) => rzp.close(resolve));
  }
});

test("a payment claim plans the cross-sells", { skip }, async () => {
  const user = await fx.makeUser({ mobile: "9876500114" });
  const { claimPayment } = require("../src/helpers/paymentClaim");
  await claimPayment({ paymentId: "pay_14", orderId: "order_14", userId: user._id, purpose: "ai_video" });
  await settle();
  assert.deepEqual((await pending({ phone: "919876500114" })).map((r) => r.template), ["mk_meta_ads_crosssell", "mk_whatsapp_crosssell"]);
});

test("the welcome uses the admin-chosen number and its switch, then plans the follow-ups", { skip }, async () => {
  delete process.env.WELCOME_WHATSAPP_PHONE_NUMBER_ID;
  const welcome = require("../src/services/whatsappWelcomeService");
  const user = await fx.makeUser({ name: "Neha", mobile: "9876500115" });
  await setSettings({ welcomeEnabled: false });
  assert.deepEqual(await welcome.sendWelcome(user, "ai_video"), { skipped: "welcome is off" });
  await setSettings({ welcomeEnabled: true });
  welcome.triggerWelcome(user, "ai_video");
  await settle();
  assert.equal(sends.length, 1);
  assert.equal(sends[0].name, "mk_welcome_ai_video");
  assert.equal(sends[0].credentials.phoneNumberId, "pn-company");
  assert.deepEqual((await pending({ phone: "919876500115" })).map((r) => r.template), ["mk_ai_video_day1", "mk_ai_video_day3"]);
  const panelButton = welcome.templateComponents("whatsapp")[3].buttons[0];
  assert.equal(panelButton.url, "https://whatsapp.marketingkart.in");
});

// ── Admin API ────────────────────────────────────────────────────────────────

test("admin page: customers are refused; admins see the queue, settings and templates", { skip }, async () => {
  const customer = await fx.makeUser();
  const admin = await fx.makeAdmin();
  const base = "/api/admin/whatsapp-followups";
  const refused = await h.call("GET", base, { token: fx.tokenFor(customer) });
  assert.ok([401, 403].includes(refused.status), `customer got ${refused.status}`);
  assert.equal((await h.call("GET", base)).status, 401);

  const token = fx.tokenFor(admin);
  const user = await fx.makeUser({ name: "Asha", mobile: "9876500116" });
  await nudges.signedUp(user, "meta_ads");
  const overview = await h.call("GET", base, { token });
  assert.equal(overview.status, 200, overview.text);
  assert.equal(overview.body.data.sender.connected, true);
  assert.equal(overview.body.data.numbers[0].phoneNumberId, "pn-company");
  assert.equal(overview.body.data.counts.PENDING, 2);
  assert.match(overview.body.data.recent[0].phone, /^9198••••/);

  const bad = await h.call("PUT", `${base}/settings`, { token, body: { senderPhoneNumberId: "pn-unknown" } });
  assert.equal(bad.status, 400);
  const badHours = await h.call("PUT", `${base}/settings`, { token, body: { quietStartHour: 20, quietEndHour: 9 } });
  assert.equal(badHours.status, 400);
  const saved = await h.call("PUT", `${base}/settings`, { token, body: { callNumber: "91111 55016", journeys: { day3: { enabled: false } }, quietStartHour: 9, quietEndHour: 21 } });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.data.callNumber, "+919111155016");
  assert.equal(saved.body.data.journeys.day3.enabled, false);

  remoteTemplates = [
    { name: "mk_welcome_meta_ads", status: "APPROVED" },
    { name: "mk_meta_ads_day1", status: "REJECTED", rejected_reason: "INVALID_FORMAT" },
  ];
  const list = await h.call("GET", `${base}/templates`, { token });
  assert.equal(list.status, 200);
  const byName = Object.fromEntries(list.body.data.templates.map((t) => [t.name, t]));
  assert.equal(list.body.data.templates.length, 18);
  assert.equal(byName.mk_welcome_meta_ads.status, "APPROVED");
  assert.equal(byName.mk_meta_ads_day1.rejectedReason, "INVALID_FORMAT");
  assert.equal(byName.mk_whatsapp_checkout.status, "NOT_SUBMITTED");

  const submitted = await h.call("POST", `${base}/templates/submit`, { token, body: {} });
  assert.equal(submitted.status, 200, submitted.text);
  assert.equal(uploads.length, 16, "all but the approved and the rejected one");
  const up = uploads.find((u) => u.name === "mk_whatsapp_checkout");
  assert.equal(up.category, "MARKETING");
  assert.equal(up.language, "en");
  assert.equal(up.components[0].example.header_handle[0], "https://api.marketingkart.in/images/nudges/whatsapp_checkout.jpg");
  assert.deepEqual(up.components[3].buttons[1], { type: "PHONE_NUMBER", text: "Call Us", phone_number: "+919111155016" });

  const test1 = await h.call("POST", `${base}/test`, { token, body: { name: "mk_ai_video_day1", phone: "98765 00117" } });
  assert.equal(test1.status, 200, test1.text);
  assert.equal(sends.at(-1).to, "919876500117");

  const [row] = await pending({ phone: "919876500116" });
  assert.equal((await h.call("POST", `${base}/${row._id}/cancel`, { token })).status, 200);
  assert.equal((await h.call("POST", `${base}/${row._id}/cancel`, { token })).status, 404);
});
