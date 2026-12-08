// Drip campaigns: the panel/app API, enrolment (by hand, keyword, API or contact group), exit
// keywords, and the runner that sends each contact's next step when it is due.
//
// Each step is an approved template, billed to the wallet like any template message. A step is
// due a delay after the previous one (or after enrolment): at once, after N minutes/hours/days,
// or N days later at a set time in the drip's time zone. A set-time step that is already past
// when the contact gets to it is skipped when "skip missed" is on, otherwise sent at once.
const Drip = require("../models/whatsappDripModel");
const Enrollment = require("../models/whatsappDripEnrollmentModel");
const Template = require("../models/whatsappTemplateModel");
const Group = require("../models/whatsappContactGroupModel");
const Contact = require("../models/whatsappContactModel");
const Account = require("../models/whatsappAccountModel");
const Message = require("../models/whatsappMessageModel");
const { normalizePhone } = require("./whatsappContactService");
const { hasKeyword, matchKey } = require("./whatsappLinkService");
const schedule = require("./whatsappSchedule");

class DripError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const MAX_DRIPS = 100;
const MAX_STEPS = 20;
const LOCK_MS = 5 * 60 * 1000;
const PACING_CODE = "131049";
const PACING_DELAY_MS = 25 * 60 * 60 * 1000;
// Late by more than this, a set-time step counts as missed.
const MISSED_GRACE_MS = 60 * 1000;
// Sends refused for a reason the customer can fix (empty wallet, a limit, a suspension, the feature
// switched off) wait and try again hourly instead of ending the contact's drip, for up to 3 days.
const HOLD_STATUSES = [402, 403, 423, 429];
const HOLD_RETRY_MS = 60 * 60 * 1000;
const HOLD_MAX_MS = 3 * 24 * 60 * 60 * 1000;

function cleanWords(list, max = 30) {
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    const v = String(k || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 60);
    if (v && !out.includes(v)) out.push(v);
  }
  if (out.length > max) throw new DripError(400, `Use at most ${max} keywords.`);
  return out;
}

async function ownTemplate(userId, templateId) {
  if (!isId(templateId)) throw new DripError(400, "Choose a template for every step.");
  const t = await Template.findOne({ _id: templateId, createdBy: userId, disable: { $ne: true } }).select("status category templateType name").lean();
  if (!t) throw new DripError(400, "Choose one of your own templates for every step.");
  if (t.category === "AUTHENTICATION" || t.templateType === "OTP") throw new DripError(400, "One-time passcode templates cannot be used in a drip.");
  return t;
}

/** Checks a drip from the panel or app; returns the fields to store. */
async function clean(userId, body = {}) {
  const name = String(body.name || "").trim();
  if (!name) throw new DripError(400, "Name is required.");
  if (name.length > 80) throw new DripError(400, "A name can be at most 80 characters.");
  const trigger = ["Manual", "Keyword", "API"].includes(body.trigger) ? body.trigger : "Manual";
  const keywords = trigger === "Keyword" ? cleanWords(body.keywords) : [];
  if (trigger === "Keyword" && !keywords.length) throw new DripError(400, "Add at least one trigger keyword.");
  const groupIds = [...new Set((Array.isArray(body.groups) ? body.groups : []).map(String))].filter(isId);
  const owned = groupIds.length ? await Group.find({ _id: { $in: groupIds }, userId }).select("_id").lean() : [];
  const steps = Array.isArray(body.steps) ? body.steps : [];
  if (!steps.length) throw new DripError(400, "Add at least one step.");
  if (steps.length > MAX_STEPS) throw new DripError(400, `A drip can have at most ${MAX_STEPS} steps.`);
  const cleanSteps = [];
  for (const s of steps) {
    await ownTemplate(userId, s?.templateId);
    const wait = ["now", "duration", "time"].includes(s.wait) ? s.wait : "duration";
    const amount = Math.min(365, Math.max(wait === "duration" ? 1 : 0, Math.round(Number(s.amount) || 0)));
    const unit = ["minutes", "hours", "days"].includes(s.unit) ? s.unit : "days";
    const at = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.at || "")) ? s.at : "10:00";
    cleanSteps.push({ templateId: s.templateId, wait, amount: wait === "now" ? 0 : amount, unit, at });
  }
  return {
    name,
    description: String(body.description || "").trim().slice(0, 300),
    trigger,
    keywords,
    groups: owned.map((g) => g._id),
    exitOnKeyword: body.exitOnKeyword === true,
    exitKeywords: cleanWords(body.exitKeywords),
    skipMissed: body.skipMissed !== false,
    retryPacing: body.retryPacing !== false,
    steps: cleanSteps,
    timezone: schedule.validTimeZone(body.timezone) ? String(body.timezone) : "Asia/Kolkata",
  };
}

