// Drip campaigns and Reminders against the real app and a throwaway mongod, plus the campaign
// start they share with the Campaigns screen. Time is passed in explicitly, so "tomorrow" is a
// variable, not a wait. axios is replaced for this file: nothing reaches Meta, every Graph send
// is recorded; the campaign queue records its jobs instead of using Redis.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const SECRET = "webhook-test-secret";
const WABA = "4029384756";
const PNID = "8880001";
const axios = require(path.join(__dirname, "..", "node_modules", "axios"));
const realPost = axios.post;
const realAppend = fs.appendFileSync;
const graph = [];
const queued = [];
let h;
let alice;
let aliceToken;
let bobToken;
let tpl;
let tpl2;
let group;
const failNext = [];

before(async () => {
  if (skip) return;
  axios.post = async (url, body) => {
    if (url.endsWith(`/${PNID}/messages`)) {
      if (failNext.length) {
        const code = failNext.shift();
        throw Object.assign(new Error("Request failed"), { response: { status: 400, data: { error: { code, message: `Meta error ${code}` } } } });
      }
      graph.push(body);
      return { data: { messages: [{ id: `wamid.d.${graph.length}` }] } };
    }
    throw new Error(`unexpected network call: POST ${url}`);
  };
  fs.appendFileSync = (file, ...rest) => (String(file).endsWith("webhook_payloads.log") ? undefined : realAppend.call(fs, file, ...rest));
  h = await bootSecurityHarness({ env: { clientSecret: SECRET, WHATSAPP_TOKEN_ENCRYPTION_KEY: "cd".repeat(32) } });
  require("../src/queues/whatsappQueue").addBulk = async (jobs) => { queued.push(...jobs); return jobs; };
  for (const name of ["whatsappDrip", "whatsappDripEnrollment", "whatsappReminder"]) await require("mongoose").models[name]?.syncIndexes();
  const fixtures = require("./helpers/securityFixtures");
  alice = await fixtures.makeUser({ name: "Alice", whatsappWallet: 500 });
  aliceToken = fixtures.tokenFor(alice);
  bobToken = fixtures.tokenFor(await fixtures.makeUser({ name: "Bob" }));
  await fixtures.makeBusiness(alice);
  await require("../src/models/whatsappAccountModel").create({ userId: alice._id, phoneNumberId: PNID, wabaId: WABA, phoneNumber: "+91 91111 55018", accessToken: "t", status: "CONNECTED" });
  const Template = require("../src/models/whatsappTemplateModel");
  tpl = await Template.create({ name: "drip_one", category: "MARKETING", language: "en", status: "APPROVED", createdBy: alice._id, bodyText: "Hi {{1}}, step one.", components: [{ type: "BODY", text: "Hi {{1}}, step one.", example: { body_text: [["Asha"]] } }] });
  tpl2 = await Template.create({ name: "drip_two", category: "UTILITY", language: "en", status: "APPROVED", createdBy: alice._id, bodyText: "Step two.", components: [{ type: "BODY", text: "Step two." }] });
  group = await require("../src/models/whatsappContactGroupModel").create({ userId: alice._id, name: "VIP" });
  const Contact = require("../src/models/whatsappContactModel");
  await Contact.create({ userId: alice._id, phone: "919700000001", name: "Ravi", groups: [group._id] });
  await Contact.create({ userId: alice._id, phone: "919700000002", name: "Meena", groups: [group._id], subscribed: false });
});

