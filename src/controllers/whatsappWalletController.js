const mongoose = require("mongoose");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const User = require("../models/userModel");
const WhatsAppPlan = require("../models/whatsappPlanModel");
const WhatsAppTransaction = require("../models/whatsappTransactionModel");
const WhatsAppSubscription = require("../models/whatsappSubscriptionModel");
const { sendWalletNotification } = require("../helpers/walletNotificationHelper");
const { whatsappRechargeInvoice, whatsappPlanInvoice } = require("../services/serviceInvoiceService");
const planCatalog = require("../services/whatsappPlanCatalog");

const isAdminUser = (user) => user?.userType === "ADMIN" || user?.role === "ADMIN" || user?.userType === "STAFF";

const getRazorpayClient = () => {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new Error("Razorpay is not configured on the server");
  }

  const client = new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
  // Tests point this at a local stand-in for Razorpay; production leaves it unset.
  if (process.env.RAZORPAY_API_BASE_URL) client.api.rq.defaults.baseURL = process.env.RAZORPAY_API_BASE_URL;
  return client;
};

const verifyRazorpaySignature = ({ orderId, paymentId, signature }) => {
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) {
    throw new Error("Razorpay is not configured on the server");
  }

  const expectedSignature = crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  return (
    signature &&
    expectedSignature.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signature))
  );
};

