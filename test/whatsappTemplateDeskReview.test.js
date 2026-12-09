// Super admin desk review of customer templates is off unless TEMPLATE_DESK_REVIEW=on: a customer's
// template goes straight to Meta by default, and only waits for the super admin when the flag is on.
// The models, the template service, notifications and the Meta upload are fakes; no network, no database.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const root = path.join(__dirname, "..");
const fake = (id, exports) => {
  const file = require.resolve(path.join(root, id));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const USER = "64b0000000000000000000a2";
const state = { saved: [], uploads: [], notes: [] };

fake("src/services/whatsappTemplateService", {
  createTemplate: async (data) => {
    state.saved.push(data);
    return { _id: "tpl-1", ...data };
  },
});
fake("src/services/whatsappCloudApiService", {
  uploadTemplateToMeta: async (template) => {
    state.uploads.push(template);
    return { id: "meta-tpl-1", status: "PENDING" };
  },
  uploadTemplateHeaderSample: async () => "handle",
});
fake("src/helpers/appNotificationHelper", { sendTemplateStatusNotification: async (note) => { state.notes.push(note); } });
fake("src/models/whatsappAccountModel", {
  findOne: async () => ({ userId: USER, wabaId: "waba-1", phoneNumberId: "pn-1", accessToken: "token-1", status: "CONNECTED" }),
});
fake("src/models/whatsappTemplateModel", {
  deleteOne: async () => ({ deletedCount: 0 }),
  countDocuments: async () => 0,
  find: () => ({ sort: () => ({ limit: () => ({ populate: () => ({ lean: async () => [{ _id: "tpl-9", deskReview: "PENDING" }] }) }) }) }),
});
fake("src/models/whatsappSubscriptionModel", {
  findOne: () => ({
    populate: async () => ({ planId: { templateLimit: 50 }, startDate: new Date(Date.now() - 864e5), endDate: new Date(Date.now() + 864e5) }),
  }),
});
fake("src/models/whatsappFlowModel", { findOne: async () => null });
fake("src/queues/whatsappQueue", { add: async () => {}, addBulk: async () => {}, on: () => {} });

const { createTemplate, listReviews } = require("../src/controllers/whatsappTemplateController");

async function customerCreates() {
  Object.assign(state, { saved: [], uploads: [], notes: [] });
  const res = { statusCode: 0, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  await createTemplate({ user: { _id: USER, userType: "USER" }, body: { name: "Weekend Offer", category: "MARKETING", bodyText: "Hi {{1}}, 20% off this weekend." } }, res);
  return res;
}

test("by default a customer's template goes straight to Meta, with no desk review", async () => {
  delete process.env.TEMPLATE_DESK_REVIEW;
  const res = await customerCreates();
  assert.equal(res.statusCode, 201);
  assert.equal(state.uploads.length, 1);
  assert.equal(state.uploads[0].name, "weekend_offer");
  assert.equal(state.saved[0].deskReview, undefined);
  assert.equal(state.saved[0].metaTemplateId, "meta-tpl-1");
});

test("with TEMPLATE_DESK_REVIEW=on the template waits for the super admin and is not sent to Meta", async () => {
  process.env.TEMPLATE_DESK_REVIEW = "on";
  try {
    const res = await customerCreates();
    assert.equal(res.statusCode, 201);
    assert.equal(state.uploads.length, 0);
    assert.equal(state.saved[0].deskReview, "PENDING");
    assert.equal(state.saved[0].metaTemplateId, null);
    assert.equal(state.notes[0].status, "DESK");
  } finally {
    delete process.env.TEMPLATE_DESK_REVIEW;
  }
});

test("the review list answers 404 while desk review is off, so the super admin panel hides its review step", async () => {
  const call = async () => {
    const res = { statusCode: 0, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (payload) => { res.body = payload; return res; };
    await listReviews({ user: { _id: USER, userType: "ADMIN" } }, res);
    return res;
  };
  delete process.env.TEMPLATE_DESK_REVIEW;
  assert.equal((await call()).statusCode, 404);
  process.env.TEMPLATE_DESK_REVIEW = "on";
  try {
    const on = await call();
    assert.equal(on.statusCode, 200);
    assert.equal(on.body.data.length, 1);
  } finally {
    delete process.env.TEMPLATE_DESK_REVIEW;
  }
});