after(async () => {
  axios.post = realPost;
  fs.appendFileSync = realAppend;
  if (h) await h.close();
});

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const drips = () => require("../src/services/whatsappDripService");
const reminders = () => require("../src/services/whatsappReminderService");
let seq = 0;
const post = (from, body) => {
  seq += 1;
  const payload = { object: "whatsapp_business_account", entry: [{ id: WABA, changes: [{ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { display_phone_number: "919111155018", phone_number_id: PNID },
    contacts: [{ profile: { name: "Asha" }, wa_id: from }],
    messages: [{ from, id: `wamid.in.s.${seq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }],
  } }] }] };
  return h.call("POST", "/api/whatsapp/webhook", { body: payload, headers: { "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", SECRET).update(JSON.stringify(payload)).digest("hex")}` } });
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  for (let t = 0; t < ms; t += 50) { if (await fn()) return true; await wait(50); }
  return fn();
}
const sentTo = (phone) => graph.filter((g) => g.to === phone);
async function giveAlicePlan({ campaignLimit = 50 } = {}) {
  const Plan = require("../src/models/whatsappPlanModel");
  const plan = await Plan.create({ title: "Test plan", price: 1, contactLimit: 1000, campaignLimit });
  await require("../src/models/whatsappSubscriptionModel").create({ userId: alice._id, planId: plan._id, status: "ACTIVE", startDate: new Date(Date.now() - DAY), endDate: new Date(Date.now() + 30 * DAY) });
}

/* ---------- pure scheduling ---------- */
test("reminder times are wall-clock times in the customer's zone", () => {
  const s = require("../src/services/whatsappSchedule");
  const tz = "Asia/Kolkata";
  const now = new Date("2026-11-28T06:00:00Z"); // Sat 11:30 IST
  const iso = (r) => s.nextOccurrence(r, tz, now)?.toISOString() ?? null;
  assert.equal(iso({ at: "2026-11-28T12:00", repeat: "Once" }), "2026-11-28T06:30:00.000Z");
  assert.equal(iso({ at: "2026-11-28T11:00", repeat: "Once" }), null);
  assert.equal(iso({ at: "2026-11-20T10:00", repeat: "Daily" }), "2026-11-29T04:30:00.000Z");
  assert.equal(iso({ at: "2026-11-20T10:00", repeat: "Weekly", weekdays: ["Mo", "We"] }), "2026-11-30T04:30:00.000Z");
  assert.equal(iso({ at: "2026-11-01T10:00", repeat: "Custom", every: 2, everyUnit: "weeks" }), "2026-11-29T04:30:00.000Z");
  assert.equal(iso({ at: "2026-11-20T10:00", repeat: "Daily", endsOn: "2026-11-28" }), null);
  assert.equal(s.nextOccurrence({ at: "2026-01-31T10:00", repeat: "Monthly" }, tz, new Date("2026-02-01T00:00:00Z")).toISOString(), "2026-02-28T04:30:00.000Z");
  assert.equal(s.nextOccurrence({ at: "2026-01-31T10:00", repeat: "Monthly" }, tz, new Date("2026-03-01T00:00:00Z")).toISOString(), "2026-03-31T04:30:00.000Z");
  assert.equal(s.zonedToDate({ y: 2026, m: 3, d: 8, hh: 12, mm: 0 }, "America/New_York").toISOString(), "2026-03-08T16:00:00.000Z");
  assert.equal(s.stepDueAt({ wait: "time", amount: 1, at: "10:00" }, now, tz).toISOString(), "2026-11-29T04:30:00.000Z");
  assert.equal(s.stepDueAt({ wait: "duration", amount: 2, unit: "hours" }, now, tz).toISOString(), "2026-11-28T08:00:00.000Z");
  assert.equal(s.stepDueAt({ wait: "now" }, now, tz).toISOString(), now.toISOString());
});

test("a set-time step already past is skipped, or sent at once when skipping is off", () => {
  const now = new Date("2026-11-28T06:00:00Z"); // 11:30 IST
  const steps = [{ wait: "time", amount: 0, at: "10:00" }, { wait: "duration", amount: 1, unit: "hours" }];
  const skipping = drips().plan({ steps, timezone: "Asia/Kolkata", skipMissed: true }, 0, now, now);
  assert.equal(skipping.step, 1);
  assert.equal(skipping.skipped.length, 1);
  assert.equal(skipping.nextAt.toISOString(), "2026-11-28T07:00:00.000Z");
  const sending = drips().plan({ steps, timezone: "Asia/Kolkata", skipMissed: false }, 0, now, now);
  assert.equal(sending.step, 0);
  assert.equal(sending.nextAt.toISOString(), now.toISOString());
});

/* ---------- the shared campaign start (Campaigns screen) ---------- */
test("starting a campaign still checks the plan, the template owner and bills the wallet", { skip }, async () => {
  const noPlan = await h.call("POST", "/api/whatsapp/campaigns", { token: aliceToken, body: { name: "C", templateId: String(tpl._id), phoneNumbers: ["9800000001"] } });
  assert.equal(noPlan.status, 403);
  assert.equal(noPlan.body.message, "No active WhatsApp plan. Please purchase a plan to send campaigns.");
  const bobsTry = await h.call("POST", "/api/whatsapp/campaigns", { token: bobToken, body: { name: "C", templateId: String(tpl._id), phoneNumbers: ["9800000001"] } });
  assert.equal(bobsTry.status, 403);
  await giveAlicePlan();
  const before = Number((await require("../src/models/userModel").findById(alice._id).lean()).whatsappWallet);
  queued.length = 0;
  const ok = await h.call("POST", "/api/whatsapp/campaigns", { token: aliceToken, body: { name: "C", templateId: String(tpl._id), phoneNumbers: ["9800000001", "9800000002"] } });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.totalContacts, 2);
  assert.equal(queued.length, 2);
  const afterBal = Number((await require("../src/models/userModel").findById(alice._id).lean()).whatsappWallet);
  assert.ok(afterBal < before, "the wallet hold was taken");
  const pending = await require("../src/models/whatsappTemplateModel").create({ name: "p", category: "UTILITY", language: "en", status: "PENDING", createdBy: alice._id, bodyText: "x" });
  const notApproved = await h.call("POST", "/api/whatsapp/campaigns", { token: aliceToken, body: { name: "C", templateId: String(pending._id), phoneNumbers: ["9800000001"] } });
  assert.equal(notApproved.status, 400);
  assert.equal(notApproved.body.message, "Template is PENDING. Only APPROVED templates can be used.");
});

/* ---------- Drips ---------- */
const dripBody = (extra = {}) => ({
  name: "Welcome sequence",
  trigger: "Manual",
  steps: [{ templateId: String(tpl._id), wait: "now" }, { templateId: String(tpl2._id), wait: "duration", amount: 1, unit: "days" }],
  ...extra,
});

test("drip and reminder APIs need a sign-in", { skip }, async () => {
  for (const [m, p] of [["GET", "/api/whatsapp/drips"], ["POST", "/api/whatsapp/drips"], ["PUT", "/api/whatsapp/drips/64b000000000000000000001"], ["POST", "/api/whatsapp/drips/64b000000000000000000001/enroll"], ["GET", "/api/whatsapp/reminders"], ["POST", "/api/whatsapp/reminders"]]) {
    assert.equal((await h.call(m, p, { body: m === "GET" ? undefined : {} })).status, 401, `${m} ${p}`);
  }
});

test("a drip needs your own templates and keywords for a keyword trigger; only you see it", { skip }, async () => {
  const noKw = await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ trigger: "Keyword", keywords: [] }) });
  assert.equal(noKw.body.message, "Add at least one trigger keyword.");
  const bobs = await h.call("POST", "/api/whatsapp/drips", { token: bobToken, body: dripBody() });
  assert.equal(bobs.status, 400);
  const made = await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ groups: [String(group._id), "64b000000000000000000099"] }) });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.body.data.state, "Draft");
  assert.deepEqual(made.body.data.groups, [String(group._id)]);
  assert.equal((await h.call("GET", `/api/whatsapp/drips/${made.body.data.id}`, { token: bobToken })).status, 404);
  assert.equal((await h.call("PUT", `/api/whatsapp/drips/${made.body.data.id}`, { token: bobToken, body: { state: "Active" } })).status, 404);
  const early = await h.call("POST", `/api/whatsapp/drips/${made.body.data.id}/enroll`, { token: aliceToken, body: { phones: "9800000101" } });
  assert.equal(early.status, 409);
  await h.call("DELETE", `/api/whatsapp/drips/${made.body.data.id}`, { token: aliceToken });
});

