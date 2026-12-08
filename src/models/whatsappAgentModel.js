// A teammate seat on a WhatsApp account: the owner adds someone by mobile number, and that person
// signs in to the panel with their own OTP and answers the owner's chats. A seat never grants more
// than the inbox (see middlewares/agentAccess.js for the routes a seat can reach).
//
// role "manager" sees every chat and can hand chats to anyone. role "agent" sees the chats handed
// to them, plus unassigned chats unless onlyAssigned is set.
const mongoose = require("mongoose");

const whatsappAgentSchema = new mongoose.Schema(
  {
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", required: true, index: true },
    // Canonical 10-digit mobile, the same form userModel stores, so a sign-in can find its seats.
    mobile: { type: Number, required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    role: { type: String, enum: ["agent", "manager"], default: "agent" },
    onlyAssigned: { type: Boolean, default: true },
    active: { type: Boolean, default: true },
    // Filled the first time this mobile signs in and opens the seat.
    agentUserId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", default: null },
    lastSeenAt: { type: Date, default: null },
  },
  { timestamps: true },
);

whatsappAgentSchema.index({ ownerId: 1, mobile: 1 }, { unique: true });

module.exports = mongoose.model("whatsappAgent", whatsappAgentSchema);
