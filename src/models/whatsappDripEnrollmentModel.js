const mongoose = require("mongoose");

// One contact going through one drip: which step is next and when, and what each step did.
const sentSchema = new mongoose.Schema(
  {
    step: Number,
    at: Date,
    wamid: { type: String, default: null },
    status: { type: String, enum: ["sent", "skipped", "failed", "retried"], default: "sent" },
    error: { type: String, default: "" },
  },
  { _id: false }
);

const whatsappDripEnrollmentSchema = new mongoose.Schema(
  {
    dripId: { type: mongoose.Schema.Types.ObjectId, ref: "whatsappDrip", required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "userModel", required: true },
    phone: { type: String, required: true },
    name: { type: String, default: "" },
    source: { type: String, enum: ["manual", "keyword", "api", "group"], default: "manual" },
    status: { type: String, enum: ["active", "completed", "exited", "failed"], default: "active" },
    step: { type: Number, default: 0 },
    nextAt: { type: Date, default: null },
    // Set while a runner is sending this contact's step, so two runners never both send it.
    lockedUntil: { type: Date, default: null },
    lastError: { type: String, default: "" },
    // A step WhatsApp refused for ecosystem pacing (131049) gets one more try, 25+ hours later.
    retryStep: { type: Number, default: null },
    retryAt: { type: Date, default: null },
    // First time a send was held back for a fixable reason (empty wallet, limit, suspension).
    heldSince: { type: Date, default: null },
    history: { type: [sentSchema], default: [] },
    enrolledAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

whatsappDripEnrollmentSchema.index({ dripId: 1, phone: 1 }, { unique: true });
whatsappDripEnrollmentSchema.index({ status: 1, nextAt: 1 });
whatsappDripEnrollmentSchema.index({ userId: 1, phone: 1, status: 1 });
whatsappDripEnrollmentSchema.index({ "history.wamid": 1 });

module.exports = mongoose.models.whatsappDripEnrollment || mongoose.model("whatsappDripEnrollment", whatsappDripEnrollmentSchema);