test("a drip sends its first step at once, the next a day later, then finishes", { skip }, async () => {
  const made = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody() })).body.data;
  const on = await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  assert.equal(on.body.data.state, "Active");
  graph.length = 0;
  const r = await h.call("POST", `/api/whatsapp/drips/${made.id}/enroll`, { token: aliceToken, body: { phones: "9800000201, 98000 00202 , nope" } });
  assert.deepEqual({ enrolled: r.body.data.enrolled, invalid: r.body.data.invalid }, { enrolled: 2, invalid: ["nope"] });
  assert.ok(await until(() => sentTo("919800000201").length === 1 && sentTo("919800000202").length === 1));
  assert.equal(sentTo("919800000201")[0].template.name, "drip_one");
  const Message = require("../src/models/whatsappMessageModel");
  assert.equal((await Message.findOne({ to: "919800000201", source: "DRIP" }).lean()).billingState, "reserved");

  // Nothing more until a day has passed.
  await drips().processDue({ now: new Date(Date.now() + 2 * HOUR) });
  assert.equal(sentTo("919800000201").length, 1);
  await drips().processDue({ now: new Date(Date.now() + DAY + HOUR) });
  assert.equal(sentTo("919800000201").length, 2);
  assert.equal(sentTo("919800000201")[1].template.name, "drip_two");
  const list = (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data;
  assert.ok(list.every((e) => e.status === "completed"));
  assert.deepEqual(list[0].history.map((x) => x.status), ["sent", "sent"]);
  const summary = (await h.call("GET", "/api/whatsapp/drips", { token: aliceToken })).body.data.find((d) => d.id === made.id);
  assert.equal(summary.enrollments.completed, 2);

  // Enrolling the same number again starts them over.
  const again = await h.call("POST", `/api/whatsapp/drips/${made.id}/enroll`, { token: aliceToken, body: { phones: ["9800000201"] } });
  assert.equal(again.body.data.restarted, 1);
  await h.call("DELETE", `/api/whatsapp/drips/${made.id}`, { token: aliceToken });
});

