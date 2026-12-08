// Team inbox: an owner adds teammates by mobile; a teammate signs in with their own account and
// works in the owner's inbox through x-mk-account. Runs against the real app and a throwaway
// mongod; WhatsApp sends are replaced, so nothing reaches Meta.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const PNID = "8880001";
let h;
let owner;
let ownerToken;
let ravi; // agent, only assigned chats
let raviToken;
let meena; // manager
let meenaToken;
let stranger;
let strangerToken;
let chats; // [c1 assigned to Ravi, c2 unassigned, c3 assigned to Meena]
let seats = {};

const as = (token, ownerId) => ({ token, headers: ownerId ? { "x-mk-account": String(ownerId) } : {} });

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  const fixtures = require("./helpers/securityFixtures");
  owner = await fixtures.makeUser({ name: "Owner" });
  ownerToken = fixtures.tokenFor(owner);
  ravi = await fixtures.makeUser({ name: "Ravi K" });
  raviToken = fixtures.tokenFor(ravi);
  meena = await fixtures.makeUser({ name: "Meena S" });
  meenaToken = fixtures.tokenFor(meena);
  stranger = await fixtures.makeUser({ name: "Stranger" });
  strangerToken = fixtures.tokenFor(stranger);
  const business = await fixtures.makeBusiness(owner, { businessName: "Test Shoes" });

  const Account = require("../src/models/whatsappAccountModel");
  await Account.create({ userId: owner._id, phoneNumberId: PNID, wabaId: "waba-1", accessToken: "token-1", status: "CONNECTED" });
  const Conversation = require("../src/models/whatsappConversationModel");
  chats = await Conversation.create([
    { businessId: business._id, wabaId: "waba-1", phoneNumberId: PNID, customerPhone: "919811100001", customerName: "Asha", lastMessageAt: new Date(Date.now() - 1000) },
    { businessId: business._id, wabaId: "waba-1", phoneNumberId: PNID, customerPhone: "919811100002", customerName: "Kiran", lastMessageAt: new Date(Date.now() - 2000) },
    { businessId: business._id, wabaId: "waba-1", phoneNumberId: PNID, customerPhone: "919811100003", customerName: "Dev", lastMessageAt: new Date(Date.now() - 3000) },
  ]);
  const Message = require("../src/models/whatsappMessageModel");
  await Message.create(chats.map((c) => ({ conversationId: c._id, businessId: business._id, phoneNumberId: PNID, to: c.customerPhone, direction: "INBOUND", type: "TEXT", textBody: "Hi", status: "DELIVERED", sentAt: new Date() })));

  // WhatsApp sends never leave the test.
  const cloud = require("../src/services/whatsappCloudApiService");
  cloud.sendTextMessage = async () => ({ messages: [{ id: `wamid.test.${Date.now()}` }] });
});

after(async () => {
  if (h) await h.close();
});

test("the owner adds teammates by mobile; bad and duplicate numbers are refused", { skip }, async () => {
  const add = (body) => h.call("POST", "/api/whatsapp/chat/team", { token: ownerToken, body });
  const r1 = await add({ name: "Ravi", mobile: `+91 ${ravi.mobile}`, role: "agent", onlyAssigned: true });
  assert.equal(r1.status, 201, r1.text);
  assert.equal(r1.body.data.joined, false);
  seats.ravi = r1.body.data._id;
  const r2 = await add({ name: "Meena", mobile: String(meena.mobile), role: "manager" });
  assert.equal(r2.status, 201, r2.text);
  seats.meena = r2.body.data._id;

  assert.equal((await add({ name: "Ravi again", mobile: String(ravi.mobile) })).status, 409);
  assert.equal((await add({ name: "Me", mobile: String(owner.mobile) })).status, 400);
  assert.equal((await add({ name: "Bad", mobile: "12345" })).status, 400);

  const Conversation = require("../src/models/whatsappConversationModel");
  await Conversation.updateOne({ _id: chats[0]._id }, { assignedTo: seats.ravi });
  await Conversation.updateOne({ _id: chats[2]._id }, { assignedTo: seats.meena });
});

test("a teammate finds the accounts they are on", { skip }, async () => {
  const r = await h.call("GET", "/api/whatsapp/chat/team/me", { token: raviToken });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.data.length, 1);
  assert.equal(r.body.data[0].ownerId, String(owner._id));
  assert.equal(r.body.data[0].accountName, "Test Shoes");
  const none = await h.call("GET", "/api/whatsapp/chat/team/me", { token: strangerToken });
  assert.deepEqual(none.body.data, []);
});

