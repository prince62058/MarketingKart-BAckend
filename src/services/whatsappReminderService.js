// WhatsApp Reminders: a template sent to typed numbers or a contact group at a set time, once or
// on repeat. Each time one is due it starts an ordinary campaign through the same checks and
// billing as the Campaigns screen (plan, limits, wallet hold), so every send has a delivery report.
const Reminder = require("../models/whatsappReminderModel");
const Template = require("../models/whatsappTemplateModel");
const Group = require("../models/whatsappContactGroupModel");
const Contact = require("../models/whatsappContactModel");
const User = require("../models/userModel");
const { normalizePhone } = require("./whatsappContactService");
const schedule = require("./whatsappSchedule");

class ReminderError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ""));
const REPEATS = ["Once", "Daily", "Weekly", "Monthly", "Yearly", "Custom"];
const MAX_REMINDERS = 200;
const MAX_NUMBERS = 5000;

/**
 * Numbers typed one per line (or comma separated). A line may itself be "98765 43210"; it is only
 * split on spaces when every piece is a full number ("919876543210 918888888888").
 */
function splitPhones(text) {
  const out = [];
  for (const chunk of String(text || "").split(/[\n\r,;]+/)) {
    const t = chunk.trim();
    if (!t) continue;
    const parts = t.split(/\s+/);
    if (!normalizePhone(t) && parts.length > 1 && parts.every((p) => normalizePhone(p))) out.push(...parts);
    else out.push(t);
  }
  return out;
}

function numbersOf(text) {
  const out = [];
  const bad = [];
  for (const raw of splitPhones(text)) {
    const p = normalizePhone(raw);
    if (!p) bad.push(raw);
    else if (!out.includes(p)) out.push(p);
  }
  return { phones: out, bad };
}

/** Checks a reminder; returns the fields to store, with its next send time. */
async function clean(userId, body = {}, { now = new Date(), allowPast = false } = {}) {
  const name = String(body.name || "").trim();
  if (!name) throw new ReminderError(400, "Reminder title is required.");
  if (name.length > 80) throw new ReminderError(400, "A title can be at most 80 characters.");
  if (!isId(body.templateId)) throw new ReminderError(400, "Choose an approved template.");
  const t = await Template.findOne({ _id: body.templateId, createdBy: userId, disable: { $ne: true } }).select("status category templateType").lean();
  if (!t) throw new ReminderError(400, "Choose one of your approved templates.");
  if (t.status !== "APPROVED") throw new ReminderError(400, "That template is not approved by Meta yet.");
  if (t.category === "AUTHENTICATION" || t.templateType === "OTP") throw new ReminderError(400, "One-time passcode templates cannot be sent as a reminder.");
  const target = body.target === "group" ? "group" : "numbers";
  let numbers = "";
  let groupId = null;
  if (target === "numbers") {
    const { phones, bad } = numbersOf(body.numbers);
    if (!phones.length) throw new ReminderError(400, "Add at least one contact number.");
    if (bad.length) throw new ReminderError(400, `These are not phone numbers: ${bad.slice(0, 5).join(", ")}`);
    if (phones.length > MAX_NUMBERS) throw new ReminderError(400, `Add at most ${MAX_NUMBERS} numbers.`);
    numbers = phones.join("\n");
  } else {
    if (!isId(body.groupId) || !(await Group.exists({ _id: body.groupId, userId }))) throw new ReminderError(400, "Select a contact group.");
    groupId = body.groupId;
  }
  if (!schedule.parseLocal(body.at)) throw new ReminderError(400, "Pick a date and time.");
  const timezone = schedule.validTimeZone(body.timezone) ? String(body.timezone) : "Asia/Kolkata";
  const repeat = REPEATS.includes(body.repeat) ? body.repeat : "Once";
  const fields = {
    name,
    templateId: body.templateId,
    target,
    numbers,
    groupId,
    at: String(body.at).slice(0, 16),
    timezone,
    repeat,
    weekdays: repeat === "Weekly" ? schedule.WEEKDAYS.filter((d) => (Array.isArray(body.weekdays) ? body.weekdays : []).includes(d)) : [],
    every: Math.min(365, Math.max(1, Math.round(Number(body.every) || 1))),
    everyUnit: ["days", "weeks", "months"].includes(body.everyUnit) ? body.everyUnit : "days",
    endsOn: repeat !== "Once" && /^\d{4}-\d{2}-\d{2}$/.test(String(body.endsOn || "")) ? body.endsOn : "",
    status: body.status !== false,
  };
  fields.nextAt = schedule.nextOccurrence(fields, timezone, new Date(now.getTime() - 60 * 1000));
  if (!fields.nextAt && fields.status && !allowPast) {
    throw new ReminderError(400, repeat === "Once" ? "Pick a time in the future." : "Nothing is left to send before the end date.");
  }
  return fields;
}

function view(doc) {
  const o = typeof doc.toObject === "function" ? doc.toObject() : doc;
  const state = o.status === false ? "Paused" : o.nextAt ? "Scheduled" : "Finished";
  return {
    ...o,
    _id: String(o._id),
    id: String(o._id),
    templateId: String(o.templateId),
    groupId: o.groupId ? String(o.groupId) : "",
    runs: (o.runs || []).map((r) => ({ ...r, campaignId: r.campaignId ? String(r.campaignId) : null })),
    state,
  };
}

async function list(userId) {
  return (await Reminder.find({ userId }).sort({ createdAt: -1 }).lean()).map(view);
}

async function own(userId, id) {
  if (!isId(id)) throw new ReminderError(404, "Reminder not found.");
  const r = await Reminder.findOne({ _id: id, userId });
  if (!r) throw new ReminderError(404, "Reminder not found.");
  return r;
}