test("a paused drip holds its contacts; group members join on their own (not unsubscribed ones)", { skip }, async () => {
  const made = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ groups: [String(group._id)], steps: [{ templateId: String(tpl._id), wait: "duration", amount: 1, unit: "hours" }] }) })).body.data;
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  await until(async () => (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data.length === 1);
  const list = (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data;
  assert.deepEqual(list.map((e) => [e.phone, e.name, e.source]), [["919700000001", "Ravi", "group"]]);
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Paused" } });
  graph.length = 0;
  await drips().processDue({ now: new Date(Date.now() + 2 * HOUR) });
  assert.equal(graph.length, 0);
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  await drips().processDue({ now: new Date(Date.now() + 2 * HOUR) });
  assert.equal(sentTo("919700000001").length, 1);
  // A later tick never enrols the same member twice.
  await drips().processDue({ now: new Date(Date.now() + 3 * HOUR) });
  assert.equal((await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data.length, 1);
  await h.call("DELETE", `/api/whatsapp/drips/${made.id}`, { token: aliceToken });
});

test("a keyword in a customer's message enrols them and the exit keyword takes them off", { skip }, async () => {
  const made = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ trigger: "Keyword", keywords: ["offer"], exitOnKeyword: true, exitKeywords: ["CANCEL"] }) })).body.data;
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  graph.length = 0;
  await post("919800000301", "Any OFFER today?");
  assert.ok(await until(() => sentTo("919800000301").length === 1), "first step sent from the webhook");
  await post("919800000301", "please cancel it");
  await wait(300);
  let e = (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data[0];
  assert.equal(e.status, "active", "only the exact exit keyword counts");
  await post("919800000301", "Cancel");
  assert.ok(await until(async () => (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data[0].status === "exited"));
  await drips().processDue({ now: new Date(Date.now() + 2 * DAY) });
  assert.equal(sentTo("919800000301").length, 1);
  await h.call("DELETE", `/api/whatsapp/drips/${made.id}`, { token: aliceToken });
});