test("someone without a seat cannot open the owner's inbox", { skip }, async () => {
  const r = await h.call("GET", "/api/whatsapp/chat/conversations", as(strangerToken, owner._id));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "TEAM_ACCESS");
});

test("a teammate reads the owner's panel config, and is held to the owner's suspension", { skip }, async () => {
  const cfg = await h.call("GET", "/api/whatsapp/panel-config", as(raviToken, owner._id));
  assert.equal(cfg.status, 200, cfg.text);
  assert.equal(cfg.body.data.suspended, false);

  const fixtures = require("./helpers/securityFixtures");
  const held = await fixtures.makeUser({ name: "Held Owner" });
  await fixtures.makeBusiness(held);
  await require("../src/models/whatsappControlModel").create({ userId: held._id, suspended: true, suspendReason: "Unpaid bill" });
  await require("../src/models/whatsappAgentModel").create({ ownerId: held._id, mobile: ravi.mobile, name: "Ravi", role: "manager" });
  const r = await h.call("GET", "/api/whatsapp/chat/conversations", as(raviToken, held._id));
  assert.equal(r.status, 423, r.text);
  assert.equal(r.body.code, "ACCOUNT_SUSPENDED");
  // Ravi's own account is not suspended, and the suspension does not follow him there.
  assert.equal((await h.call("GET", "/api/whatsapp/chat/conversations", { token: raviToken })).status, 200);
});

test("an agent sees only their own chats and cannot open others", { skip }, async () => {
  const r = await h.call("GET", "/api/whatsapp/chat/conversations", as(raviToken, owner._id));
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.data.map((c) => c.customerName), ["Asha"]);
  assert.equal(r.body.data[0].assignedName, "Ravi");

  const mine = await h.call("GET", `/api/whatsapp/chat/conversations/${chats[0]._id}`, as(raviToken, owner._id));
  assert.equal(mine.status, 200, mine.text);
  const other = await h.call("GET", `/api/whatsapp/chat/conversations/${chats[2]._id}`, as(raviToken, owner._id));
  assert.equal(other.status, 404);
  const unassigned = await h.call("GET", `/api/whatsapp/chat/conversations/${chats[1]._id}`, as(raviToken, owner._id));
  assert.equal(unassigned.status, 404);
});

test("a teammate is kept to inbox routes only", { skip }, async () => {
  for (const [method, route] of [
    ["GET", "/api/whatsapp/wallet/balance"],
    ["GET", "/api/whatsapp/wallet/transactions"],
    ["POST", "/api/whatsapp/wallet/create-order"],
    ["GET", "/api/whatsapp/templates"],
    ["GET", "/api/whatsapp/campaigns"],
    ["GET", "/api/whatsapp/contacts"],
    ["GET", "/api/whatsapp/contacts/export"],
    ["POST", "/api/whatsapp/chat/team"],
    ["DELETE", `/api/whatsapp/chat/team/${seats.meena}`],
    ["GET", "/api/whatsapp/chat/team/me"],
    ["PUT", "/api/whatsapp/chat/bot-config"],
    ["GET", "/api/whatsapp/developer/keys"],
  ]) {
    const r = await h.call(method, route, as(meenaToken, owner._id));
    assert.equal(r.status, 403, `${method} ${route} → ${r.status}`);
    assert.equal(r.body.code, "TEAM_ROUTE", `${method} ${route}`);
  }
  // Without the header the same person is just themselves.
  const own = await h.call("GET", "/api/whatsapp/chat/conversations", { token: meenaToken });
  assert.equal(own.status, 200);
  assert.deepEqual(own.body.data, []);
});

test("a manager sees every chat and the filters narrow it", { skip }, async () => {
  const all = await h.call("GET", "/api/whatsapp/chat/conversations", as(meenaToken, owner._id));
  assert.equal(all.status, 200, all.text);
  assert.equal(all.body.data.length, 3);
  const unassigned = await h.call("GET", "/api/whatsapp/chat/conversations?assigned=unassigned", as(meenaToken, owner._id));
  assert.deepEqual(unassigned.body.data.map((c) => c.customerName), ["Kiran"]);
  const mine = await h.call("GET", "/api/whatsapp/chat/conversations?assigned=mine", as(meenaToken, owner._id));
  assert.deepEqual(mine.body.data.map((c) => c.customerName), ["Dev"]);
});

