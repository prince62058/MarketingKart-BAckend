// The campaign send worker against the real app and a throwaway mongod. axios is replaced: every
// Graph send is recorded, nothing reaches Meta. The queue records its jobs instead of using Redis,
// and the test runs each job through the worker's real handler, as BullMQ would.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const PNID = "8880042";
const axios = require(path.join(__dirname, "..", "node_modules", "axios"));
const realPost = axios.post;
const graph = [];
const queued = [];
let failNext = 0;
let h;
let alice;
let token;
let tpl;

before(async () => {
  if (skip) return;
  axios.post = async (url, body) => {
    if (url.endsWith(`/${PNID}/messages`)) {
      if (failNext > 0) {
        failNext -= 1;
        throw Object.assign(new Error("Request failed"), { response: { status: 500, data: { error: { code: 2, message: "Service temporarily unavailable" } } } });
      }
      graph.push(body);
      return { data: { messages: [{ id: `wamid.c.${graph.length}` }] } };
    }
    throw new Error(`unexpected network call: POST ${url}`);
  };
  h = await bootSecurityHarness({ env: { WHATSAPP_TOKEN_ENCRYPTION_KEY: "ef".repeat(32) } });
  require("../src/queues/whatsappQueue").addBulk = async (jobs) => { queued.push(...jobs); return jobs; };
  const fixtures = require("./helpers/securityFixtures");
  alice = await fixtures.makeUser({ name: "Alice", whatsappWallet: 500 });
  token = fixtures.tokenFor(alice);
  await require("../src/models/whatsappAccountModel").create({ userId: alice._id, phoneNumberId: PNID, wabaId: "40299", phoneNumber: "+91 91111 55042", accessToken: "t", status: "CONNECTED" });
  tpl = await require("../src/models/whatsappTemplateModel").create({ name: "sends_one", category: "UTILITY", language: "en", status: "APPROVED", createdBy: alice._id, bodyText: "Hello", components: [{ type: "BODY", text: "Hello" }] });
  const plan = await require("../src/models/whatsappPlanModel").create({ title: "Sends plan", price: 1, contactLimit: 1000, campaignLimit: 50 });
  await require("../src/models/whatsappSubscriptionModel").create({ userId: alice._id, planId: plan._id, status: "ACTIVE", startDate: new Date(Date.now() - 86400e3), endDate: new Date(Date.now() + 30 * 86400e3) });
});

after(async () => {
  axios.post = realPost;
  if (h) await h.close();
});

const worker = () => require("../src/workers/whatsappWorker");
const run = (job, attemptsMade = 0) => worker().processJob({ data: job.data, opts: { attempts: 3 }, attemptsMade });
const Message = () => require("../src/models/whatsappMessageModel");
const Campaign = () => require("../src/models/whatsappCampaignModel");
async function launch(phones, extra = {}) {
  queued.length = 0;
  const res = await h.call("POST", "/api/whatsapp/campaigns", { token, body: { name: "Sends", templateId: String(tpl._id), phoneNumbers: phones, ...extra } });
  assert.equal(res.status, 201, res.text);
  return { id: String(res.body.data._id), jobs: [...queued] };
}

test("a message is sent once however many jobs run for it", { skip }, async () => {
  const { id, jobs } = await launch(["9800001001", "9800001002"]);
  graph.length = 0;
  await Promise.all([...jobs, ...jobs].map((j) => run(j)));
  assert.equal(graph.length, 2, "two contacts, two sends, though every job ran twice at once");
  for (const j of jobs) await run(j);
  assert.equal(graph.length, 2);
  const c = await Campaign().findById(id).lean();
  assert.equal(c.stats.sent, 2);
  assert.equal(c.status, "COMPLETED");
  assert.equal(await Message().countDocuments({ campaignId: id, status: "SENT" }), 2);
});