test("a step WhatsApp holds back for pacing (131049) is sent once more after 25 hours", { skip }, async () => {
  const made = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ steps: [{ templateId: String(tpl._id), wait: "now" }] }) })).body.data;
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  graph.length = 0;
  await h.call("POST", `/api/whatsapp/drips/${made.id}/enroll`, { token: aliceToken, body: { phones: "9800000401" } });
  assert.ok(await until(() => sentTo("919800000401").length === 1));
  // Meta's status webhook later marks it failed with 131049.
  const Message = require("../src/models/whatsappMessageModel");
  await Message.updateOne({ to: "919800000401", source: "DRIP" }, { $set: { status: "FAILED", errorCode: "131049" } });
  await drips().processDue({ now: new Date(Date.now() + HOUR) });
  assert.equal(sentTo("919800000401").length, 1, "not before 25 hours");
  await drips().processDue({ now: new Date(Date.now() + 26 * HOUR) });
  assert.equal(sentTo("919800000401").length, 2);
  await drips().processDue({ now: new Date(Date.now() + 60 * HOUR) });
  assert.equal(sentTo("919800000401").length, 2, "only one retry");
  const e = (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data[0];
  assert.deepEqual(e.history.map((x) => x.status), ["failed", "retried"]);
  await h.call("DELETE", `/api/whatsapp/drips/${made.id}`, { token: aliceToken });
});

test("a step that fails to send marks the contact failed with the reason", { skip }, async () => {
  const made = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ steps: [{ templateId: String(tpl._id), wait: "now" }] }) })).body.data;
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  failNext.push(131026);
  await h.call("POST", `/api/whatsapp/drips/${made.id}/enroll`, { token: aliceToken, body: { phones: "9800000501" } });
  assert.ok(await until(async () => (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data[0].status === "failed"));
  const e = (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data[0];
  assert.match(e.lastError, /131026/);
  await h.call("DELETE", `/api/whatsapp/drips/${made.id}`, { token: aliceToken });
});

test("an opted-out contact leaves the drip; a suspended account's steps wait instead of failing", { skip }, async () => {
  const made = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ steps: [{ templateId: String(tpl._id), wait: "duration", amount: 1, unit: "hours" }] }) })).body.data;
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  await h.call("POST", `/api/whatsapp/drips/${made.id}/enroll`, { token: aliceToken, body: { phones: "9800000601, 9800000602" } });
  const Contact = require("../src/models/whatsappContactModel");
  await Contact.create({ userId: alice._id, phone: "919800000602", name: "Out", subscribed: false });
  const controls = require("../src/services/whatsappControls");
  // The panel API is closed while suspended, so this reads the enrolments directly.
  const Enrollment = require("../src/models/whatsappDripEnrollmentModel");
  const byPhone = async () => Object.fromEntries((await Enrollment.find({ dripId: made.id }).lean()).map((e) => [e.phone, e]));
  await controls.updateControl(alice._id, { suspended: true, suspendReason: "Unpaid" });
  let rows;
  try {
    graph.length = 0;
    await drips().processDue({ now: new Date(Date.now() + 2 * HOUR) });
    assert.equal(graph.length, 0, "nothing sent while suspended");
    rows = await byPhone();
  } finally {
    await controls.updateControl(alice._id, { suspended: false });
  }
  assert.equal(rows["919800000602"].status, "exited");
  assert.equal(rows["919800000602"].lastError, "Contact opted out");
  assert.equal(rows["919800000601"].status, "active", "held, not failed");
  assert.match(rows["919800000601"].lastError, /Unpaid/);
  await drips().processDue({ now: new Date(Date.now() + 4 * HOUR) });
  assert.equal(sentTo("919800000601").length, 1, "sent once the account is back");
  assert.equal(sentTo("919800000602").length, 0);
  rows = await byPhone();
  assert.equal(rows["919800000601"].status, "completed");
  await h.call("DELETE", `/api/whatsapp/drips/${made.id}`, { token: aliceToken });
});

