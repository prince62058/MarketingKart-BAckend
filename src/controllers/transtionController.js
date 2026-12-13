	  const Transaction = require("../models/transtionModel");
  const mongoose = require("mongoose");
  const User = require("../models/userModel");
  const { sendWalletNotification } = require("../helpers/walletNotificationHelper");
  const Razorpay = require('razorpay');
  const crypto = require('crypto');

  // Built when needed, from the current environment (the isolated tests point it at a local stand-in).
  const getRazorpayClient = () => {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      throw new Error("Razorpay is not configured on the server");
    }
    const client = new Razorpay({ key_id: keyId, key_secret: keySecret });
    if (process.env.RAZORPAY_API_BASE_URL) client.api.rq.defaults.baseURL = process.env.RAZORPAY_API_BASE_URL;
    return client;
  };

  const verifyRazorpaySignature = ({ orderId, paymentId, signature }) => {
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keySecret) return false;
    const expectedSignature = crypto
      .createHmac("sha256", keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");
    return (
      !!signature &&
      expectedSignature.length === signature.length &&
      crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signature))
    );
  };

  // Create Razorpay order
  const createOrder = async (req, res) => {
    try {
      const { amount } = req.body;
      
      if (!amount || amount <= 0) {
        return res.status(400).json({ success: false, message: "Invalid amount" });
      }

      const value = Number(amount);
      if (!Number.isFinite(value) || value > 1000000) {
        return res.status(400).json({ success: false, message: "Invalid amount" });
      }
      const order = await getRazorpayClient().orders.create({
        amount: Math.round(value * 100),
        currency: "INR",
        receipt: `receipt_${Date.now()}`,
        // Ties the order to the buyer so nobody else can spend this payment.
        notes: { userId: String(req.user._id) },
      });

      // Payment opened: if it is not finished, the company number reminds them later.
      const nudges = require("../services/whatsappNudgeService");
      const product = require("../services/whatsappWelcomeService").productFrom(req.body.product || req.body.purpose, "meta_ads");
      nudges.later(nudges.checkoutStarted)(req.user, product, { orderId: order.id });

      // The app opens checkout with this key, so it always matches the account that made the order.
      res.status(201).json({ 
        success: true, 
        order,
        key: process.env.RAZORPAY_KEY_ID,
      });
    } catch (error) {
      res.status(500).json({ 
        success: false, 
        message: error.message 
      });
    }
  };



