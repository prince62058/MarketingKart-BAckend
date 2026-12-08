// Marketing plan checkout. The app prices LinkedIn / Google My Business for Starter whether they were
// picked as a platform or as an add-on, and charges that on Razorpay. The server must accept that
// payment instead of refusing it after the money was taken. Razorpay is a local stand-in.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { hasMongod, bootSecurityHarness, fake } = require("./helpers/securityHarness");
const fixtures = require("./helpers/securityFixtures");

const skip = !hasMongod;
const SECRET = "unit_test_secret";
const orders = new Map();
let seq = 0;
class FakeRazorpay {
  constructor() {
    this.orders = { fetch: async (id) => orders.get(id) };
  }
}
const sign = (orderId, paymentId) => crypto.createHmac("sha256", SECRET).update(`${orderId}|${paymentId}`).digest("hex");
function paidOrder(rupees, userId) {
  const id = `order_sub_${++seq}`;
  orders.set(id, { id, amount: rupees * 100, amount_paid: rupees * 100, status: "paid", notes: { userId: String(userId) } });
  const paymentId = `pay_sub_${seq}`;
  return { orderId: id, paymentId, signature: sign(id, paymentId) };
}

let h;
let user;
let token;

before(async () => {
  if (skip) return;
  fake("razorpay", FakeRazorpay);
  h = await bootSecurityHarness({ replSet: true, env: { RAZORPAY_KEY_ID: "rzp_test_unit", RAZORPAY_KEY_SECRET: SECRET } });
  user = await fixtures.makeUser();
  token = fixtures.tokenFor(user);
});
after(async () => { if (h) await h.close(); });

test("Starter with LinkedIn and GMB picked as platforms is charged and accepted at the app's price", { skip }, async () => {
  const pay = paidOrder(15999 + 1999 + 3999, user._id);
  const r = await h.call("POST", "/api/subscriptions", {
    token,
    body: { tier: "starter", platforms: ["facebook", "linkedin", "gmb"], goals: [], addons: [], paymentMethod: "razorpay", ...pay },
  });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.data?.monthlyAmount ?? r.body.subscription?.monthlyAmount ?? r.body.monthlyAmount, 21997);
});

test("an add-on picked both ways is charged once, and an underpayment is still refused", { skip }, async () => {
  const other = await fixtures.makeUser();
  const otherToken = fixtures.tokenFor(other);
  const short = paidOrder(15999, other._id);
  const refused = await h.call("POST", "/api/subscriptions", {
    token: otherToken,
    body: { tier: "starter", platforms: ["linkedin"], addons: ["linkedin"], paymentMethod: "razorpay", ...short },
  });
  assert.equal(refused.status, 400);

  const right = paidOrder(15999 + 1999, other._id);
  const ok = await h.call("POST", "/api/subscriptions", {
    token: otherToken,
    body: { tier: "starter", platforms: ["linkedin"], addons: ["linkedin"], paymentMethod: "razorpay", ...right },
  });
  assert.equal(ok.status, 201, ok.text);
});
