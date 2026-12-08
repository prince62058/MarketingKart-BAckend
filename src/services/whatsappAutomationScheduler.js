// Once a minute: send due drip steps (and enrol new group members), and start due reminders.
// A pass never overlaps the previous one; each record is claimed before it is sent, so a second
// server running the same loop cannot send anything twice.
const drips = require("./whatsappDripService");
const reminders = require("./whatsappReminderService");

let timer = null;
let running = false;

async function tick(now = new Date()) {
  if (running) return null;
  running = true;
  try {
    const [d, r] = await Promise.allSettled([drips.processDue({ now }), reminders.processDue({ now })]);
    if (d.status === "rejected") console.error("[WA scheduler] drips failed:", d.reason?.message);
    if (r.status === "rejected") console.error("[WA scheduler] reminders failed:", r.reason?.message);
    return { drips: d.value || null, reminders: r.value || null };
  } finally {
    running = false;
  }
}

function startAutomationScheduler(intervalMs = 60 * 1000) {
  if (timer) return;
  timer = setInterval(() => { void tick(); }, intervalMs);
  console.log("⏰ WhatsApp drip & reminder scheduler started (every minute)");
}

function stopAutomationScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { tick, startAutomationScheduler, stopAutomationScheduler };