const createTransactions = async (req, res) => {
  // The payment-claim collection must exist before the transaction that writes to it starts.
  await require("../helpers/paymentClaim").ensureCollection();
  const session = await mongoose.startSession();
  
  try {
    session.startTransaction();

    const {
      paymentId,
      orderId,
      signature,
      type = "CREDIT", // CREDIT or DEBIT
      walletType = "MAIN", // MAIN or WHATSAPP
      amount,
      businessId,
      adsId,
      transactionId,
      serviceAmount,
      description
    } = req.body;

    // Convert amount to number and validate
    const transactionAmount = parseFloat(amount);
    if (isNaN(transactionAmount) || transactionAmount <= 0) {
      throw new Error("Amount must be a valid positive number");
    }

    // Round to 2 decimal places for currency
    let roundedAmount = parseFloat(transactionAmount.toFixed(2));

    if (!["CREDIT", "DEBIT"].includes(type)) {
      throw new Error("Invalid transaction type (must be CREDIT or DEBIT)");
    }

    const resolvedWalletType = walletType?.toUpperCase() === "WHATSAPP" ? "WHATSAPP" : "MAIN";

    // Check if caller is admin
    const caller = req.authUser || req.user;
    const isAdmin = caller?.userType === "ADMIN";
    const isAdminAction = Boolean(req.body.userId) && isAdmin;
    if (isAdminAction) {
      // Moving money for someone else needs the TRANSACTION permission (super admins have every one).
      const staff = await require("../models/staffModel").findOne({ userId: caller._id }).select("permissions isActive").lean();
      const perms = (staff?.permissions || []).map((p) => String(p).toUpperCase());
      if (staff && (staff.isActive === false || !(perms.includes("ALL") || perms.includes("*") || perms.includes("TRANSACTION")))) {
        throw Object.assign(new Error("You do not have permission to change wallets"), { status: 403 });
      }
    }
    const targetUserId = isAdminAction ? req.body.userId : req.user._id;

    let verifiedOrderId = null;
    if (type === "CREDIT" && !isAdminAction) {
      // A self-service credit must be a real, verified Razorpay payment.
      if (!orderId || !paymentId || !signature) {
        throw new Error("Missing Razorpay payment verification details");
      }
      if (!verifyRazorpaySignature({ orderId, paymentId, signature })) {
        throw new Error("Payment verification failed");
      }
      const existingPayment = await Transaction.findOne({
        $or: [{ transactionId: paymentId }, { razorpayOrderId: orderId }],
      }).session(session);
      if (existingPayment) {
        throw new Error("This Razorpay payment has already been processed");
      }

      // Never trust the client-supplied amount: the signature only proves that this order/payment
      // pair is real, not how much it was for. Credit what Razorpay says was paid.
      const verifiedOrder = await getRazorpayClient().orders.fetch(orderId);
      if (verifiedOrder.status !== "paid" || !verifiedOrder.amount_paid) {
        throw new Error("Payment not confirmed by Razorpay");
      }
      const { assertOrderOwner, claimPayment } = require("../helpers/paymentClaim");
      // An AI video order is paid for credits there, never for a wallet.
      if (verifiedOrder.notes?.studio) throw new Error("This payment was for something else");
      // A payment already credited to the WhatsApp wallet (before payment claims existed) is spent.
      if (await require("../models/whatsappTransactionModel").exists({ transactionId: paymentId, mode: "RAZORPAY" })) {
        throw new Error("This Razorpay payment has already been processed");
      }
      assertOrderOwner(verifiedOrder, req.user._id);
      await claimPayment({ paymentId, orderId, userId: req.user._id, purpose: "wallet" }, session);
      roundedAmount = parseFloat((verifiedOrder.amount_paid / 100).toFixed(2));
      verifiedOrderId = orderId;
    }

    // Fetch target user with session (supports ObjectId or 10-digit mobile)
    let user;
    if (typeof targetUserId === "string" && /^[0-9]{10}$/.test(targetUserId)) {
      user = await User.findOne({ mobile: parseInt(targetUserId) }).session(session);
    } else if (mongoose.Types.ObjectId.isValid(targetUserId)) {
      user = await User.findById(targetUserId).session(session);
    }

    if (!user) {
      throw new Error("User not found");
    }

    // Get current balance based on selected wallet
    const currentBalance = resolvedWalletType === "WHATSAPP"
      ? parseFloat(user.whatsappWallet || 0)
      : parseFloat(user.wallet || 0);

    // Handle transaction balance calculation
    let newBalance;
    if (type === "DEBIT") {
      if (currentBalance < roundedAmount) {
        throw new Error(`Insufficient wallet balance (Current: ₹${currentBalance}, Requested: ₹${roundedAmount})`);
      }
      newBalance = parseFloat((currentBalance - roundedAmount).toFixed(2));
    } else {
      newBalance = parseFloat((currentBalance + roundedAmount).toFixed(2));
    }

    // Determine description
    const finalDescription = description || (
      isAdminAction
        ? `${resolvedWalletType === "WHATSAPP" ? "WhatsApp" : "Main"} Wallet ${type === "CREDIT" ? "Credit (Admin)" : "Debit (Admin)"}`
        : (paymentId ? `Wallet Recharge (${orderId || paymentId})` : "Wallet Transaction")
    );

    // Create transaction record
    const transactionData = {
      type,
      walletType: resolvedWalletType,
      amount: roundedAmount,
      businessId,
      adsId,
      userId: user._id,
      razorpayOrderId: verifiedOrderId || undefined,
      // The id of a verified payment is its Razorpay payment id (the ad flow looks it up by that). Nobody
      // but an admin can pick one: ids are unique, so a chosen one could be used to block a real payment.
      transactionId: (verifiedOrderId ? paymentId : isAdmin ? paymentId || transactionId : undefined) || generateTransactionId(),
      serviceAmount: serviceAmount ? parseFloat(serviceAmount).toFixed(2) : null,
      description: finalDescription,
      previousBalance: currentBalance,
      newBalance
    };

    const [transaction] = await Transaction.create([transactionData], { session });

    // Update the corresponding wallet on the user model
    if (resolvedWalletType === "WHATSAPP") {
      user.whatsappWallet = newBalance;
    } else {
      user.wallet = newBalance;
    }
    await user.save({ session });

    await session.commitTransaction();

    // Send in-app and push notifications
    sendWalletNotification({
      user,
      type,
      walletType: resolvedWalletType,
      amount: roundedAmount,
      newBalance,
      description: finalDescription,
    }).catch((notifErr) => console.error("Wallet notification dispatch error:", notifErr.message));

    return res.status(200).json({
      success: true,
      data: {
        walletBalance: user.wallet || 0,
        whatsappWalletBalance: user.whatsappWallet || 0,
        updatedWallet: resolvedWalletType,
        newBalance,
        transaction,
      },
      message: getTransactionMessage(type, paymentId, isAdminAction, resolvedWalletType)
    });

  } catch (error) {
    await session.abortTransaction();
    console.error("Transaction error:", error);

    // Two requests for the same payment at once: the unique index lets only one of them in.
    const alreadyProcessed = error?.code === 11000;
    
    return res.status(400).json({
      success: false,
      message: alreadyProcessed ? "This Razorpay payment has already been processed" : (error.message || "Transaction failed"),
      error: process.env.NODE_ENV === "development" ? error.stack : undefined
    });
  } finally {
    session.endSession();
  }
};

