const Contract = require("../models/developerContractModel");
const Invoice = require("../models/developerInvoiceModel");
const User = require("../models/userModel");
const Account = require("../models/whatsappAccountModel");
const Subscription = require("../models/whatsappSubscriptionModel");
const Transaction = require("../models/whatsappTransactionModel");

async function workspaceUserIds() {
  const [accounts, subs, contracts, payments] = await Promise.all([
    Account.distinct("userId"),
    Subscription.distinct("userId"),
    Contract.distinct("userId"),
    Transaction.distinct("userId"),
  ]);
  return [...new Set([...accounts, ...subs, ...contracts, ...payments].map((id) => String(id)).filter(Boolean))];
}

async function summary() {
  const now = new Date();
  const week = new Date(+now + 7 * 86400000);
  const [ids, subs, billing, money] = await Promise.all([
    workspaceUserIds(),
    Subscription.find({ status: "ACTIVE", endDate: { $gt: now } }).select("endDate").lean(),
    Invoice.aggregate([{ $group: { _id: "$status", paise: { $sum: "$amountPaise" } } }]),
    Transaction.aggregate([{ $group: { _id: { type: "$type", mode: "$mode" }, amount: { $sum: "$amount" } } }]),
  ]);
  const users = await User.countDocuments({ _id: { $in: ids }, userType: "USER" });
  const amount = (status) => billing.find((row) => row._id === status)?.paise || 0;
  const sum = (type, mode) => money.filter((row) => row._id.type === type && (!mode || row._id.mode === mode)).reduce((total, row) => total + (row.amount || 0), 0);
  return {
    workspace: true,
    customers: users,
    active: subs.length,
    expiring: subs.filter((row) => row.endDate <= week).length,
    paidPaise: amount("paid"),
    openPaise: amount("open"),
    paidInRupees: sum("CREDIT", "RAZORPAY"),
    planSalesRupees: sum("DEBIT", "PLAN_PURCHASE"),
  };
}

async function customers(rawPage, rawSearch) {
  const page = Math.max(1, Math.min(100000, Number.parseInt(rawPage, 10) || 1));
  const search = String(rawSearch || "").trim().slice(0, 100);
  const ids = await workspaceUserIds();
  const filter = { _id: { $in: ids }, userType: "USER" };
  if (search) {
    const literal = [...search].map((char) => ("\\^$.*+?()[]{}|".includes(char) ? "\\" + char : char)).join("");
    const match = [{ name: { $regex: literal, $options: "i" } }, { email: { $regex: literal, $options: "i" } }];
    if (/^\d{10}$/.test(search)) match.push({ mobile: Number(search) });
    filter.$or = match;
  }
  const owners = await User.find(filter).select("name mobile email whatsappWallet").sort({ name: 1, _id: 1 }).lean();
  const slice = owners.slice((page - 1) * 20, page * 20 + 1);
  const pageIds = slice.slice(0, 20).map((user) => user._id);
  const now = new Date();
  const [accounts, subs, contracts] = await Promise.all([
    Account.find({ userId: { $in: pageIds } }).select("userId status").lean(),
    Subscription.find({ userId: { $in: pageIds }, status: "ACTIVE", endDate: { $gt: now } }).populate("planId", "title").sort({ endDate: -1 }).lean(),
    Contract.find({ userId: { $in: pageIds } }).lean(),
  ]);
  const accountOf = new Map(accounts.map((row) => [String(row.userId), row]));
  const planOf = new Map();
  subs.forEach((row) => { if (!planOf.has(String(row.userId))) planOf.set(String(row.userId), row); });
  const contractOf = new Map(contracts.map((row) => [String(row.userId), row]));
  const rows = slice.slice(0, 20).map((user) => {
    const id = String(user._id);
    const plan = planOf.get(id);
    const apiPackage = contractOf.get(id);
    return {
      userId: user._id,
      name: user.name || "",
      mobile: user.mobile || "",
      email: user.email || "",
      walletRupees: Number(user.whatsappWallet || 0),
      numberStatus: accountOf.get(id)?.status || "DISCONNECTED",
      planTitle: plan?.planId?.title || "",
      planStatus: plan?.status || "",
      planEnds: plan?.endDate || null,
      whatsapp: Boolean(apiPackage?.whatsapp),
      chatbot: Boolean(apiPackage?.chatbot),
      whatsappUsed: apiPackage?.whatsappUsed || 0,
      whatsappLimit: apiPackage?.whatsappLimit || 0,
      chatbotUsed: apiPackage?.chatbotUsed || 0,
      chatbotLimit: apiPackage?.chatbotLimit || 0,
      expiresAt: apiPackage?.expiresAt || null,
    };
  });
  return { source: "workspace", rows, hasNext: slice.length > 20 };
}

async function lookup(mobile) {
  if (!/^\d{10}$/.test(String(mobile || ""))) throw Object.assign(new Error("Enter the registered 10-digit mobile number"),{status:400});
  const row = await User.findOne({mobile:Number(mobile),userType:"USER",disable:{$ne:true}}).select("_id").lean();
  if (!row) throw Object.assign(new Error("Ask the customer to sign in with this number first"),{status:404});
  return {userId:row._id};
}
module.exports = {summary,customers,lookup};
