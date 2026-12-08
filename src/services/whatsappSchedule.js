// Wall-clock times in a customer's time zone → real instants, and the next time a repeating
// reminder or a drip step is due. Pure functions; no database.

/** Offset (ms) of a time zone at an instant: local wall clock minus UTC. */
function offsetMs(timeZone, instant) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(instant);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** { y, m (1-12), d, hh, mm } on the wall clock in `timeZone` → Date. */
function zonedToDate({ y, m, d, hh = 0, mm = 0 }, timeZone) {
  const guess = new Date(Date.UTC(y, m - 1, d, hh, mm));
  const first = new Date(guess.getTime() - offsetMs(timeZone, guess));
  // Around a DST change the offset at the result can differ; one more pass settles it.
  return new Date(guess.getTime() - offsetMs(timeZone, first));
}

/** Date → { y, m, d, hh, mm, dow (0 = Sunday) } on the wall clock in `timeZone`. */
function dateToZoned(instant, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short",
  }).formatToParts(instant);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return { y: Number(get("year")), m: Number(get("month")), d: Number(get("day")), hh: Number(get("hour")), mm: Number(get("minute")), dow: days.indexOf(get("weekday")) };
}

/** "2026-12-01T09:30" (a datetime-local value) → { y, m, d, hh, mm } or null. */
function parseLocal(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ""));
  if (!m) return null;
  const out = { y: +m[1], m: +m[2], d: +m[3], hh: +m[4], mm: +m[5] };
  if (out.m < 1 || out.m > 12 || out.d < 1 || out.d > 31 || out.hh > 23 || out.mm > 59) return null;
  return out;
}

function validTimeZone(tz) {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: String(tz) });
    return true;
  } catch (_) {
    return false;
  }
}

const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** Calendar arithmetic on a wall-clock date; months/years clamp to the month's last day. */
function addCivil(c, { days = 0, months = 0 }) {
  let { y, m, d } = c;
  if (months) {
    const total = y * 12 + (m - 1) + months;
    y = Math.floor(total / 12);
    m = (total % 12) + 1;
    d = Math.min(c.d, daysIn(y, m));
  }
  if (days) {
    const t = new Date(Date.UTC(y, m - 1, d + days));
    y = t.getUTCFullYear(); m = t.getUTCMonth() + 1; d = t.getUTCDate();
  }
  return { ...c, y, m, d };
}

const civilKey = (c) => c.y * 10000 + c.m * 100 + c.d;
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const dowOf = (c) => new Date(Date.UTC(c.y, c.m - 1, c.d)).getUTCDay();

/**
 * The reminder's occurrences, as wall-clock dates, starting with its first one (`start`):
 * Once, Daily, Weekly (on `weekdays`, or the start's weekday), Monthly, Yearly, Custom (every N
 * days/weeks/months). Returns the first occurrence strictly after `after` (a Date), or null when
 * none is left before `endsOn` ("YYYY-MM-DD", inclusive).
 */
function nextOccurrence(rule, timeZone, after) {
  const start = parseLocal(rule.at);
  if (!start) return null;
  const endKey = /^\d{4}-\d{2}-\d{2}$/.test(String(rule.endsOn || "")) ? Number(rule.endsOn.replace(/-/g, "")) : null;
  const repeat = rule.repeat || "Once";
  const every = Math.max(1, Math.round(Number(rule.every) || 1));
  const unit = ["days", "weeks", "months"].includes(rule.everyUnit) ? rule.everyUnit : "days";
  const weekdays = (Array.isArray(rule.weekdays) ? rule.weekdays : []).map((w) => WEEKDAYS.indexOf(w)).filter((i) => i >= 0);
  const days = weekdays.length ? new Set(weekdays) : new Set([dowOf(start)]);

  const step = (c, n) => {
    if (repeat === "Daily") return addCivil(c, { days: 1 });
    if (repeat === "Weekly") return addCivil(c, { days: 1 });
    if (repeat === "Monthly") return addCivil(start, { months: n });
    if (repeat === "Yearly") return addCivil(start, { months: 12 * n });
    if (repeat === "Custom") return unit === "months" ? addCivil(start, { months: every * n }) : addCivil(c, { days: unit === "weeks" ? 7 * every : every });
    return null;
  };

  let c = { ...start };
  for (let n = 1, guard = 0; guard < 5000; guard += 1) {
    if (endKey && civilKey(c) > endKey) return null;
    const okDay = repeat !== "Weekly" || days.has(dowOf(c));
    if (okDay) {
      const when = zonedToDate(c, timeZone);
      if (when.getTime() > after.getTime()) return when;
    }
    if (repeat === "Once") return null;
    const next = step(c, n);
    if (!next) return null;
    if (["Monthly", "Yearly"].includes(repeat) || (repeat === "Custom" && unit === "months")) n += 1;
    c = next;
  }
  return null;
}

/**
 * When a drip step is due, counted from `from` (the enrolment or the previous step):
 * now → at once; duration → after N minutes/hours/days; time → N days later at HH:MM local
 * (the same day when N is 0 and that time is still ahead).
 */
function stepDueAt(step, from, timeZone) {
  const amount = Math.max(0, Number(step.amount) || 0);
  if (step.wait === "duration") {
    const ms = { minutes: 60e3, hours: 3600e3, days: 86400e3 }[step.unit] || 86400e3;
    return new Date(from.getTime() + Math.max(1, amount) * ms);
  }
  if (step.wait === "time") {
    const [hh, mm] = String(step.at || "10:00").split(":").map(Number);
    const local = dateToZoned(from, timeZone);
    const day = addCivil(local, { days: Math.round(amount) });
    return zonedToDate({ ...day, hh: hh || 0, mm: mm || 0 }, timeZone);
  }
  return new Date(from.getTime());
}

module.exports = { offsetMs, zonedToDate, dateToZoned, parseLocal, validTimeZone, addCivil, nextOccurrence, stepDueAt, WEEKDAYS };
