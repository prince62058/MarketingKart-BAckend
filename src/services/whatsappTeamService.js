// Team inbox: the owner's teammate seats, the accounts a signed-in person is a teammate on, and who
// is answering each chat. Access rules for teammate requests live in middlewares/agentAccess.js.
const mongoose = require("mongoose");
const Agent = require("../models/whatsappAgentModel");
const Conversation = require("../models/whatsappConversationModel");
const businessModel = require("../models/businessModel");
const userModel = require("../models/userModel");
const { normalizeMobileNumber } = require("../utils/mobileValidetionHandler");
const { seatSees } = require("../middlewares/agentAccess");

class TeamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const MAX_SEATS = 50;
const same = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);
const cleanName = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 60);
const roleOf = (v) => (v === "manager" ? "manager" : "agent");

function ownerOnly(req) {
  if (req.agent) throw new TeamError(403, "Only the account owner can manage the team.");
}

function shapeSeat(seat, openChats = 0) {
  return {
    _id: String(seat._id),
    name: seat.name,
    mobile: seat.mobile,
    role: seat.role,
    onlyAssigned: seat.onlyAssigned,
    active: seat.active,
    joined: Boolean(seat.agentUserId),
    lastSeenAt: seat.lastSeenAt,
    openChats,
    createdAt: seat.createdAt,
  };
}

/** The owner sees every seat with its open chat count; a teammate sees active names only. */
async function list(req) {
  const ownerId = req.user._id;
  const seats = await Agent.find({ ownerId }).sort({ createdAt: 1 }).lean();
  if (req.agent) {
    return seats.filter((s) => s.active).map((s) => ({ _id: String(s._id), name: s.name, role: s.role, me: same(s._id, req.agent._id) }));
  }
  const counts = await Conversation.aggregate([
    { $match: { assignedTo: { $in: seats.map((s) => s._id) }, status: { $ne: "CLOSED" } } },
    { $group: { _id: "$assignedTo", n: { $sum: 1 } } },
  ]);
  const byId = new Map(counts.map((c) => [String(c._id), c.n]));
  return seats.map((s) => shapeSeat(s, byId.get(String(s._id)) || 0));
}

async function add(req) {
  ownerOnly(req);
  const ownerId = req.user._id;
  const name = cleanName(req.body?.name);
  const mobile = normalizeMobileNumber(req.body?.mobile);
  if (!name) throw new TeamError(400, "Enter the teammate's name.");
  if (!mobile) throw new TeamError(400, "Enter a valid 10-digit mobile number.");
  if (Number(req.user.mobile) === mobile) throw new TeamError(400, "That is your own number. Add a teammate's number.");
  if ((await Agent.countDocuments({ ownerId })) >= MAX_SEATS) throw new TeamError(400, `A team can have up to ${MAX_SEATS} people.`);
  // Checked here as well as by the unique index, which a fresh database may not have built yet.
  if (await Agent.exists({ ownerId, mobile })) throw new TeamError(409, "This number is already on your team.");
  try {
    const seat = await Agent.create({
      ownerId,
      name,
      mobile,
      role: roleOf(req.body?.role),
      onlyAssigned: req.body?.onlyAssigned !== false,
    });
    return shapeSeat(seat.toObject());
  } catch (e) {
    if (e?.code === 11000) throw new TeamError(409, "This number is already on your team.");
    throw e;
  }
}

async function ownSeat(req, agentId) {
  if (!mongoose.isValidObjectId(agentId)) throw new TeamError(404, "Teammate not found.");
  const seat = await Agent.findOne({ _id: agentId, ownerId: req.user._id });
  if (!seat) throw new TeamError(404, "Teammate not found.");
  return seat;
}

async function update(req, agentId) {
  ownerOnly(req);
  const seat = await ownSeat(req, agentId);
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = cleanName(b.name);
    if (!name) throw new TeamError(400, "Enter the teammate's name.");
    seat.name = name;
  }
  if (b.role !== undefined) seat.role = roleOf(b.role);
  if (b.onlyAssigned !== undefined) seat.onlyAssigned = Boolean(b.onlyAssigned);
  if (b.active !== undefined) seat.active = Boolean(b.active);
  await seat.save();
  return shapeSeat(seat.toObject());
}