function view(doc, counts = {}) {
  const o = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    ...o,
    _id: String(o._id),
    id: String(o._id),
    groups: (o.groups || []).map(String),
    steps: (o.steps || []).map((s) => ({ ...s, templateId: String(s.templateId) })),
    enrollments: { total: 0, active: 0, completed: 0, exited: 0, failed: 0, ...counts },
  };
}

async function countsFor(dripIds) {
  const rows = await Enrollment.aggregate([
    { $match: { dripId: { $in: dripIds } } },
    { $group: { _id: { d: "$dripId", s: "$status" }, n: { $sum: 1 } } },
  ]);
  const out = {};
  for (const r of rows) {
    const k = String(r._id.d);
    out[k] = out[k] || { total: 0 };
    out[k][r._id.s] = r.n;
    out[k].total += r.n;
  }
  return out;
}

async function list(userId) {
  const drips = await Drip.find({ userId }).sort({ createdAt: -1 }).lean();
  const counts = await countsFor(drips.map((d) => d._id));
  return drips.map((d) => view(d, counts[String(d._id)]));
}

async function own(userId, id) {
  if (!isId(id)) throw new DripError(404, "Drip campaign not found.");
  const drip = await Drip.findOne({ _id: id, userId });
  if (!drip) throw new DripError(404, "Drip campaign not found.");
  return drip;
}

async function get(userId, id) {
  const drip = await own(userId, id);
  return view(drip, (await countsFor([drip._id]))[String(drip._id)]);
}

async function create(userId, body) {
  if ((await Drip.countDocuments({ userId })) >= MAX_DRIPS) throw new DripError(400, `You can keep at most ${MAX_DRIPS} drip campaigns.`);
  return view(await Drip.create({ userId, ...(await clean(userId, body)), state: "Draft" }));
}

/** Everything a running drip needs before it may send: a number and approved templates. */
async function assertCanRun(userId, steps) {
  const account = await Account.findOne({ userId, status: "CONNECTED" }).select("_id").lean();
  if (!account) throw new DripError(409, "Connect your WhatsApp number first.");
  for (const s of steps) {
    const t = await ownTemplate(userId, s.templateId);
    if (t.status !== "APPROVED") throw new DripError(400, `Template "${t.name}" is not approved by Meta yet.`);
  }
}

async function update(userId, id, body = {}) {
  const drip = await own(userId, id);
  const keys = Object.keys(body);
  if (keys.length === 1 && keys[0] === "state") return setState(userId, id, body.state);
  const fields = await clean(userId, { ...view(drip), ...body });
  if (drip.state === "Active") await assertCanRun(userId, fields.steps);
  Object.assign(drip, fields);
  await drip.save();
  // Contacts already on a later step than the new sequence has are done.
  await Enrollment.updateMany({ dripId: drip._id, status: "active", step: { $gte: fields.steps.length } }, { $set: { status: "completed", finishedAt: new Date(), nextAt: null } });
  return get(userId, id);
}

async function setState(userId, id, state) {
  if (!["Draft", "Active", "Paused"].includes(state)) throw new DripError(400, "State must be Active, Paused or Draft.");
  const drip = await own(userId, id);
  if (state === "Active") await assertCanRun(userId, drip.steps);
  drip.state = state;
  if (state === "Active" && !drip.activatedAt) drip.activatedAt = new Date();
  await drip.save();
  if (state === "Active") void enrollGroups(drip).catch((e) => console.error("[drip] group enrolment failed:", e.message));
  return get(userId, id);
}

async function remove(userId, id) {
  const drip = await own(userId, id);
  await Enrollment.deleteMany({ dripId: drip._id });
  await drip.deleteOne();
  return { deleted: 1 };
}

/* ---------- Enrolment ---------- */