test("a reply records who sent it", { skip }, async () => {
  const r = await h.call("POST", `/api/whatsapp/chat/conversations/${chats[0]._id}/send`, { ...as(raviToken, owner._id), body: { text: "Hello from Ravi" } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.data.sentBy.name, "Ravi");
  const list = await h.call("GET", `/api/whatsapp/chat/conversations/${chats[0]._id}`, { token: ownerToken });
  const last = list.body.data[list.body.data.length - 1];
  assert.equal(last.sentBy.name, "Ravi");
  assert.equal(String(last.sentBy.userId), String(ravi._id));
});

test("assignment rules: agents pass on their own chats, managers and owners assign any", { skip }, async () => {
  const assign = (token, ownerId, chat, agentId) =>
    h.call("PUT", `/api/whatsapp/chat/conversations/${chat._id}/assign`, { ...as(token, ownerId), body: { agentId } });

  // Ravi cannot grab Meena's chat (he cannot even see it).
  assert.equal((await assign(raviToken, owner._id, chats[2], seats.ravi)).status, 404);
  // Ravi passes his chat to Meena, then cannot see it any more.
  const passed = await assign(raviToken, owner._id, chats[0], seats.meena);
  assert.equal(passed.status, 200, passed.text);
  assert.equal(passed.body.data.assignedName, "Meena");
  assert.equal((await h.call("GET", `/api/whatsapp/chat/conversations/${chats[0]._id}`, as(raviToken, owner._id))).status, 404);
  // Meena (manager) gives the unassigned chat to Ravi.
  assert.equal((await assign(meenaToken, owner._id, chats[1], seats.ravi)).status, 200);
  // The owner un-assigns a chat.
  const cleared = await assign(ownerToken, null, chats[1], null);
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.body.data.assignedTo, null);
  // Assigning to someone who is not on the team fails.
  assert.equal((await assign(ownerToken, null, chats[1], String(stranger._id))).status, 400);
});

test("an agent allowed unassigned chats can claim one", { skip }, async () => {
  const u = await h.call("PUT", `/api/whatsapp/chat/team/${seats.ravi}`, { token: ownerToken, body: { onlyAssigned: false } });
  assert.equal(u.status, 200, u.text);
  const list = await h.call("GET", "/api/whatsapp/chat/conversations", as(raviToken, owner._id));
  assert.deepEqual(list.body.data.map((c) => c.customerName), ["Kiran"]);
  const claim = await h.call("PUT", `/api/whatsapp/chat/conversations/${chats[1]._id}/assign`, { ...as(raviToken, owner._id), body: { agentId: seats.ravi } });
  assert.equal(claim.status, 200, claim.text);
  // An agent cannot hand an unassigned chat to someone else.
  const Conversation = require("../src/models/whatsappConversationModel");
  await Conversation.updateOne({ _id: chats[1]._id }, { assignedTo: null });
  const push = await h.call("PUT", `/api/whatsapp/chat/conversations/${chats[1]._id}/assign`, { ...as(raviToken, owner._id), body: { agentId: seats.meena } });
  assert.equal(push.status, 403);
});

test("switching a seat off or removing it shuts the door and frees its chats", { skip }, async () => {
  const off = await h.call("PUT", `/api/whatsapp/chat/team/${seats.ravi}`, { token: ownerToken, body: { active: false } });
  assert.equal(off.status, 200);
  assert.equal((await h.call("GET", "/api/whatsapp/chat/conversations", as(raviToken, owner._id))).status, 403);

  const team = await h.call("GET", "/api/whatsapp/chat/team", { token: ownerToken });
  const m = team.body.data.find((s) => s._id === seats.meena);
  assert.equal(m.joined, true);
  assert.ok(m.openChats >= 1);

  const gone = await h.call("DELETE", `/api/whatsapp/chat/team/${seats.meena}`, { token: ownerToken });
  assert.equal(gone.status, 200);
  const Conversation = require("../src/models/whatsappConversationModel");
  assert.equal(await Conversation.countDocuments({ assignedTo: seats.meena }), 0);
  assert.equal((await h.call("GET", "/api/whatsapp/chat/conversations", as(meenaToken, owner._id))).status, 403);
});

test("an admin account is never opened through a seat", { skip }, async () => {
  const fixtures = require("./helpers/securityFixtures");
  const admin = await fixtures.makeAdmin();
  const Agent = require("../src/models/whatsappAgentModel");
  await Agent.create({ ownerId: admin._id, mobile: stranger.mobile, name: "Sneaky", role: "manager" });
  const r = await h.call("GET", "/api/whatsapp/chat/conversations", as(strangerToken, admin._id));
  assert.equal(r.status, 403);
});