test("STOP unsubscribes and replies, ends drips and leaves campaigns; START brings them back", { skip }, async () => {
  const Contact = require("../src/models/whatsappContactModel");
  const sub = async (phone) => (await Contact.findOne({ userId: alice._id, phone }).lean())?.subscribed;
  const texts = (phone) => sentTo(phone).filter((g) => g.type === "text").map((g) => g.text.body);
  const made = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ steps: [{ templateId: String(tpl._id), wait: "duration", amount: 1, unit: "hours" }] }) })).body.data;
  await h.call("PUT", `/api/whatsapp/drips/${made.id}`, { token: aliceToken, body: { state: "Active" } });
  await h.call("POST", `/api/whatsapp/drips/${made.id}/enroll`, { token: aliceToken, body: { phones: "9800000701" } });
  graph.length = 0;
  await post("919800000701", "STOP.");
  assert.ok(await until(async () => (await sub("919800000701")) === false), "unsubscribed");
  assert.ok(await until(() => texts("919800000701").length === 1));
  assert.match(texts("919800000701")[0], /opted out/);
  const e = (await h.call("GET", `/api/whatsapp/drips/${made.id}/enrollments`, { token: aliceToken })).body.data[0];
  assert.equal(e.status, "exited");

  // Campaigns leave the opted-out number out, and refuse a list of only opted-out numbers.
  queued.length = 0;
  const mixed = await h.call("POST", "/api/whatsapp/campaigns", { token: aliceToken, body: { name: "Opt", templateId: String(tpl._id), phoneNumbers: ["9800000701", "9800000702"] } });
  assert.equal(mixed.status, 201, mixed.text);
  assert.deepEqual([mixed.body.totalContacts, mixed.body.skippedOptedOut, queued.length], [1, 1, 1]);
  const only = await h.call("POST", "/api/whatsapp/campaigns", { token: aliceToken, body: { name: "Opt", templateId: String(tpl._id), phoneNumbers: ["9800000701"] } });
  assert.equal(only.status, 400);
  assert.match(only.body.message, /opted out/);

  await post("919800000701", "start");
  assert.ok(await until(async () => (await sub("919800000701")) === true), "subscribed again");
  assert.ok(await until(() => texts("919800000701").length === 2));
  assert.match(texts("919800000701")[1], /Welcome back/);
  await h.call("DELETE", `/api/whatsapp/drips/${made.id}`, { token: aliceToken });
});

test("the owner's own opt-out words and reply replace the defaults", { skip }, async () => {
  const defaults = (await h.call("GET", "/api/whatsapp/opt-settings", { token: aliceToken })).body.data;
  assert.deepEqual(defaults.unsubKeywords, ["stop", "unsubscribe", "opt out"]);
  assert.equal((await h.call("GET", "/api/whatsapp/opt-settings")).status, 401);
  const clash = await h.call("PUT", "/api/whatsapp/opt-settings", { token: aliceToken, body: { unsubKeywords: ["START"] } });
  assert.equal(clash.status, 400);
  const saved = await h.call("PUT", "/api/whatsapp/opt-settings", { token: aliceToken, body: { unsubKeywords: ["Band karo", " band karo "], unsubMessage: "Theek hai, ab message nahi aayega." } });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(saved.body.data.unsubKeywords, ["band karo"]);
  // Bob's settings are his own.
  assert.deepEqual((await h.call("GET", "/api/whatsapp/opt-settings", { token: bobToken })).body.data.unsubKeywords, ["stop", "unsubscribe", "opt out"]);
  graph.length = 0;
  const Contact = require("../src/models/whatsappContactModel");
  await post("919800000901", "stop");
  await wait(300);
  assert.notEqual((await Contact.findOne({ userId: alice._id, phone: "919800000901" }).lean())?.subscribed, false, "STOP is no longer an opt-out word");
  await post("919800000901", "Band  karo!");
  assert.ok(await until(async () => (await Contact.findOne({ userId: alice._id, phone: "919800000901" }).lean())?.subscribed === false));
  assert.ok(await until(() => sentTo("919800000901").some((g) => g.type === "text" && g.text.body === "Theek hai, ab message nahi aayega.")));
  await h.call("PUT", "/api/whatsapp/opt-settings", { token: aliceToken, body: { unsubKeywords: ["stop", "unsubscribe", "opt out"], unsubMessage: defaults.unsubMessage } });
});