/** When the contact's step `index` is due, counted from `from`; skips missed set-time steps. */
function plan(drip, index, from, now = new Date()) {
  const skipped = [];
  let i = index;
  let start = from;
  while (i < drip.steps.length) {
    const step = drip.steps[i];
    let due = schedule.stepDueAt(step, start, drip.timezone);
    if (step.wait === "time" && due.getTime() < now.getTime() - MISSED_GRACE_MS) {
      if (drip.skipMissed) {
        skipped.push({ step: i, at: now, status: "skipped", error: "Scheduled time had passed" });
        i += 1;
        start = now;
        continue;
      }
      due = now;
    }
    return { step: i, nextAt: due, skipped };
  }
  return { step: i, nextAt: null, skipped };
}

async function nameFor(userId, phone, given) {
  if (given) return String(given).slice(0, 120);
  const c = await Contact.findOne({ userId, phone }).select("name").lean();
  return c?.name || "";
}

/**
 * Puts one contact on a drip. A contact already going through it is left alone; one who finished
 * or left starts again (except automatic group enrolment, which never repeats).
 * Returns { status: "enrolled" | "restarted" | "already" | "invalid", enrollment }.
 */
async function enroll(drip, { phone: raw, name, source }, now = new Date()) {
  const phone = normalizePhone(raw);
  if (!phone) return { status: "invalid", phone: String(raw || "") };
  const existing = await Enrollment.findOne({ dripId: drip._id, phone });
  if (existing && (existing.status === "active" || source === "group")) return { status: "already", enrollment: existing };
  const p = plan(drip, 0, now, now);
  const fields = {
    userId: drip.userId,
    name: await nameFor(drip.userId, phone, name),
    source,
    status: p.nextAt ? "active" : "completed",
    step: p.step,
    nextAt: p.nextAt,
    lockedUntil: null,
    lastError: "",
    retryStep: null,
    retryAt: null,
    history: p.skipped,
    enrolledAt: now,
    finishedAt: p.nextAt ? null : now,
  };
  if (existing) {
    existing.set(fields);
    await existing.save();
    return { status: "restarted", enrollment: existing };
  }
  try {
    return { status: "enrolled", enrollment: await Enrollment.create({ dripId: drip._id, phone, ...fields }) };
  } catch (e) {
    if (e.code === 11000) return { status: "already", enrollment: await Enrollment.findOne({ dripId: drip._id, phone }) };
    throw e;
  }
}

/** By hand from the panel/app: a list of numbers (or { phone, name }), or everyone in a group. */
async function enrollMany(userId, id, body = {}, source = "manual") {
  const drip = await own(userId, id);
  if (drip.state !== "Active") throw new DripError(409, "Turn the drip on (Active) before adding contacts.");
  let entries = [];
  if (body.groupId) {
    if (!isId(body.groupId) || !(await Group.exists({ _id: body.groupId, userId }))) throw new DripError(400, "Choose one of your contact groups.");
    entries = (await Contact.find({ userId, groups: body.groupId, subscribed: { $ne: false } }).select("phone name").lean()).map((c) => ({ phone: c.phone, name: c.name }));
  } else {
    const raw = Array.isArray(body.phones) ? body.phones : require("./whatsappReminderService").splitPhones(body.phones || body.phone || "");
    entries = raw.filter(Boolean).map((p) => (typeof p === "object" ? { phone: p.phone, name: p.name } : { phone: p, name: body.name }));
  }
  if (!entries.length) throw new DripError(400, "Add at least one phone number.");
  if (entries.length > 5000) throw new DripError(400, "Add at most 5,000 contacts at a time.");
  const result = { enrolled: 0, restarted: 0, already: 0, invalid: [] };
  const due = [];
  for (const e of entries) {
    const r = await enroll(drip, { ...e, source });
    if (r.status === "invalid") result.invalid.push(r.phone);
    else result[r.status] += 1;
    if ((r.status === "enrolled" || r.status === "restarted") && r.enrollment?.nextAt && r.enrollment.nextAt <= new Date()) due.push(r.enrollment._id);
  }
  // Immediate first steps go out now rather than on the next runner tick.
  if (due.length) void processDue({ ids: due }).catch((e) => console.error("[drip] immediate send failed:", e.message));
  return result;
}