// ─── Razorpay Order ────────────────────────────────────────────────────────
exports.createOrder = async (req, res) => {
  try {
    const { amount } = req.body;
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid amount" });
    }
    const order = await getRazorpayClient().orders.create({
      amount: Math.round(amount * 100),
      currency: "INR",
      receipt: `wa_${Date.now()}`,
      // Ties the order to the buyer and to the WhatsApp wallet, so nobody can spend it elsewhere.
      notes: { userId: String(req.user._id), purpose: "whatsapp_wallet" },
    });
    // The key id is public. Sending it with the order means the panel always opens checkout
    // with the same Razorpay account that created the order (live or test, as the server is set).
    return res.status(201).json({ success: true, order, key: process.env.RAZORPAY_KEY_ID });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Add Money to WhatsApp Wallet ──────────────────────────────────────────
exports.addMoney = async (req, res) => {
  // The payment-claim collection must exist before the transaction starts (see paymentClaim).
  const { ensureCollection, assertOrderOwner, claimPayment } = require("../helpers/paymentClaim");
  await ensureCollection().catch(() => {});
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    const { amount, transactionId, userId, orderId, paymentId, signature } = req.body;
    const isAdminCredit = Boolean(userId);

    if (isAdminCredit && !isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can credit another user's wallet" });
    }

    let roundedAmount;

    if (isAdminCredit) {
      roundedAmount = parseFloat(parseFloat(amount).toFixed(2));
      if (isNaN(roundedAmount) || roundedAmount <= 0) throw new Error("Invalid amount");
    } else {
      if (!orderId || !paymentId || !signature) {
        throw new Error("Missing Razorpay payment verification details");
      }

      if (!verifyRazorpaySignature({ orderId, paymentId, signature })) {
        throw new Error("Payment verification failed");
      }

      const existingPayment = await WhatsAppTransaction.findOne({
        transactionId: paymentId,
        mode: "RAZORPAY",
      }).session(session);

      if (existingPayment) {
        throw new Error("This Razorpay payment has already been processed");
      }
      // A payment already credited to the main wallet (before payment claims existed) is spent.
      const mainWallet = await require("../models/transtionModel").findOne({
        $or: [{ transactionId: paymentId }, { razorpayOrderId: orderId }],
      }).select("_id").session(session).lean();
      if (mainWallet) {
        throw new Error("This Razorpay payment has already been processed");
      }

      // Never trust the client-supplied amount — re-derive the credited amount
      // from Razorpay's own order record so a client can't request a bigger
      // credit than what was actually paid for this orderId/paymentId.
      const verifiedOrder = await getRazorpayClient().orders.fetch(orderId);
      if (verifiedOrder.status !== "paid" || !verifiedOrder.amount_paid) {
        throw new Error("Payment not confirmed by Razorpay");
      }
      // An AI video order is paid for credits there, never for this wallet.
      if (verifiedOrder.notes?.studio) throw new Error("This payment was for something else");
      assertOrderOwner(verifiedOrder, req.user._id);
      // One payment pays for one thing, across every product (main wallet, plans, AI video).
      await claimPayment({ paymentId, orderId, userId: req.user._id, purpose: "whatsapp_wallet" }, session);
      roundedAmount = parseFloat((verifiedOrder.amount_paid / 100).toFixed(2));
    }

    let targetId = userId || req.user._id;
    let user;

    // Clean mobile if formatted (e.g. "+91 6205872519" or "6205872519")
    const cleanMobile = typeof targetId === 'string'
      ? targetId.replace(/^\+91/, '').replace(/\D/g, '')
      : (typeof targetId === 'number' ? String(targetId) : '');

    if (cleanMobile && cleanMobile.length === 10) {
      user = await User.findOne({ mobile: parseInt(cleanMobile) }).session(session);
    } else if (mongoose.Types.ObjectId.isValid(targetId)) {
      user = await User.findById(targetId).session(session);
    } else if (typeof targetId === 'string') {
      user = await User.findOne({
        $or: [
          { email: targetId.trim().toLowerCase() },
          { name: { $regex: new RegExp(`^${require("../helpers/escapeRegex")(targetId.trim())}$`, "i") } }
        ]
      }).session(session);
    }

    if (!user) throw new Error(`User not found with mobile or ID "${targetId}". Please verify the mobile number.`);
    const targetUserId = user._id;

    const prevBal = parseFloat(user.whatsappWallet || 0);
    const newBal = parseFloat((prevBal + roundedAmount).toFixed(2));

    const [txn] = await WhatsAppTransaction.create(
      [{
        type: "CREDIT",
        amount: roundedAmount,
        userId: targetUserId,
        transactionId: isAdminCredit
          ? (transactionId || `wa_txn_${Date.now()}${Math.floor(Math.random() * 1000)}`)
          : paymentId,
        mode: isAdminCredit ? "ADMIN" : "RAZORPAY",
        description: isAdminCredit ? "Admin wallet credit" : `Razorpay wallet recharge (${orderId})`,
        previousBalance: prevBal,
        newBalance: newBal,
      }],
      { session }
    );

    user.whatsappWallet = newBal;
    await user.save({ session });
    await session.commitTransaction();

    // The customer's invoice for this recharge (an admin credit is not a sale). It never holds up the credit.
    if (!isAdminCredit) {
      whatsappRechargeInvoice({
        userId: targetUserId,
        amount: roundedAmount,
        paymentId,
        orderId,
        previousBalance: prevBal,
        newBalance: newBal,
      }).catch((invoiceErr) => console.error("WhatsApp recharge invoice failed:", invoiceErr.message));
    }

    // Send in-app and push notifications
    sendWalletNotification({
      user,
      type: "CREDIT",
      walletType: "WHATSAPP",
      amount: roundedAmount,
      newBalance: newBal,
      description: isAdminCredit ? "Admin WhatsApp wallet credit" : `Razorpay wallet recharge (${orderId})`,
    }).catch((notifErr) => console.error("WhatsApp wallet notification dispatch error:", notifErr.message));

    return res.status(200).json({
      success: true,
      message: "Wallet credited successfully",
      data: { walletBalance: newBal, transaction: txn },
    });
  } catch (error) {
    await session.abortTransaction();
    return res.status(400).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

// ─── Get Wallet Balance ────────────────────────────────────────────────────
exports.getWalletBalance = async (req, res) => {
  try {
    const { userId } = req.query;
    let targetId = req.user._id;

    if (userId) {
      if (!isAdminUser(req.user)) {
        return res.status(403).json({ success: false, message: "Not authorized to view another user's wallet" });
      }
      if (!mongoose.Types.ObjectId.isValid(userId)) {
        return res.status(400).json({ success: false, message: "Invalid userId format" });
      }
      targetId = userId;
    }

    const user = await User.findById(targetId).select("whatsappWallet name email");
    if (!user) return res.status(404).json({ success: false, message: "User not found" });
    return res.status(200).json({
      success: true,
      data: { balance: user.whatsappWallet || 0, name: user.name, email: user.email },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── List Transactions ─────────────────────────────────────────────────────
exports.getTransactions = async (req, res) => {
  try {
    const { page = 1, userId, type, mode, search } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 500);
    const query = {};

    if (userId) {
      if (!isAdminUser(req.user)) {
        return res.status(403).json({ success: false, message: "Not authorized to view another user's transactions" });
      }
      if (!mongoose.Types.ObjectId.isValid(userId)) return res.status(400).json({ success: false, message: "Invalid userId" });
      query.userId = userId;
    } else {
      query.userId = req.user._id;
    }
    if (type) query.type = type;
    if (mode) query.mode = mode;
    if (search) query.transactionId = { $regex: require("../helpers/escapeRegex")(search), $options: "i" };

    const skip = (parseInt(page) - 1) * limit;
    // Lifetime totals for the wallet cards, whatever page is shown.
    const owner = new mongoose.Types.ObjectId(String(query.userId));
    const [data, total, sums] = await Promise.all([
      WhatsAppTransaction.find(query)
        .populate("userId", "name email mobile")
        .populate("planId", "title price")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      WhatsAppTransaction.countDocuments(query),
      WhatsAppTransaction.aggregate([{ $match: { userId: owner } }, { $group: { _id: "$type", amount: { $sum: "$amount" } } }]),
    ]);
    const summary = { credited: 0, debited: 0 };
    for (const s of sums) summary[s._id === "DEBIT" ? "debited" : "credited"] += Number(s.amount) || 0;

    return res.status(200).json({
      success: true,
      data,
      total,
      summary,
      totalPages: Math.ceil(total / limit) || 1,
      currentPage: parseInt(page),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Admin: List All Transactions (no userId filter required) ──────────────
exports.getAllTransactions = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can view all transactions" });
    }

    const { page = 1, type, mode, search, userId } = req.query;
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const query = {};

    if (userId) {
      if (!/^[a-f0-9]{24}$/i.test(String(userId))) return res.status(400).json({ success: false, message: "userId is not valid" });
      query.userId = userId;
    }
    if (type && type !== "ALL") query.type = type;
    if (mode && mode !== "ALL") query.mode = mode;

    if (search && search.trim()) {
      const s = search.trim();
      // Search matching users by mobile or name
      const isNum = /^[0-9]+$/.test(s);
      const matchingUsers = await User.find({
        $or: [
          { name: { $regex: require("../helpers/escapeRegex")(s), $options: "i" } },
          ...(isNum ? [{ mobile: parseInt(s) }] : []),
        ],
      }).select("_id");
      const userIds = matchingUsers.map((u) => u._id);

      query.$or = [
        { transactionId: { $regex: require("../helpers/escapeRegex")(s), $options: "i" } },
        { description: { $regex: require("../helpers/escapeRegex")(s), $options: "i" } },
        ...(userIds.length > 0 ? [{ userId: { $in: userIds } }] : []),
      ];
    }

    const skip = (Math.max(1, parseInt(page, 10) || 1) - 1) * limit;
    const [data, total] = await Promise.all([
      WhatsAppTransaction.find(query)
        .populate("userId", "name email mobile whatsappWallet")
        .populate("planId", "title price")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      WhatsAppTransaction.countDocuments(query),
    ]);

    return res.status(200).json({
      success: true,
      data,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      currentPage: parseInt(page),
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Plans CRUD ────────────────────────────────────────────────────────────
exports.createPlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can create plans" });
    }
    planCatalog.assertPlanEarns(req.body || {});
    const plan = await WhatsAppPlan.create(req.body);
    return res.status(201).json({ success: true, data: plan });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getPlans = async (req, res) => {
  try {
    const filter = req.query.all === 'true'
      ? {}
      : { disable: false, price: { $gt: 0 } };
    const plans = await WhatsAppPlan.find(filter).sort({ sortOrder: 1, price: 1 });
    return res.status(200).json({ success: true, data: plans });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.updatePlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can update plans" });
    }
    const current = await WhatsAppPlan.findById(req.params.planId);
    if (!current) return res.status(404).json({ success: false, message: "Plan not found" });
    planCatalog.assertPlanEarns({ ...current.toObject(), ...req.body });
    const plan = await WhatsAppPlan.findByIdAndUpdate(req.params.planId, req.body, { new: true });
    if (!plan) return res.status(404).json({ success: false, message: "Plan not found" });
    return res.status(200).json({ success: true, data: plan });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.togglePlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can toggle plans" });
    }
    const plan = await WhatsAppPlan.findById(req.params.planId);
    if (!plan) return res.status(404).json({ success: false, message: "Plan not found" });
    plan.disable = !plan.disable;
    await plan.save();
    return res.status(200).json({ success: true, data: plan });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ─── Purchase Plan (Debit from WhatsApp Wallet) ───────────────────────────
exports.purchasePlan = async (req, res) => {
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    const { planId } = req.body;
    const userId = req.user._id;

    // An old app build can send a made-up id such as "plan_starter"; answer that plainly.
    const plan = mongoose.isValidObjectId(planId) ? await WhatsAppPlan.findById(planId) : null;
    if (!plan || plan.disable) throw new Error("Plan not found or disabled");
    if (!(plan.price > 0)) throw new Error("Free plans are not available");
    const quote = planCatalog.cycleQuote(plan, req.body.cycle);

    const user = await User.findById(userId).session(session);
    if (!user) throw new Error("User not found");

    const prevBal = parseFloat(user.whatsappWallet || 0);
    if (prevBal < quote.total) throw new Error("Insufficient wallet balance");

    const newBal = parseFloat((prevBal - quote.total).toFixed(2));

    // Create debit transaction
    const [txn] = await WhatsAppTransaction.create(
      [{
        type: "DEBIT",
        amount: quote.total,
        userId,
        transactionId: `wa_plan_${Date.now()}`,
        mode: "PLAN_PURCHASE",
        description: `Plan purchased: ${plan.title} (${quote.cycle.toLowerCase()})`,
        planId: plan._id,
        previousBalance: prevBal,
        newBalance: newBal,
      }],
      { session }
    );

    // Create/update subscription
    const endDate = new Date();
    endDate.setDate(endDate.getDate() + quote.days);

    // Expire any existing active subscription
    await WhatsAppSubscription.updateMany(
      { userId, status: "ACTIVE" },
      { status: "EXPIRED" },
      { session }
    );

    await WhatsAppSubscription.create(
      [{
        userId,
        planId: plan._id,
        status: "ACTIVE",
        startDate: new Date(),
        endDate,
        transactionId: txn._id,
        cycle: quote.cycle,
        marketingCredits: quote.credits.marketingCredits,
        utilityCredits: quote.credits.utilityCredits,
        authenticationCredits: quote.credits.authenticationCredits,
        serviceCredits: quote.credits.serviceCredits,
      }],
      { session }
    );

    user.whatsappWallet = newBal;
    await user.save({ session });
    await session.commitTransaction();

    // The bill matches the wallet debit. A failed invoice does not undo the plan.
    whatsappPlanInvoice({
      userId,
      planTitle: plan.title,
      amount: quote.total,
      days: quote.days,
      transactionId: txn._id,
      planId: plan._id,
    }).catch((invoiceErr) => console.error("WhatsApp plan invoice failed:", invoiceErr.message));

    return res.status(200).json({
      success: true,
      message: `${plan.title} plan activated!`,
      data: {
        walletBalance: newBal,
        plan: plan.title,
        expiresAt: endDate,
        amount: quote.total,
        cycle: quote.cycle,
        credits: quote.credits,
      },
    });
  } catch (error) {
    await session.abortTransaction();
    return res.status(400).json({ success: false, message: error.message });
  } finally {
    session.endSession();
  }
};

// ─── Get Active Subscription ───────────────────────────────────────────────
exports.getSubscription = async (req, res) => {
  try {
    const requestedUserId = req.query.userId;
    if (requestedUserId && !isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Not authorized to view another user's subscription" });
    }

    const userId = requestedUserId || req.user._id;
    const sub = await WhatsAppSubscription.findOne({ userId, status: "ACTIVE" })
      .populate("planId")
      .sort({ createdAt: -1 });
    return res.status(200).json({ success: true, data: sub });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getPricing = async (req, res) => {
  try {
    const billing = require("../services/whatsappBillingService");
    const rates = await billing.ensureRates();
    return res.status(200).json({ success: true, data: rates });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.updatePricing = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can change WhatsApp pricing" });
    }
    const billing = require("../services/whatsappBillingService");
    await billing.ensureRates();
    const Rate = require("../models/whatsappRateModel");
    const category = String(req.params.category || "").toUpperCase();
    const sellPaise = Math.round(Number(req.body.sellPaise));
    const metaPaise = Math.round(Number(req.body.metaPaise));
    if (!Number.isInteger(sellPaise) || sellPaise < 1 || !Number.isInteger(metaPaise) || metaPaise < 0) {
      return res.status(400).json({ success: false, message: "Prices must be whole paise." });
    }
    const rate = await Rate.findOneAndUpdate(
      { category },
      { $set: { sellPaise, metaPaise, country: "IN" } },
      { new: true }
    );
    if (!rate) return res.status(404).json({ success: false, message: "Unknown category" });
    return res.status(200).json({ success: true, data: rate });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