test("the public API enrols on an API-trigger drip only", { skip }, async () => {
  const key = (await h.call("POST", "/api/whatsapp/developer/keys", { token: aliceToken, body: { name: "CRM" } })).body.data;
  const manual = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody() })).body.data;
  const api = (await h.call("POST", "/api/whatsapp/drips", { token: aliceToken, body: dripBody({ trigger: "API" }) })).body.data;
  for (const d of [manual, api]) await h.call("PUT", `/api/whatsapp/drips/${d.id}`, { token: aliceToken, body: { state: "Active" } });
  const call = (id, body) => h.call("POST", `/api/v1/drips/${id}/enroll`, { body, headers: { authorization: `Bearer ${key.secret}` } });
  assert.equal((await call(manual.id, { phone: "9800000601" })).status, 409);
  assert.equal((await call(api.id, { phone: "x" })).status, 400);
  const ok = await call(api.id, { phone: "9800000601", name: "Kiran" });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.data.status, "enrolled");
  assert.ok(await until(() => sentTo("919800000601").length === 1));
  const noKey = await h.call("POST", `/api/v1/drips/${api.id}/enroll`, { body: { phone: "9800000602" } });
  assert.equal(noKey.status, 401);
  for (const d of [manual, api]) await h.call("DELETE", `/api/whatsapp/drips/${d.id}`, { token: aliceToken });
});

test("drips saved in a browser move once and arrive switched off", { skip }, async () => {
  const rows = [
    { id: "ld1", name: "Old drip", trigger: "Manual", state: "Active", steps: [{ templateId: String(tpl._id), wait: "now" }] },
    { id: "ld2", name: "No template", steps: [{ templateId: "" }] },
  ];
  const r = await h.call("POST", "/api/whatsapp/drips/import", { token: aliceToken, body: { rows } });
  assert.equal(r.body.data.imported, 1);
  assert.equal(r.body.data.failed[0].id, "ld2");
  assert.equal((await h.call("POST", "/api/whatsapp/drips/import", { token: aliceToken, body: { rows } })).body.data.skipped, 1);
  const moved = (await h.call("GET", "/api/whatsapp/drips", { token: aliceToken })).body.data.find((d) => d.name === "Old drip");
  assert.equal(moved.state, "Draft");
});

/* ---------- Reminders ---------- */
const at = (msFromNow) => {
  const z = require("../src/services/whatsappSchedule").dateToZoned(new Date(Date.now() + msFromNow), "Asia/Kolkata");
  const p = (n) => String(n).padStart(2, "0");
  return `${z.y}-${p(z.m)}-${p(z.d)}T${p(z.hh)}:${p(z.mm)}`;
};

test("a reminder needs a future time, real numbers and your own approved template", { skip }, async () => {
  const base = { name: "Follow up", templateId: String(tpl._id), target: "numbers", numbers: "9800000701", timezone: "Asia/Kolkata" };
  assert.equal((await h.call("POST", "/api/whatsapp/reminders", { token: aliceToken, body: { ...base, at: at(-HOUR) } })).body.message, "Pick a time in the future.");
  assert.match((await h.call("POST", "/api/whatsapp/reminders", { token: aliceToken, body: { ...base, at: at(HOUR), numbers: "98000 00701\nabc" } })).body.message, /not phone numbers: abc/);
  assert.equal((await h.call("POST", "/api/whatsapp/reminders", { token: bobToken, body: { ...base, at: at(HOUR) } })).status, 400);
  assert.equal((await h.call("POST", "/api/whatsapp/reminders", { token: aliceToken, body: { ...base, target: "group", groupId: "64b000000000000000000099", at: at(HOUR) } })).body.message, "Select a contact group.");
  const ok = await h.call("POST", "/api/whatsapp/reminders", { token: aliceToken, body: { ...base, at: at(HOUR), numbers: "9800000701 9800000701, 919800000702" } });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.data.numbers, "919800000701\n919800000702");
  assert.equal(ok.body.data.state, "Scheduled");
  assert.equal((await h.call("GET", "/api/whatsapp/reminders", { token: bobToken })).body.data.length, 0);
  await h.call("DELETE", `/api/whatsapp/reminders/${ok.body.data.id}`, { token: aliceToken });
});