test("pause holds the rest, resume sends only what was left, at the campaign's pace", { skip }, async () => {
  const { id, jobs } = await launch(["9800001101", "9800001102", "9800001103"], { sendRatePerMinute: 30 });
  graph.length = 0;
  await run(jobs[0]);
  assert.equal((await h.call("PUT", `/api/whatsapp/campaigns/${id}/pause`, { token })).status, 200);
  await run(jobs[1]);
  assert.equal(graph.length, 1, "nothing sent while paused");
  queued.length = 0;
  const resumed = await h.call("PUT", `/api/whatsapp/campaigns/${id}/resume`, { token });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.body.requeuedCount, 2);
  assert.deepEqual(queued.map((j) => j.opts.delay), [0, 2000], "spaced at 30 a minute");
  // The original job for the third contact is still waiting, and so is its new copy: one send.
  for (const j of [...queued, jobs[2]]) await run(j);
  assert.equal(graph.length, 3);
  assert.equal((await h.call("PUT", `/api/whatsapp/campaigns/${id}/resume`, { token })).status, 400, "only a paused campaign resumes");
});

test("a failed try gives the message back for the retry; a later duplicate does not send", { skip }, async () => {
  const { jobs } = await launch(["9800001201"]);
  graph.length = 0;
  failNext = 1;
  await assert.rejects(run(jobs[0], 0));
  await run(jobs[0], 1);
  await run(jobs[0], 2);
  assert.equal(graph.length, 1);
});

test("deleting a campaign refunds only messages that never went out and keeps sent ones", { skip }, async () => {
  const { id, jobs } = await launch(["9800001301", "9800001302"]);
  await run(jobs[0]);
  const before = Number((await require("../src/models/userModel").findById(alice._id).lean()).whatsappWallet);
  const del = await h.call("DELETE", `/api/whatsapp/campaigns/${id}`, { token });
  assert.equal(del.status, 200, del.text);
  const after = Number((await require("../src/models/userModel").findById(alice._id).lean()).whatsappWallet);
  const sent = await Message().findOne({ campaignId: id, to: "919800001301" }).lean();
  assert.ok(sent, "the sent message stays");
  assert.equal(sent.billingState, "reserved", "its charge waits for Meta's delivery receipt");
  assert.equal(await Message().countDocuments({ campaignId: id, to: "919800001302" }), 0);
  assert.ok(after > before, "the unsent message's hold came back");
  assert.ok(after - before < 1, "only one message's worth");
});

test("{{1}} gets the saved contact name for a bare number, else \"Customer\", never a number or a made-up name", { skip }, async () => {
  const named = await require("../src/models/whatsappTemplateModel").create({ name: "hi_name", category: "UTILITY", language: "en", status: "APPROVED", createdBy: alice._id, bodyText: "Hi {{1}}, your order is ready", components: [{ type: "BODY", text: "Hi {{1}}, your order is ready" }] });
  const { normalizePhone } = require("../src/services/whatsappContactService");
  await require("../src/models/whatsappContactModel").create({ userId: alice._id, name: "Asha", phone: normalizePhone("9800001401") });
  queued.length = 0;
  const res = await h.call("POST", "/api/whatsapp/campaigns", { token, body: { name: "Names", templateId: String(named._id), phoneNumbers: ["9800001401", "9800001402"] } });
  assert.equal(res.status, 201, res.text);
  const rows = await Message().find({ campaignId: res.body.data._id }).sort({ recipientPhone: 1, to: 1, createdAt: 1 }).lean();
  const bodies = rows.map((m) => m.textBody).sort();
  assert.deepEqual(bodies, ["Hi Asha, your order is ready", "Hi Customer, your order is ready"]);
});

test("sample numbers an old app build adds by itself are never messaged or charged", { skip }, async () => {
  const before = (await require("../src/models/userModel").findById(alice._id).lean()).whatsappWallet;
  const onlySamples = await h.call("POST", "/api/whatsapp/campaigns", { token, body: { name: "Samples", templateId: String(tpl._id), phoneNumbers: ["+918765432109", "+919876543210"] } });
  assert.equal(onlySamples.status, 400);
  assert.equal((await require("../src/models/userModel").findById(alice._id).lean()).whatsappWallet, before);
  const { id } = await launch(["+919811223344", "9800001501"]);
  const to = (await Message().find({ campaignId: id }).lean()).map((m) => m.recipientPhone || m.to || m.phone);
  assert.equal(to.length, 1);
  assert.ok(String(to[0]).endsWith("9800001501"));
});
