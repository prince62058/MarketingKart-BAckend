// Retargeting a campaign: who read it, who did not, who replied, who tapped a quick-reply
// button, and who it failed for. Built only from what is already stored: the campaign's
// OUTBOUND messages (status and read/delivered times from Meta's status webhooks) and the
// INBOUND messages customers sent back on the same number after it reached them.
//
// "Clicked" means the customer tapped one of the template's quick-reply buttons. Meta does
// not report taps on URL or call buttons, so those cannot be counted.
const whatsappMessageModel = require("../models/whatsappMessageModel");
const whatsappContactModel = require("../models/whatsappContactModel");

const SEGMENTS = ["all", "delivered", "read", "unread", "replied", "not_replied", "clicked", "failed"];

// One key per person whatever the stored format (+91…, 91…, or a bare 10-digit number).
const keyOf = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
};

const variantsOf = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return [];
  const out = new Set([digits, `+${digits}`]);
  if (digits.length === 10) { out.add(`91${digits}`); out.add(`+91${digits}`); }
  if (digits.length === 12 && digits.startsWith("91")) { out.add(digits.slice(2)); out.add(`+${digits.slice(2)}`); }
  return [...out];
};

const norm = (text) => String(text || "").trim().replace(/\s+/g, " ").toLowerCase();

/** Every quick-reply button label in a template: its own buttons and any inside carousel cards. */
function quickReplyLabels(template) {
  const labels = new Set();
  const plain = template && typeof template.toObject === "function" ? template.toObject() : template;
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (String(node.type || "").toUpperCase() === "QUICK_REPLY" && node.text) labels.add(norm(node.text));
    Object.values(node).forEach(walk);
  };
  walk(plain?.buttons);
  walk(plain?.components);
  return labels;
}

/**
 * Sorts a campaign's recipients into segments.
 * Returns { counts: { segment: n }, people: { segment: [{ phone, name }] }, buttons: [label] }.
 * Contacts who unsubscribed are left out of every list (counts included), so a retarget never
 * reaches someone who opted out.
 */
async function segmentsFor(campaign, ownerId) {
  const sent = await whatsappMessageModel
    .find({ campaignId: campaign._id, direction: "OUTBOUND" })
    .select("to contactName status sentAt deliveredAt readAt createdAt phoneNumberId")
    .lean();

  // One row per person: the latest attempt wins (a resend replaces an earlier failure).
  const byKey = new Map();
  for (const m of sent) {
    const key = keyOf(m.to);
    if (!key) continue;
    const prev = byKey.get(key);
    if (!prev || new Date(m.createdAt) >= new Date(prev.createdAt)) byKey.set(key, m);
  }

  const optedOut = new Set();
  if (ownerId && byKey.size) {
    const phones = [...byKey.values()].flatMap((m) => variantsOf(m.to));
    const off = await whatsappContactModel.find({ userId: ownerId, subscribed: false, phone: { $in: phones } }).select("phone").lean();
    off.forEach((c) => optedOut.add(keyOf(c.phone)));
  }

  // Replies on the same WhatsApp number, from these people, after the campaign started.
  const replies = new Map();
  const numbers = [...new Set(sent.map((m) => m.phoneNumberId).filter(Boolean))];
  if (numbers.length && byKey.size) {
    const since = new Date(campaign.createdAt || Date.now() - 30 * 864e5);
    const inbound = await whatsappMessageModel
      .find({
        phoneNumberId: { $in: numbers },
        direction: "INBOUND",
        to: { $in: [...byKey.values()].flatMap((m) => variantsOf(m.to)) },
        createdAt: { $gte: since },
      })
      .select("to textBody createdAt sentAt")
      .lean();
    for (const m of inbound) {
      const key = keyOf(m.to);
      if (!replies.has(key)) replies.set(key, []);
      replies.get(key).push(m);
    }
  }

  const labels = quickReplyLabels(campaign.templateId);
  const people = Object.fromEntries(SEGMENTS.map((s) => [s, []]));
  for (const [key, m] of byKey) {
    if (optedOut.has(key)) continue;
    const person = { phone: String(m.to).replace(/\D/g, ""), name: m.contactName || "" };
    people.all.push(person);
    // Not sent yet (still queued): only in "all", nothing to retarget on.
    if (m.status === "QUEUED" && !m.sentAt) continue;
    const failed = m.status === "FAILED";
    const read = !failed && (m.status === "READ" || !!m.readAt);
    const delivered = !failed && (read || m.status === "DELIVERED" || !!m.deliveredAt);
    const reachedAt = new Date(m.sentAt || m.createdAt);
    const after = (replies.get(key) || []).filter((r) => new Date(r.sentAt || r.createdAt) >= reachedAt);
    const replied = !failed && after.length > 0;
    const clicked = replied && labels.size > 0 && after.some((r) => labels.has(norm(r.textBody)));

    if (failed) { people.failed.push(person); continue; }
    if (delivered) people.delivered.push(person);
    if (read) people.read.push(person);
    else if (delivered) people.unread.push(person);
    if (replied) people.replied.push(person);
    else people.not_replied.push(person);
    if (clicked) people.clicked.push(person);
  }

  const counts = Object.fromEntries(SEGMENTS.map((s) => [s, people[s].length]));
  return { counts, people, buttons: [...labels], optedOut: optedOut.size };
}

module.exports = { SEGMENTS, segmentsFor, quickReplyLabels, keyOf };