test("a daily reminder starts a campaign when due and moves to the next day", { skip }, async () => {
  const made = (await h.call("POST", "/api/whatsapp/reminders", { token: aliceToken, body: { name: "Daily nudge", templateId: String(tpl._id), target: "group", groupId: String(group._id), at: at(HOUR), repeat: "Daily", timezone: "Asia/Kolkata" } })).body.data;
  const first = new Date(made.nextAt);
  queued.length = 0;
  await reminders().processDue({ now: new Date(first.getTime() - 60e3) });
  assert.equal(queued.length, 0, "not before its time");
  await reminders().processDue({ now: new Date(first.getTime() + 1000) });
  assert.equal(queued.length, 1, "one subscribed group member");
  assert.equal(queued[0].data.to, "919700000001");
  const r = (await h.call("GET", "/api/whatsapp/reminders", { token: aliceToken })).body.data.find((x) => x.id === made.id);
  assert.equal(r.sends, 1);
  assert.equal(new Date(r.nextAt).getTime() - first.getTime(), DAY);
  const campaign = await require("../src/models/whatsappCampaignModel").findById(r.runs[0].campaignId).lean();
  assert.match(campaign.name, /^Reminder: Daily nudge · /);
  // A second runner at the same moment finds nothing left to send.
  await reminders().processDue({ now: new Date(first.getTime() + 2000) });
  assert.equal(queued.length, 1);

  // Paused, then back on: it goes from now, never catching up on missed days.
  await h.call("PUT", `/api/whatsapp/reminders/${made.id}`, { token: aliceToken, body: { status: false } });
  await reminders().processDue({ now: new Date(first.getTime() + DAY + 1000) });
  assert.equal(queued.length, 1);
  const back = await h.call("PUT", `/api/whatsapp/reminders/${made.id}`, { token: aliceToken, body: { status: true } });
  assert.ok(new Date(back.body.data.nextAt).getTime() > Date.now());
  await h.call("DELETE", `/api/whatsapp/reminders/${made.id}`, { token: aliceToken });
});

test("a due reminder that cannot send records why, and a one-off then shows as finished", { skip }, async () => {
  await require("../src/models/whatsappSubscriptionModel").updateMany({ userId: alice._id }, { $set: { status: "EXPIRED" } });
  const made = (await h.call("POST", "/api/whatsapp/reminders", { token: aliceToken, body: { name: "Once", templateId: String(tpl._id), numbers: "9800000801", at: at(HOUR), timezone: "Asia/Kolkata" } })).body.data;
  queued.length = 0;
  await reminders().processDue({ now: new Date(new Date(made.nextAt).getTime() + 1000) });
  const r = (await h.call("GET", "/api/whatsapp/reminders", { token: aliceToken })).body.data.find((x) => x.id === made.id);
  assert.equal(queued.length, 0);
  assert.equal(r.failures, 1);
  assert.equal(r.runs[0].error, "No active WhatsApp plan. Please purchase a plan to send campaigns.");
  assert.equal(r.state, "Finished");
  await require("../src/models/whatsappSubscriptionModel").updateMany({ userId: alice._id }, { $set: { status: "ACTIVE" } });
});

test("reminders saved in a browser move once; a past one-off arrives paused", { skip }, async () => {
  const rows = [
    { id: "lr1", name: "Old past", templateId: String(tpl._id), target: "numbers", numbers: "9800000901", at: "2026-01-01T10:00", repeat: "Once" },
    { id: "lr2", name: "Old weekly", templateId: String(tpl._id), target: "numbers", numbers: "9800000902", at: "2026-01-01T10:00", repeat: "Weekly", weekdays: ["Mo"] },
  ];
  const r = await h.call("POST", "/api/whatsapp/reminders/import", { token: aliceToken, body: { rows } });
  assert.equal(r.body.data.imported, 2, r.text);
  const list = (await h.call("GET", "/api/whatsapp/reminders", { token: aliceToken })).body.data;
  assert.equal(list.find((x) => x.name === "Old past").state, "Paused");
  const weekly = list.find((x) => x.name === "Old weekly");
  assert.equal(weekly.state, "Scheduled");
  assert.equal(new Date(weekly.nextAt).getUTCDay(), 1);
  assert.equal((await h.call("POST", "/api/whatsapp/reminders/import", { token: aliceToken, body: { rows } })).body.data.skipped, 2);
});

test("the scheduler tick runs drips and reminders together and never overlaps", { skip }, async () => {
  const sched = require("../src/services/whatsappAutomationScheduler");
  const [a, b] = await Promise.all([sched.tick(), sched.tick()]);
  assert.ok(a && typeof a === "object");
  assert.equal(b, null);
});