/** Removes a seat; that teammate's chats go back to unassigned. */
async function remove(req, agentId) {
  ownerOnly(req);
  const seat = await ownSeat(req, agentId);
  await Conversation.updateMany({ assignedTo: seat._id }, { $set: { assignedTo: null, assignedAt: null } });
  await seat.deleteOne();
  return { removed: true };
}

/** Accounts the signed-in person is a teammate on (called without x-mk-account). */
async function mine(req) {
  const me = req.authUser || req.user;
  if (!me.mobile) return [];
  const seats = await Agent.find({ mobile: me.mobile, active: true }).lean();
  if (!seats.length) return [];
  const owners = await userModel.find({ _id: { $in: seats.map((s) => s.ownerId) }, disable: { $ne: true }, userType: { $ne: "ADMIN" } })
    .select("name").lean();
  const ownerById = new Map(owners.map((o) => [String(o._id), o]));
  const businesses = await businessModel.find({ userId: { $in: owners.map((o) => o._id) } }).select("userId businessName name").lean();
  return seats
    .filter((s) => ownerById.has(String(s.ownerId)))
    .map((s) => {
      const owner = ownerById.get(String(s.ownerId));
      const biz = businesses.find((b) => same(b.userId, owner._id));
      return {
        seatId: String(s._id),
        ownerId: String(owner._id),
        accountName: biz?.businessName || biz?.name || owner.name || "WhatsApp account",
        name: s.name,
        role: s.role,
        onlyAssigned: s.onlyAssigned,
      };
    });
}

/**
 * The Mongo filter for which chats a request lists. `assigned` is "mine", "unassigned", a seat id,
 * or empty for everything the caller may see.
 */
function listFilter(req, assigned) {
  const seat = req.agent;
  const want = String(assigned || "");
  if (!seat) {
    if (want === "unassigned" || want === "mine") return { assignedTo: null };
    if (mongoose.isValidObjectId(want)) return { assignedTo: new mongoose.Types.ObjectId(want) };
    return {};
  }
  if (want === "mine") return { assignedTo: seat._id };
  if (seat.role === "manager") {
    if (want === "unassigned") return { assignedTo: null };
    if (mongoose.isValidObjectId(want)) return { assignedTo: new mongoose.Types.ObjectId(want) };
    return {};
  }
  if (seat.onlyAssigned) return { assignedTo: seat._id };
  if (want === "unassigned") return { assignedTo: null };
  return { assignedTo: { $in: [seat._id, null] } };
}

/**
 * Hands a chat to a seat, or back to nobody (agentId null). The owner and managers can hand any
 * chat to anyone; an agent can take an unassigned chat for themselves, or pass on or release a
 * chat that is theirs.
 */
async function assign(req, conversationId) {
  if (!mongoose.isValidObjectId(conversationId)) throw new TeamError(404, "Chat not found.");
  const businesses = (await businessModel.find({ userId: req.user._id }).select("_id").lean()).map((b) => b._id);
  const conversation = await Conversation.findOne({ _id: conversationId, businessId: { $in: businesses } });
  if (!conversation) throw new TeamError(404, "Chat not found.");

  const raw = req.body?.agentId;
  let target = null;
  if (raw !== null && raw !== undefined && raw !== "") {
    if (!mongoose.isValidObjectId(raw)) throw new TeamError(400, "Pick a teammate.");
    target = await Agent.findOne({ _id: raw, ownerId: req.user._id, active: true }).lean();
    if (!target) throw new TeamError(400, "That teammate is not on the team, or is switched off.");
  }

  const seat = req.agent;
  if (seat && seat.role !== "manager") {
    const mine = same(conversation.assignedTo, seat._id);
    const claiming = !conversation.assignedTo && target && same(target._id, seat._id);
    if (!mine && !claiming) throw new TeamError(403, "You can take unassigned chats, or pass on chats that are yours.");
    if (!seatSees(seat, conversation.assignedTo)) throw new TeamError(404, "Chat not found.");
  }

  conversation.assignedTo = target ? target._id : null;
  conversation.assignedAt = target ? new Date() : null;
  await conversation.save();
  return { _id: String(conversation._id), assignedTo: target ? String(target._id) : null, assignedName: target?.name || null, assignedAt: conversation.assignedAt };
}

module.exports = { TeamError, list, add, update, remove, mine, listFilter, assign, MAX_SEATS };