async function listEnrollments(userId, id, { status } = {}) {
  const drip = await own(userId, id);
  const q = { dripId: drip._id, ...(["active", "completed", "exited", "failed"].includes(status) ? { status } : {}) };
  const rows = await Enrollment.find(q).sort({ updatedAt: -1 }).limit(500).lean();
  return rows.map((r) => ({ ...r, _id: String(r._id), dripId: String(r.dripId) }));
}

async function unenroll(userId, id, enrollmentId) {
  const drip = await own(userId, id);
  if (!isId(enrollmentId)) throw new DripError(404, "Contact not found on this drip.");
  const r = await Enrollment.findOneAndUpdate({ _id: enrollmentId, dripId: drip._id }, { $set: { status: "exited", nextAt: null, finishedAt: new Date() } }, { new: true }).lean();
  if (!r) throw new DripError(404, "Contact not found on this drip.");
  return { ...r, _id: String(r._id) };
}

/** Members of an Active drip's groups who are not on it yet. */
async function enrollGroups(drip, { limit = 2000 } = {}) {
  if (!drip.groups?.length || drip.state !== "Active") return 0;
  const members = await Contact.find({ userId: drip.userId, groups: { $in: drip.groups }, subscribed: { $ne: false } }).select("phone name").lean();
  if (!members.length) return 0;
  const on = new Set(await Enrollment.distinct("phone", { dripId: drip._id }));
  let added = 0;
  for (const m of members) {
    if (added >= limit) break;
    const phone = normalizePhone(m.phone);
    if (!phone || on.has(phone)) continue;
    on.add(phone);
    const r = await enroll(drip, { phone, name: m.name, source: "group" });
    if (r.status === "enrolled") added += 1;
  }
  return added;
}

/* ---------- Customer messages: keyword enrolment and exit keywords ---------- */

/** Called by the webhook for each customer text. Never throws. */
async function handleInbound({ userId, phone, name, text } = {}, now = new Date()) {
  const out = { exited: 0, enrolled: 0 };
  try {
    if (!userId || !phone || !String(text || "").trim()) return out;
    const drips = await Drip.find({ userId, state: "Active", $or: [{ exitOnKeyword: true }, { trigger: "Keyword" }] }).lean();
    if (!drips.length) return out;
    const key = matchKey(text);
    const exitIds = drips.filter((d) => d.exitOnKeyword && d.exitKeywords.some((k) => matchKey(k) === key)).map((d) => d._id);
    if (exitIds.length) {
      const r = await Enrollment.updateMany({ dripId: { $in: exitIds }, phone: normalizePhone(phone), status: "active" }, { $set: { status: "exited", nextAt: null, finishedAt: now } });
      out.exited = r.modifiedCount || 0;
    }
    const due = [];
    for (const d of drips) {
      if (d.trigger !== "Keyword" || exitIds.some((x) => String(x) === String(d._id))) continue;
      if (!d.keywords.some((k) => hasKeyword(text, k))) continue;
      const r = await enroll(d, { phone, name, source: "keyword" }, now);
      if (r.status === "enrolled" || r.status === "restarted") {
        out.enrolled += 1;
        if (r.enrollment?.nextAt && r.enrollment.nextAt <= now) due.push(r.enrollment._id);
      }
    }
    if (due.length) await processDue({ ids: due, now });
  } catch (err) {
    console.error("[drip] inbound failed:", err?.message || err);
  }
  return out;
}

/* ---------- Runner ---------- */

async function sendStep(drip, enrollment, index) {
  const step = drip.steps[index];
  const template = await Template.findOne({ _id: step.templateId, createdBy: drip.userId, disable: { $ne: true } }).lean();
  if (!template || template.status !== "APPROVED") {
    const e = new Error("The step's template is no longer approved.");
    e.status = 409;
    throw e;
  }
  return require("./whatsappIntegrationService").sendTemplate({
    userId: drip.userId,
    template,
    to: enrollment.phone,
    variables: { 1: enrollment.name || "Customer" },
    name: enrollment.name,
    source: "DRIP",
  });
}

/** Claims one due contact (or one of `ids`) so no other runner sends the same step. */
async function claim(now, { ids, activeDripIds }) {
  const filter = {
    status: "active",
    nextAt: { $ne: null, $lte: now },
    $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }],
    ...(ids ? { _id: { $in: ids } } : { dripId: { $in: activeDripIds } }),
  };
  return Enrollment.findOneAndUpdate(filter, { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) } }, { sort: { nextAt: 1 }, new: true });
}

