// Teammate access to an owner's WhatsApp inbox.
//
// A teammate signs in with their own OTP, then the panel sends `x-mk-account: <ownerId>` to work
// in the account of an owner who gave them a seat (models/whatsappAgentModel.js). authUser hands
// such requests here. A seat reaches only the routes listed in ROUTES; everything else (billing,
// wallet, plans, settings, API keys, number connection, contacts export, admin) is refused, so a
// new route is closed to teammates until it is added here on purpose.
//
// On success the request runs as the owner (req.user), with the teammate kept in req.authUser and
// the seat in req.agent, so controllers scoped by req.user._id serve the owner's data unchanged.
const mongoose = require("mongoose");
const userModel = require("../models/userModel");
const Agent = require("../models/whatsappAgentModel");
const Conversation = require("../models/whatsappConversationModel");
const Message = require("../models/whatsappMessageModel");
const businessModel = require("../models/businessModel");

const HEADER = "x-mk-account";
const ID = "([0-9a-fA-F]{24})";
const CHAT = "/api/whatsapp/chat";

const fromPath = (i) => (m) => m[i];
// Each entry: method, exact path, and where the chat id is (checked against the seat).
const ROUTES = [
  { method: "GET", path: new RegExp(`^${CHAT}/conversations$`) },
  { method: "GET", path: new RegExp(`^${CHAT}/conversations/${ID}$`), conversation: fromPath(1) },
  { method: "POST", path: new RegExp(`^${CHAT}/conversations/${ID}/send$`), conversation: fromPath(1) },
  { method: "PUT", path: new RegExp(`^${CHAT}/conversations/${ID}/bot-mode$`), conversation: fromPath(1) },
  { method: "PUT", path: new RegExp(`^${CHAT}/conversations/${ID}/assign$`), conversation: fromPath(1) },
  { method: "GET", path: new RegExp(`^${CHAT}/conversations/${ID}/conversion$`), conversation: fromPath(1) },
  { method: "POST", path: new RegExp(`^${CHAT}/conversations/${ID}/conversion$`), conversation: fromPath(1) },
  { method: "GET", path: new RegExp(`^${CHAT}/media/${ID}$`), message: fromPath(1) },
  { method: "GET", path: new RegExp(`^${CHAT}/team$`) },
  // The owner's suspension, switched-off features and announcement, so the panel shows them.
  { method: "GET", path: /^\/api\/whatsapp\/panel-config$/ },
  { method: "GET", path: /^\/api\/whatsapp\/labels$/ },
  { method: "PUT", path: new RegExp(`^/api/whatsapp/conversations/${ID}/labels$`), conversation: fromPath(1) },
  { method: "GET", path: /^\/api\/whatsapp\/quick-replies$/ },
  { method: "POST", path: /^\/api\/whatsapp\/quick-replies\/[^/]+\/send$/, conversation: (_m, req) => req.body?.conversationId },
];

const same = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);

/** Whether `seat` may see a chat assigned to `assignedTo` (a seat id or null). */
function seatSees(seat, assignedTo) {
  if (seat.role === "manager") return true;
  if (same(assignedTo, seat._id)) return true;
  return !assignedTo && !seat.onlyAssigned;
}

async function ownerBusinessIds(ownerId) {
  return (await businessModel.find({ userId: ownerId }).select("_id").lean()).map((b) => b._id);
}

async function conversationAllowed(seat, ownerId, conversationId) {
  if (!mongoose.isValidObjectId(conversationId)) return false;
  const conversation = await Conversation.findById(conversationId).select("businessId assignedTo").lean();
  if (!conversation) return false;
  const businesses = await ownerBusinessIds(ownerId);
  if (!businesses.some((id) => same(id, conversation.businessId))) return false;
  return seatSees(seat, conversation.assignedTo);
}

// Synced media may have no conversationId, so the chat is found from the number and the customer.
async function messageAllowed(seat, ownerId, messageId) {
  const message = await Message.findById(messageId).select("conversationId phoneNumberId to businessId").lean();
  if (!message) return false;
  if (message.conversationId) return conversationAllowed(seat, ownerId, message.conversationId);
  const digits = String(message.to || "").replace(/\D/g, "");
  if (!digits) return false;
  const conversation = await Conversation.findOne({
    phoneNumberId: message.phoneNumberId,
    customerPhone: { $in: [digits, digits.length === 10 ? `91${digits}` : digits] },
  }).select("_id").lean();
  return conversation ? conversationAllowed(seat, ownerId, conversation._id) : false;
}

// code TEAM_ACCESS: no seat (or it was removed / switched off), so the panel leaves the account.
// code TEAM_ROUTE: the seat is fine but this part of the panel is the owner's only.
const deny = (status, message, code) => ({ status, message, code });

/**
 * Runs after authUser has loaded `user` from the token. Returns null when the request is not a
 * teammate request (no header, or the user's own id) or when it was let through; otherwise
 * { status, message } for authUser to send.
 */
async function actAsOwner(req, user) {
  const ownerId = req.headers[HEADER];
  if (!ownerId || same(ownerId, user._id)) return null;
  if (!mongoose.isValidObjectId(ownerId) || !user.mobile) {
    return deny(403, "You are not on this account's team.", "TEAM_ACCESS");
  }
  const seat = await Agent.findOne({ ownerId, mobile: user.mobile, active: true });
  if (!seat) return deny(403, "You are not on this account's team.", "TEAM_ACCESS");
  const owner = await userModel.findById(ownerId);
  // An admin account is never opened through a seat: req.user would carry admin rights.
  if (!owner || owner.disable || owner.userType === "ADMIN") {
    return deny(403, "This account is not available.", "TEAM_ACCESS");
  }

  const path = String(req.originalUrl || req.url || "").split("?")[0].replace(/\/+$/, "");
  let route = null;
  let match = null;
  for (const r of ROUTES) {
    if (r.method !== req.method) continue;
    match = path.match(r.path);
    if (match) { route = r; break; }
  }
  if (!route) return deny(403, "Teammates can use the inbox only. Ask the account owner for this.", "TEAM_ROUTE");
  if (route.conversation && !(await conversationAllowed(seat, owner._id, route.conversation(match, req)))) {
    return deny(404, "Chat not found.");
  }
  if (route.message && !(await messageAllowed(seat, owner._id, route.message(match)))) {
    return deny(404, "Media not found.");
  }

  if (!same(seat.agentUserId, user._id) || !seat.lastSeenAt || Date.now() - seat.lastSeenAt.getTime() > 5 * 60 * 1000) {
    await Agent.updateOne({ _id: seat._id }, { $set: { agentUserId: user._id, lastSeenAt: new Date() } });
  }
  req.user = owner;
  req.authUser = user;
  req.agent = seat;
  return null;
}

module.exports = { actAsOwner, seatSees, HEADER, ROUTES };
