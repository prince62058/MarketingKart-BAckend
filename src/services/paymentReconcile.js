// Payments the app never reported.
//
// The main wallet, ad payments, the marketing plan and the WhatsApp wallet are credited only when the
// app calls back after Razorpay checkout. If the app is closed, loses network or the call fails, the
// money is captured but nothing is credited. This looks at Razorpay's captured payments every
// quarter hour and finds the ones no product has claimed (see helpers/paymentClaim).
//
// PAYMENT_RECONCILE decides what happens to them:
//   report (default) - log each one, credit nothing
//   credit           - credit it through the same handler the app would have called: the main
//                      wallet, or the WhatsApp wallet for orders made by WhatsApp add-money
//   off              - do nothing
// AI video orders are left alone (they have their own confirmation). Payments younger than 20
// minutes are left for the app.
const crypto = require("crypto");
const mongoose = require("mongoose");
const Razorpay = require("razorpay");

const SETTLE_DELAY_MS = 20 * 60 * 1000;
const PAGE = 100;
const MAX_PAGES = 20;

const mode = () => {
  const value = String(process.env.PAYMENT_RECONCILE || "report").trim().toLowerCase();
  return ["off", "report", "credit"].includes(value) ? value : "report";
};

function razorpayClient() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return null;
  const client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  if (process.env.RAZORPAY_API_BASE_URL && client.api?.rq?.defaults) client.api.rq.defaults.baseURL = process.env.RAZORPAY_API_BASE_URL;
  return client;
}

// True if any product already took this payment (or its order).
async function alreadyUsed(paymentId, orderId) {
  const { Claim } = require("../helpers/paymentClaim");
  const checks = [
    () => Claim.exists({ $or: [{ paymentId }, { orderId }] }),
    () => require("../models/transtionModel").exists({ $or: [{ transactionId: paymentId }, { razorpayOrderId: orderId }] }),
    () => require("../models/whatsappTransactionModel").exists({ transactionId: paymentId }),
    () => require("../models/subscriptionModel").exists({ $or: [{ "lastPayment.paymentId": paymentId }, { "lastPayment.orderId": orderId }] }),
    () => require("../modules/aiVideo/aiVideo.model").exists({ "orders.razorpayOrderId": orderId }),
  ];
  for (const check of checks) {
    if (await check()) return true;
  }
  return false;
}

function capture() {
  const out = { status: 200, body: null };
  const res = {
    status(code) { out.status = code; return res; },
    json(body) { out.body = body; return res; },
  };
  return { out, res };
}

async function credit({ user, order, paymentId, wallet, rupees }) {
  const signature = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${order.id}|${paymentId}`).digest("hex");
  const { out, res } = capture();
  const req = { user, authUser: user, headers: {}, query: {}, params: {} };
  if (wallet === "whatsapp") {
    req.body = { amount: rupees, orderId: order.id, paymentId, signature };
    await require("../controllers/whatsappWalletController").addMoney(req, res);
  } else {
    req.body = {
      type: "CREDIT",
      walletType: "MAIN",
      amount: rupees,
      orderId: order.id,
      paymentId,
      signature,
      description: `Wallet Recharge (${order.id}) - recovered after checkout`,
    };
    await require("../controllers/transtionController").createTransactions(req, res);
  }
  return out;
}

async function runOnce({ now = Date.now(), client = razorpayClient(), log = console } = {}) {
  const current = mode();
  if (current === "off" || !client) return { mode: current, found: [] };
  const hours = Math.min(Math.max(Number(process.env.PAYMENT_RECONCILE_HOURS) || 72, 1), 24 * 30);
  const from = Math.floor((now - hours * 3600 * 1000) / 1000);
  const to = Math.floor((now - SETTLE_DELAY_MS) / 1000);
  const found = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const batch = await client.payments.all({ from, to, count: PAGE, skip: page * PAGE });
    const items = Array.isArray(batch?.items) ? batch.items : [];
    for (const payment of items) {
      if (payment.status !== "captured" || !payment.order_id) continue;
      if (await alreadyUsed(payment.id, payment.order_id)) continue;
      const order = await client.orders.fetch(payment.order_id).catch(() => null);
      if (!order || order.status !== "paid" || !order.amount_paid || order.notes?.studio) continue;
      const userId = order.notes?.userId;
      if (!userId || !mongoose.isValidObjectId(userId)) continue;
      const wallet = order.notes?.purpose === "whatsapp_wallet" ? "whatsapp" : "main";
      const rupees = Number((order.amount_paid / 100).toFixed(2));
      const row = { paymentId: payment.id, orderId: order.id, userId: String(userId), wallet, rupees };
      found.push(row);
      if (current !== "credit") {
        log.warn(`[payment-reconcile] captured payment ${payment.id} (order ${order.id}, ₹${rupees}) for user ${userId} was never credited; set PAYMENT_RECONCILE=credit to add it to their ${wallet} wallet`);
        continue;
      }
      const user = await require("../models/userModel").findById(userId);
      if (!user) { row.result = "user not found"; continue; }
      const result = await credit({ user, order, paymentId: payment.id, wallet, rupees });
      row.result = result.status === 200 && result.body?.success !== false ? "credited" : result.body?.message || `HTTP ${result.status}`;
      log.warn(`[payment-reconcile] ${payment.id} (order ${order.id}, ₹${rupees}) for user ${userId}: ${row.result}`);
    }
    if (items.length < PAGE) break;
  }
  return { mode: current, found };
}

let timer = null;
let running = false;
function startPaymentReconcile({ everyMs = 15 * 60 * 1000, firstAfterMs = 2 * 60 * 1000 } = {}) {
  if (timer || mode() === "off") return;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runOnce();
    } catch (error) {
      console.error("[payment-reconcile] run failed:", error?.error?.description || error.message);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, firstAfterMs).unref?.();
  timer = setInterval(tick, everyMs);
  timer.unref?.();
}

module.exports = { runOnce, startPaymentReconcile, alreadyUsed };
