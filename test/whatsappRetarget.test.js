// Campaign retargeting (segments + the contacts in one) and the AI template writer, against the
// real app and a throwaway mongod. The AI gateway is replaced, so nothing reaches Claude or OpenAI.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const PNID = "7770001";
let h;
let alice;
let aliceToken;
let bobToken;
let campaign;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  const fixtures = require("./helpers/securityFixtures");
  alice = await fixtures.makeUser({ name: "Alice" });
  aliceToken = fixtures.tokenFor(alice);
  bobToken = fixtures.tokenFor(await fixtures.makeUser({ name: "Bob" }));

  const Template = require("../src/models/whatsappTemplateModel");
  const Campaign = require("../src/models/whatsappCampaignModel");
  const Message = require("../src/models/whatsappMessageModel");
  const Contact = require("../src/models/whatsappContactModel");

  const template = await Template.create({
    name: "diwali_offer", category: "MARKETING", language: "en", status: "APPROVED", createdBy: alice._id,
    bodyText: "Hi {{1}}, Diwali sale is live.",
    buttons: [{ type: "QUICK_REPLY", text: "Show offers" }, { type: "URL", text: "Shop", url: "https://example.com" }],
  });
  campaign = await Campaign.create({ name: "Diwali", templateId: template._id, createdBy: alice._id, status: "COMPLETED", totalContacts: 7 });
  const at = (min) => new Date(Date.now() - min * 60000);
  const out = (to, status, extra = {}) => ({ campaignId: campaign._id, phoneNumberId: PNID, to, direction: "OUTBOUND", type: "TEMPLATE", status, sentAt: at(60), ...extra });
  await Message.create([
    out("919800000001", "READ", { readAt: at(50), contactName: "Asha" }), // read + tapped the button
    out("919800000002", "READ", { readAt: at(50) }), // read + typed a reply
    out("919800000003", "READ", { readAt: at(50) }), // read, no reply
    out("919800000004", "DELIVERED", { deliveredAt: at(55) }), // delivered, not read
    out("919800000005", "FAILED"), // failed
    out("919800000006", "READ", { readAt: at(50) }), // unsubscribed: left out everywhere
    out("919800000007", "QUEUED", { sentAt: null }), // not sent yet
  ]);
  const inbound = (from, text, min) => ({ phoneNumberId: PNID, to: from, direction: "INBOUND", type: "TEXT", textBody: text, status: "DELIVERED", sentAt: at(min) });
  await Message.create([
    inbound("919800000001", "show offers", 40),
    inbound("919800000002", "Price for the blue one?", 40),
    inbound("919800000003", "Hello", 120), // before the campaign reached them: not a reply
    inbound("919800000006", "STOP", 30),
  ]);
  await Contact.create({ userId: alice._id, phone: "919800000006", subscribed: false });
});

after(async () => {
  if (h) await h.close();
});

test("segments sort a campaign by read, reply, button tap and failure", { skip }, async () => {
  const r = await h.call("GET", `/api/whatsapp/campaigns/${campaign._id}/segments`, { token: aliceToken });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.data.counts, { all: 6, delivered: 4, read: 3, unread: 1, replied: 2, not_replied: 2, clicked: 1, failed: 1 });
  assert.deepEqual(r.body.data.buttons, ["show offers"]);
  assert.equal(r.body.data.optedOut, 1);
});

test("retarget returns the contacts in one segment", { skip }, async () => {
  const pick = async (segment) => {
    const r = await h.call("POST", `/api/whatsapp/campaigns/${campaign._id}/retarget`, { token: aliceToken, body: { segment } });
    assert.equal(r.status, 200, r.text);
    return r.body.data.contacts.map((c) => c.phone).sort();
  };
  assert.deepEqual(await pick("clicked"), ["919800000001"]);
  assert.deepEqual(await pick("not_replied"), ["919800000003", "919800000004"]);
  assert.deepEqual(await pick("unread"), ["919800000004"]);
  assert.deepEqual(await pick("failed"), ["919800000005"]);
  const bad = await h.call("POST", `/api/whatsapp/campaigns/${campaign._id}/retarget`, { token: aliceToken, body: { segment: "everyone" } });
  assert.equal(bad.status, 400);
});

test("only the campaign's owner can see its segments", { skip }, async () => {
  assert.equal((await h.call("GET", `/api/whatsapp/campaigns/${campaign._id}/segments`)).status, 401);
  assert.equal((await h.call("GET", `/api/whatsapp/campaigns/${campaign._id}/segments`, { token: bobToken })).status, 404);
  assert.equal((await h.call("POST", `/api/whatsapp/campaigns/${campaign._id}/retarget`, { token: bobToken, body: { segment: "read" } })).status, 404);
});

test("the AI template writer runs on the gateway and cleans what comes back", { skip }, async () => {
  const ai = require("../src/services/ai/aiGateway");
  const real = ai.complete;
  const seen = [];
  ai.complete = async (req) => {
    seen.push(req);
    return {
      json: {
        name: "Diwali Sale Offer!!", category: "MARKETING", headerType: "TEXT", headerText: "Diwali {{1}} Sale",
        bodyText: "Hi {{1}}, get {{2}} off this Diwali.", footerText: "Reply STOP to opt out",
        buttons: [
          { type: "QUICK_REPLY", text: "Show me the offers please", phoneNumber: "", url: "" },
          { type: "URL", text: "Shop", phoneNumber: "", url: "http://insecure.example" },
          { type: "PHONE_NUMBER", text: "Call us", phoneNumber: "+91 98765 43210", url: "" },
        ],
        exampleBodyValues: ["Asha"],
      },
    };
  };
  try {
    const r = await h.call("POST", "/api/whatsapp/templates/ai-generate", { token: aliceToken, body: { prompt: "Diwali sale 20% off", category: "utility" } });
    assert.equal(r.status, 200, r.text);
    const t = r.body.data;
    assert.equal(seen[0].feature, "template_writer");
    assert.equal(String(seen[0].userId), String(alice._id));
    assert.match(seen[0].messages[0].content, /^Category: UTILITY/);
    assert.equal(t.name, "diwali_sale_offer");
    assert.equal(t.category, "UTILITY");
    assert.equal(t.headerText, "Diwali Sale");
    assert.deepEqual(t.buttons.map((b) => [b.type, b.text]), [["QUICK_REPLY", "Show me the offers p"], ["PHONE_NUMBER", "Call us"]]);
    assert.deepEqual(t.exampleBodyValues, ["Asha", "Sample 2"]);

    ai.complete = async () => { throw Object.assign(new Error("Today's AI limit for this account is used up"), { status: 429 }); };
    const limited = await h.call("POST", "/api/whatsapp/templates/ai-generate", { token: aliceToken, body: { prompt: "x" } });
    assert.equal(limited.status, 429);
    assert.equal((await h.call("POST", "/api/whatsapp/templates/ai-generate", { token: aliceToken, body: {} })).status, 400);
  } finally {
    ai.complete = real;
  }
});