// Helper function to generate transaction ID if not provided
function generateTransactionId() {
  return 'txn_' + Date.now() + Math.floor(Math.random() * 1000);
}

function getTransactionMessage(type, paymentId, isAdminAction, walletType) {
  if (isAdminAction) {
    return `${walletType === "WHATSAPP" ? "WhatsApp" : "Main"} wallet ${type === "CREDIT" ? "credited" : "debited"} successfully by admin`;
  }
  return type === "DEBIT" 
    ? "Amount debited successfully" 
    : paymentId 
      ? "Payment verified and wallet credited" 
      : "Manual credit transaction successful";
}

// // Create Transaction Controller
// const createTransactions = async (req, res) => {
//   const session = await mongoose.startSession();
//   try {
//     session.startTransaction();

  //     const {
  //       type = "CREDIT",
  //       amount,
  //       businessId,
  //       adsId,
  //       userId,
  //       serviceAmount,
  //       transactionId,
  //     } = req.body;

  //     if (!type || !amount) {
  //       throw new Error("Type and amount are required");
  //     }



  //     const newTransaction = new Transaction({
  //       type,
  //       amount: amount,
  //       buinessId: businessId,
  //       adsId,
  //       userId,
  //       transactionId
  //     });

  //     await user.findByIdAndUpdate(
  //       userId,
  //       { $inc: { wallet: amount } },
  //       { session }
  //     );
  //     // Save with session
  //     const savedTransaction = await newTransaction.save({ session });

  //     await session.commitTransaction();

  //     res.status(201).json({
  //       success: true,
  //       data: savedTransaction,
  //       message: "Transaction created successfully",
  //     });
  //   } catch (error) {
  //     await session.abortTransaction();
  //     res.status(500).json({
  //       success: false,
  //       message: error.message,
  //     });
  //   } finally {
  //     session.endSession();
  //   }
  // };
  // List Transactions Controller with Pagination
  const listTransactions = async (req, res) => {
    try {
      // Extract query parameters with defaults
      let { page = 1, limit = 20, userId, businessId, type, startDate, endDate, search, sortBy, sortOrder, mode } = req.query;

      // Validate and sanitize inputs
      page = Math.max(1, parseInt(page)) || 1;
      limit = Math.min(100, Math.max(1, parseInt(limit) || 50)); // Allow up to 100 per page, default 50

      // Build filter object
      const filter = {};
      // Non-admins can only ever see their own transactions — a client-supplied
      // userId is only honored for admins (e.g. the admin panel's transaction list).
      if (req.user?.userType === "ADMIN") {
        if (userId) filter.userId = userId;
      } else {
        filter.userId = req.user._id;
      }
      if (businessId) filter.businessId = businessId;
      if (type) filter.type = type;

      // Mode filter (RAZORPAY vs WALLET)
      if (mode === 'RAZORPAY') {
        filter.transactionId = { $regex: /^pay_/i };
      } else if (mode === 'WALLET') {
        filter.transactionId = { $regex: /^(?!pay_)/i }; // Not starting with pay_
      }

      // Date range filter
      if (startDate || endDate) {
        filter.createdAt = {};
        if (startDate) filter.createdAt.$gte = new Date(startDate);
        if (endDate) {
          const end = new Date(endDate);
          end.setHours(23, 59, 59, 999);
          filter.createdAt.$lte = end;
        }
      }

      // Search filter (User ID, Email, or Transaction ID)
      if (search) {
        const users = await User.find({
          $or: [
            { name: { $regex: require("../helpers/escapeRegex")(search), $options: 'i' } },
            { email: { $regex: require("../helpers/escapeRegex")(search), $options: 'i' } }
          ]
        }).select('_id');
        const userIds = users.map(u => u._id);
        
        filter.$or = [
          { userId: { $in: userIds } },
          { transactionId: { $regex: require("../helpers/escapeRegex")(search), $options: 'i' } }
        ];
      }

      // Configure sorting
      const sort = {};
      if (sortBy) {
        sort[sortBy] = sortOrder === 'asc' ? 1 : -1;
      } else {
        sort.createdAt = -1;
      }

      // Configure pagination options
      const options = {
        page,
        limit,
        sort,
        populate: [
          { path: "userId", select: "name email mobile wallet whatsappWallet" },
          { path: "businessId", select: "businessName" }, // Fixed typo here too
          { path: "adsId", select: "title" },
          { path: "addTypeId", select: "title" },
        ],
      };

      const transactions = await Transaction.paginate(filter, options);

      // Format response
      res.status(200).json({
        success: true,
        message: "Transactions retrieved successfully",
        data: transactions.docs,
          page: transactions.totalPages,

      });
    } catch (error) {
      console.error("Transaction list error:", error);
      res.status(500).json({
        success: false,
        message: "Failed to retrieve transactions",
        error: process.env.NODE_ENV === "development" ? error.message : undefined,
      });
    }
  };

  // Get Transaction by ID Controller
  const getTransactionById = async (req, res) => {
    try {
      const { transactionId } = req.query;

      // Validate ID format
      if (!mongoose.Types.ObjectId.isValid(transactionId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid transaction ID format",
        });
      }

      const transaction = await Transaction.findById(transactionId)
        .populate("userId", "name email")
        .populate("buinessId", "businessName")
        .populate("addTypeId", "advertisementType");

      const viewer = req.authUser || req.user;
      const ownerId = transaction?.userId?._id || transaction?.userId;
      if (!transaction || (viewer?.userType !== "ADMIN" && String(ownerId) !== String(viewer?._id))) {
        return res.status(404).json({
          success: false,
          message: "Transaction not found",
        });
      }

      res.status(200).json({
        success: true,
        message: "Transaction retrieved successfully",
        data: transaction,
      
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  };

  async function createTransaction(transactionData, session = null) {
    try {
      const transaction = await Transaction.create(
        [
          {
            type: transactionData.type,
            amount: transactionData.amount,
            businessId: transactionData.businessId,
            adsId: transactionData.adsId,
            userId: transactionData.userId,
            gstAmount: transactionData.gstAmount || 0,
            serviceAmount: transactionData.serviceAmount || 0,
            paymentGatewayAmount: transactionData.paymentGatewayAmount || 0,
            createdAt: new Date(),
            addTypeId: transactionData?.addTypeId,
			adsType:transactionData.adsType,
          },
        ],
        session ? { session } : {} // Use session if provided
      );
      return transaction[0]._id;
    } catch (error) {
      console.error("Error creating transaction:", error.message);
      throw error;
    }
  }

  module.exports = {
    createTransaction,
    createTransactions,
    getTransactionById,
    listTransactions,
    createOrder
  };