async function runOne(enrollment, now) {
  const drip = await Drip.findById(enrollment.dripId).lean();
  if (!drip) {
    await Enrollment.updateOne({ _id: enrollment._id }, { $set: { status: "exited", nextAt: null, lockedUntil: null } });
    return "gone";
  }
  if (drip.state !== "Active") {
    await Enrollment.updateOne({ _id: enrollment._id }, { $set: { lockedUntil: null } });
    return "paused";
  }
  const index = enrollment.step;
  if (index >= drip.steps.length) {
    await Enrollment.updateOne({ _id: enrollment._id }, { $set: { status: "completed", nextAt: null, lockedUntil: null, finishedAt: now } });
    return "completed";
  }
  // A contact who opted out (replied STOP or was unsubscribed) leaves every drip.
  if (await Contact.exists({ userId: drip.userId, phone: enrollment.phone, subscribed: false })) {
    await Enrollment.updateOne({ _id: enrollment._id }, {
      $push: { history: { step: index, at: now, status: "skipped", error: "Contact opted out" } },
      $set: { status: "exited", nextAt: null, lockedUntil: null, lastError: "Contact opted out", finishedAt: now },
    });
    return "exited";
  }
  try {
    await require("./whatsappControls").check(drip.userId, "drip");
    const wamid = await sendStep(drip, enrollment, index);
    const next = plan(drip, index + 1, now, now);
    await Enrollment.updateOne({ _id: enrollment._id }, {
      $push: { history: { $each: [{ step: index, at: now, wamid, status: "sent" }, ...next.skipped] } },
      $set: {
        step: next.step,
        nextAt: next.nextAt,
        lockedUntil: null,
        lastError: "",
        heldSince: null,
        ...(next.nextAt ? {} : { status: "completed", finishedAt: now }),
      },
    });
    return "sent";
  } catch (err) {
    const message = String(err?.message || "Send failed").slice(0, 300);
    const heldSince = enrollment.heldSince ? new Date(enrollment.heldSince) : now;
    if (HOLD_STATUSES.includes(Number(err?.status)) && now.getTime() - heldSince.getTime() < HOLD_MAX_MS) {
      await Enrollment.updateOne({ _id: enrollment._id }, {
        $set: { nextAt: new Date(now.getTime() + HOLD_RETRY_MS), lockedUntil: null, lastError: message, heldSince },
      });
      return "held";
    }
    const pacing = String(err?.code) === PACING_CODE;
    if (pacing && drip.retryPacing && enrollment.retryStep == null) {
      await Enrollment.updateOne({ _id: enrollment._id }, {
        $push: { history: { step: index, at: now, status: "failed", error: message } },
        $set: { nextAt: new Date(now.getTime() + PACING_DELAY_MS), retryStep: index, lockedUntil: null, lastError: message },
      });
      return "retry";
    }
    await Enrollment.updateOne({ _id: enrollment._id }, {
      $push: { history: { step: index, at: now, status: "failed", error: message } },
      $set: { status: "failed", nextAt: null, lockedUntil: null, lastError: message, finishedAt: now },
    });
    return "failed";
  }
}

/**
 * A step WhatsApp accepted but later refused for ecosystem pacing (131049) is sent once more,
 * at least 25 hours after the first try, when the drip allows it.
 */
async function schedulePacingRetries(now) {
  const since = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const failed = await Message.find({ source: "DRIP", status: "FAILED", errorCode: PACING_CODE, createdAt: { $gte: since } }).select("metaMessageId sentAt createdAt").limit(500).lean();
  let scheduled = 0;
  for (const m of failed) {
    if (!m.metaMessageId) continue;
    const e = await Enrollment.findOne({ history: { $elemMatch: { wamid: m.metaMessageId, status: "sent" } } });
    if (!e) continue;
    const drip = await Drip.findById(e.dripId).select("retryPacing").lean();
    const entry = e.history.find((h) => h.wamid === m.metaMessageId);
    const canRetry = drip?.retryPacing && e.retryStep == null && e.status !== "exited";
    await Enrollment.updateOne(
      { _id: e._id, "history.wamid": m.metaMessageId },
      {
        $set: {
          "history.$.status": "failed",
          "history.$.error": "WhatsApp held it back (ecosystem pacing, 131049)",
          ...(canRetry ? { retryStep: entry.step, retryAt: new Date(new Date(m.sentAt || m.createdAt).getTime() + PACING_DELAY_MS) } : {}),
        },
      }
    );
    if (canRetry) scheduled += 1;
  }
  return scheduled;
}