async function create(userId, body) {
  if ((await Reminder.countDocuments({ userId })) >= MAX_REMINDERS) throw new ReminderError(400, `You can keep at most ${MAX_REMINDERS} reminders.`);
  return view(await Reminder.create({ userId, ...(await clean(userId, body)) }));
}

async function update(userId, id, body = {}) {
  const r = await own(userId, id);
  const keys = Object.keys(body);
  if (keys.length === 1 && keys[0] === "status") {
    // Switching back on picks the next time from now, never a pile of missed sends.
    const on = body.status !== false;
    const nextAt = on ? schedule.nextOccurrence(r, r.timezone, new Date()) : r.nextAt;
    if (on && !nextAt) throw new ReminderError(400, r.repeat === "Once" ? "This reminder's time has passed. Edit it to pick a new time." : "Nothing is left to send before the end date.");
    r.status = on;
    r.nextAt = nextAt;
    await r.save();
    return view(r);
  }
  const current = view(r);
  Object.assign(r, await clean(userId, { ...current, numbers: current.numbers, ...body }));
  await r.save();
  return view(r);
}

async function remove(userId, id) {
  const r = await own(userId, id);
  await r.deleteOne();
  return { deleted: 1 };
}

async function recipients(r) {
  if (r.target === "group") {
    return (await Contact.find({ userId: r.userId, groups: r.groupId, subscribed: { $ne: false } }).select("phone name").lean())
      .map((c) => ({ phone: normalizePhone(c.phone), name: c.name || "" }))
      .filter((c) => c.phone);
  }
  const { phones } = numbersOf(r.numbers);
  const known = new Map((await Contact.find({ userId: r.userId, phone: { $in: phones } }).select("phone name").lean()).map((c) => [c.phone, c.name]));
  return phones.map((phone) => ({ phone, name: known.get(phone) || "" }));
}

/** Sends one due reminder: claims it, moves it to its next time, starts the campaign. */
async function runOne(r, now) {
  const next = schedule.nextOccurrence(r, r.timezone, now);
  const claimed = await Reminder.findOneAndUpdate({ _id: r._id, status: true, nextAt: r.nextAt }, { $set: { nextAt: next } }, { new: true });
  if (!claimed) return "taken";
  const run = { at: now, campaignId: null, count: 0, error: "" };
  try {
    // A suspended account, or Reminders switched off for it, sends nothing; the run says why.
    await require("./whatsappControls").check(claimed.userId, "reminders");
    const contacts = await recipients(claimed);
    if (!contacts.length) throw new ReminderError(400, "The contact group has no contacts to send to.");
    const user = await User.findById(claimed.userId).select("_id userType").lean();
    if (!user) throw new ReminderError(404, "Account not found.");
    const local = schedule.dateToZoned(now, claimed.timezone);
    const stamp = `${local.y}-${String(local.m).padStart(2, "0")}-${String(local.d).padStart(2, "0")} ${String(local.hh).padStart(2, "0")}:${String(local.mm).padStart(2, "0")}`;
    const { campaign, enqueuedCount } = await require("./whatsappCampaignLaunch").launchCampaign({
      user,
      name: `Reminder: ${claimed.name} · ${stamp}`.slice(0, 120),
      templateId: claimed.templateId,
      contacts,
      startAt: null,
      ratePerMinute: 60,
      source: "REMINDER",
    });
    run.campaignId = campaign._id;
    run.count = enqueuedCount;
  } catch (err) {
    run.error = String(err?.message || "Could not send").slice(0, 300);
  }
  await Reminder.updateOne({ _id: claimed._id }, {
    $push: { runs: { $each: [run], $slice: -20 } },
    $inc: run.error ? { failures: 1 } : { sends: 1 },
    ...(run.error ? {} : { $set: { lastSent: now } }),
  });
  return run.error ? "failed" : "sent";
}

/** One pass over due reminders. */
async function processDue({ now = new Date(), limit = 50 } = {}) {
  const result = { sent: 0, failed: 0 };
  const due = await Reminder.find({ status: true, nextAt: { $ne: null, $lte: now } }).sort({ nextAt: 1 }).limit(limit).lean();
  for (const r of due) {
    const out = await runOne(r, now);
    if (out === "sent") result.sent += 1;
    if (out === "failed") result.failed += 1;
  }
  return result;
}

/* ---------- Move from a browser ---------- */
async function importMany(userId, rows) {
  if (!Array.isArray(rows)) throw new ReminderError(400, "Send the records to move.");
  if (rows.length > MAX_REMINDERS) throw new ReminderError(400, `Move at most ${MAX_REMINDERS} at a time.`);
  const result = { imported: 0, skipped: 0, failed: [] };
  for (const row of rows) {
    const clientId = String(row?.id || "").slice(0, 60);
    if (clientId && (await Reminder.exists({ userId, clientId }))) {
      result.skipped += 1;
      continue;
    }
    try {
      // A reminder whose time already passed arrives paused, to be given a new time.
      const fields = await clean(userId, row || {}, { allowPast: true });
      if (!fields.nextAt) fields.status = false;
      await Reminder.create({ userId, ...fields, ...(clientId ? { clientId } : {}) });
      result.imported += 1;
    } catch (e) {
      if (e.code === 11000) { result.skipped += 1; continue; }
      if (!(e instanceof ReminderError)) throw e;
      result.failed.push({ id: clientId, name: String(row?.name || ""), message: e.message });
    }
  }
  return result;
}

module.exports = { ReminderError, clean, list, create, update, remove, recipients, runOne, processDue, importMany, numbersOf, splitPhones };
