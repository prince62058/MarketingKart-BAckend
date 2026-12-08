// Captured Razorpay payments the app never reported (app closed mid-checkout). Report mode only
// lists them; credit mode credits each once, to the wallet its order was made for, through the
// same handler the app calls. Razorpay is a local stand-in.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness, fake } = require("./helpers/securityHarness");
const fixtures = require("./helpers/securityFixtures");

const skip = !hasMongod;
const orders = new Map();
const payments = [];
let seq = 0;
class FakeRazorpay {
  constructor() {
    this.orders = { fetch: async (id) => orders.get(id) };
    this.payments = { all: async ({ skip = 0, count = 100 }) => ({ items: payments.slice(skip, skip + count) }) };
  }
}
function paid(rupees, notes, status = "captured") {
  const id = `order_rc_${++seq}`;
  orders.set(id, { id, amount: rupees * 100, amount_paid: rupees * 100, status: "paid", notes });
  const payment = { id: `pay_rc_${seq}`, order_id: id, status, amount: rupees * 100 };
  payments.push(payment);
  return payment;
}

let h;
let user;
let reconcile;
const User = () => require("../src/models/userModel");
const quiet = { warn() {}, info() {} };

before(async () => {
  if (skip) return;
  fake("razorpay", FakeRazorpay);
  h = await bootSecurityHarness({ replSet: true, env: { RAZORPAY_KEY_ID: "rzp_test_unit", RAZORPAY_KEY_SECRET: "unit_test_secret" } });
  user = await fixtures.makeUser({ wallet: 0, whatsappWallet: 0 });
  reconcile = require("../src/services/paymentReconcile");
  // Collections must exist before a transaction writes to them (they always do in production).
  const models = ["transtionModel", "whatsappTransactionModel", "userModel", "subscriptionModel"].map((m) => require(`../src/models/${m}`));
  models.push(require("../src/helpers/paymentClaim").Claim, require("../src/modules/aiVideo/aiVideo.model"));
  for (const M of models) { await M.createCollection().catch(() => {}); await M.init(); }
});
after(async () => {
  delete process.env.PAYMENT_RECONCILE;
  if (h) await h.close();
});

test("report mode lists an unreported payment and credits nothing", { skip }, async () => {
  process.env.PAYMENT_RECONCILE = "report";
  const p = paid(500, { userId: String(user._id) });
  const { found } = await reconcile.runOnce({ log: quiet });
  assert.deepEqual(found.map((r) => r.paymentId), [p.id]);
  const u = await User().findById(user._id).lean();
  assert.equal(Number(u.wallet || 0), 0);
});

test("credit mode credits each wallet once and leaves AI video, foreign and uncaptured payments alone", { skip }, async () => {
  process.env.PAYMENT_RECONCILE = "credit";
  paid(300, { userId: String(user._id), purpose: "whatsapp_wallet" });
  paid(900, { userId: String(user._id), studio: "x" });
  paid(700, {});
  paid(400, { userId: String(user._id) }, "authorized");
  const first = await reconcile.runOnce({ log: quiet });
  assert.equal(first.found.length, 2);
  assert.ok(first.found.every((r) => r.result === "credited"), JSON.stringify(first.found));
  let u = await User().findById(user._id).lean();
  assert.equal(Number(u.wallet), 500);
  assert.equal(Number(u.whatsappWallet), 300);

  const second = await reconcile.runOnce({ log: quiet });
  assert.equal(second.found.length, 0, "already credited payments are not found again");
  u = await User().findById(user._id).lean();
  assert.equal(Number(u.wallet), 500);
  assert.equal(Number(u.whatsappWallet), 300);
});

test("a payment the app already reported is never credited again", { skip }, async () => {
  process.env.PAYMENT_RECONCILE = "credit";
  const other = await fixtures.makeUser({ wallet: 0 });
  const p = paid(250, { userId: String(other._id) });
  const crypto = require("node:crypto");
  const signature = crypto.createHmac("sha256", "unit_test_secret").update(`${p.order_id}|${p.id}`).digest("hex");
  const viaApp = await h.call("POST", "/api/transactions", { token: fixtures.tokenFor(other), body: { type: "CREDIT", amount: 250, orderId: p.order_id, paymentId: p.id, signature } });
  assert.equal(viaApp.status, 200, viaApp.text);
  const run = await reconcile.runOnce({ log: quiet });
  assert.equal(run.found.length, 0);
  assert.equal(Number((await User().findById(other._id).lean()).wallet), 250);
});