async function sendPacingRetries(now) {
  let sent = 0;
  for (let i = 0; i < 100; i += 1) {
    const e = await Enrollment.findOneAndUpdate(
      { retryAt: { $ne: null, $lte: now }, status: { $ne: "exited" } },
      { $set: { retryAt: null } },
      { new: false }
    );
    if (!e) break;
    const drip = await Drip.findById(e.dripId).lean();
    if (!drip || drip.state !== "Active" || e.retryStep == null || !drip.steps[e.retryStep]) continue;
    try {
      const wamid = await sendStep(drip, e, e.retryStep);
      await Enrollment.updateOne({ _id: e._id }, { $push: { history: { step: e.retryStep, at: now, wamid, status: "retried" } } });
      sent += 1;
    } catch (err) {
      await Enrollment.updateOne({ _id: e._id }, { $push: { history: { step: e.retryStep, at: now, status: "failed", error: String(err.message).slice(0, 300) } } });
    }
  }
  return sent;
}

/** One pass: group enrolment, due steps, pacing retries. `ids` limits it to some contacts. */
async function processDue({ ids, now = new Date(), limit = 200 } = {}) {
  const result = { sent: 0, failed: 0, completed: 0, enrolled: 0, retries: 0 };
  let activeDripIds;
  if (!ids) {
    const active = await Drip.find({ state: "Active" }).select("_id userId groups state steps timezone skipMissed").lean();
    activeDripIds = active.map((d) => d._id);
    for (const d of active) result.enrolled += await enrollGroups(d).catch(() => 0);
  }
  for (let i = 0; i < limit; i += 1) {
    const e = await claim(now, { ids, activeDripIds });
    if (!e) break;
    const r = await runOne(e, now);
    if (r === "sent") result.sent += 1;
    else if (r === "failed") result.failed += 1;
    else if (r === "completed") result.completed += 1;
  }
  if (!ids) {
    await schedulePacingRetries(now);
    result.retries = await sendPacingRetries(now);
  }
  return result;
}

/* ---------- Move from a browser ---------- */
async function importMany(userId, rows) {
  if (!Array.isArray(rows)) throw new DripError(400, "Send the records to move.");
  if (rows.length > MAX_DRIPS) throw new DripError(400, `Move at most ${MAX_DRIPS} at a time.`);
  const result = { imported: 0, skipped: 0, failed: [] };
  for (const row of rows) {
    const clientId = String(row?.id || "").slice(0, 60);
    if (clientId && (await Drip.exists({ userId, clientId }))) {
      result.skipped += 1;
      continue;
    }
    try {
      // A drip saved in a browser never ran, so it arrives switched off.
      await Drip.create({ userId, ...(await clean(userId, row || {})), state: "Draft", ...(clientId ? { clientId } : {}) });
      result.imported += 1;
    } catch (e) {
      if (e.code === 11000) { result.skipped += 1; continue; }
      if (!(e instanceof DripError)) throw e;
      result.failed.push({ id: clientId, name: String(row?.name || ""), message: e.message });
    }
  }
  return result;
}

/** Public API: enrol one contact on a drip whose trigger is API. */
async function enrollFromApi(userId, id, body = {}) {
  const drip = await own(userId, id);
  if (drip.trigger !== "API") throw new DripError(409, "This drip is not started from the API. Set its trigger to API in the panel.");
  if (drip.state !== "Active") throw new DripError(409, "This drip is not active.");
  if (!normalizePhone(body.phone)) throw new DripError(400, "Send a valid phone number with country code.");
  const r = await enrollMany(userId, id, { phones: [{ phone: body.phone, name: body.name }] }, "api");
  return { status: r.enrolled ? "enrolled" : r.restarted ? "restarted" : "already" };
}

module.exports = {
  DripError,
  clean,
  list,
  get,
  create,
  update,
  setState,
  remove,
  enroll,
  enrollMany,
  enrollFromApi,
  listEnrollments,
  unenroll,
  enrollGroups,
  handleInbound,
  processDue,
  plan,
  importMany,
};
