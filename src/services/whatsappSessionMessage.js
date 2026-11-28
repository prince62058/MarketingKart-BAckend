// One WhatsApp "service" (session) message as the customer panel builds it — text, buttons, list,
// link button, media, carousel, location or contact card — checked, turned into Cloud API bodies,
// sent into a chat and recorded there like any other outbound message.
// Used by Suggested Replies, Autoresponders, Chatbots, drip steps and bot flows.
const cloud = require("./whatsappCloudApiService");
const Message = require("../models/whatsappMessageModel");
const Conversation = require("../models/whatsappConversationModel");

class MessageError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const TYPES = ["text", "interactive", "image", "video", "audio", "document", "carousel", "location", "contact"];
const MEDIA = ["image", "video", "audio", "document"];
const HEADER_TYPES = ["NONE", "TEXT", "IMAGE", "VIDEO", "DOCUMENT"];
const BUTTON_TYPES = ["reply", "list", "cta"];

const str = (v, max) => String(v ?? "").trim().slice(0, max);
const isUrl = (v) => /^https?:\/\/[^\s]+$/i.test(String(v || ""));

/** Checks a message from the panel and keeps only the fields that type uses. Throws MessageError(400). */
function cleanMessage(input) {
  const m = input && typeof input === "object" ? input : {};
  const type = TYPES.includes(m.type) ? m.type : null;
  if (!type) throw new MessageError(400, "Choose a message type.");
  const out = { type };
  if (type === "text") {
    out.text = str(m.text, 4096);
    if (!out.text) throw new MessageError(400, "Message content is required.");
  }
  if (type === "interactive") {
    out.text = str(m.text, 1024);
    if (!out.text) throw new MessageError(400, "Message content is required.");
    out.buttonType = BUTTON_TYPES.includes(m.buttonType) ? m.buttonType : "reply";
    const max = out.buttonType === "reply" ? 3 : out.buttonType === "list" ? 10 : 1;
    const width = out.buttonType === "list" ? 24 : 20;
    out.buttons = (Array.isArray(m.buttons) ? m.buttons : [])
      .map((b) => ({ text: str(b?.text, width), ...(out.buttonType === "cta" ? { url: str(b?.url, 2000) } : {}) }))
      .filter((b) => b.text)
      .slice(0, max);
    if (!out.buttons.length) throw new MessageError(400, "Add at least one button.");
    if (out.buttonType === "cta" && !isUrl(out.buttons[0].url)) throw new MessageError(400, "The link button needs a web address (https://…).");
    const header = m.header && typeof m.header === "object" ? m.header : {};
    const htype = HEADER_TYPES.includes(header.type) ? header.type : "NONE";
    out.header = { type: out.buttonType === "list" && htype !== "TEXT" ? "NONE" : htype, text: "", url: "" };
    if (out.header.type === "TEXT") {
      out.header.text = str(header.text, 60);
      if (!out.header.text) out.header.type = "NONE";
    } else if (out.header.type !== "NONE") {
      out.header.url = str(header.url, 2000);
      if (!isUrl(out.header.url)) throw new MessageError(400, "Upload the header file or paste its link.");
    }
    out.footer = str(m.footer, 60);
  }
  if (MEDIA.includes(type)) {
    out.mediaUrl = str(m.mediaUrl, 2000);
    if (!isUrl(out.mediaUrl)) throw new MessageError(400, "Media Required — upload a file or paste its link.");
    if (type !== "audio") out.caption = str(m.caption, 1024);
    if (type === "document") out.fileName = str(m.fileName, 120);
  }
  if (type === "carousel") {
    out.cards = (Array.isArray(m.cards) ? m.cards : []).slice(0, 10).map((c) => ({ url: str(c?.url, 2000), text: str(c?.text, 160), button: str(c?.button, 20) }));
    if (!out.cards.length || out.cards.some((c) => !isUrl(c.url) || !c.text)) throw new MessageError(400, "Card Media Required — every card needs an image and text.");
  }
  if (type === "location") {
    const lat = Number(m.lat);
    const lng = Number(m.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || m.lat === "" || m.lng === "") {
      throw new MessageError(400, "Latitude and longitude are required.");
    }
    Object.assign(out, { lat: String(lat), lng: String(lng), place: str(m.place, 100), address: str(m.address, 200) });
  }
  if (type === "contact") {
    out.contactName = str(m.contactName, 100);
    out.contactPhone = String(m.contactPhone || "").replace(/\D/g, "").slice(0, 15);
    if (!out.contactName || out.contactPhone.length < 8) throw new MessageError(400, "Contact name and phone are required.");
  }
  return out;
}

/** {{contact.name}} / {{contact.phone}} (and {{name}}, {{phone}}) → the customer's values. */
function fillTags(text, contact = {}) {
  const name = contact.name && contact.name !== "Unknown" ? String(contact.name) : "";
  return String(text || "")
    .replace(/\{\{\s*(contact\.)?name\s*\}\}/gi, name)
    .replace(/\{\{\s*(contact\.)?phone\s*\}\}/gi, String(contact.phone || ""))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([,.!?])/g, "$1")
    .trim();
}

function headerOf(h) {
  if (!h || h.type === "NONE") return undefined;
  if (h.type === "TEXT") return { type: "text", text: h.text };
  const kind = h.type.toLowerCase();
  return { type: kind, [kind]: { link: h.url } };
}

/**
 * The Cloud API bodies for one message, in send order: [{ type, content, record }].
 * `record` is how it shows in the chat (type + text + media). A carousel goes out as one image per
 * card, since a free-form carousel cannot carry the panel's card buttons.
 */
function payloadsFor(message, contact = {}) {
  const m = message;
  const fill = (t) => fillTags(t, contact);
  if (m.type === "text") {
    const body = fill(m.text);
    return [{ type: "text", content: { preview_url: true, body }, record: { type: "TEXT", textBody: body } }];
  }
  if (MEDIA.includes(m.type)) {
    const content = { link: m.mediaUrl };
    const caption = m.type === "audio" ? "" : fill(m.caption);
    if (caption) content.caption = caption;
    if (m.type === "document" && m.fileName) content.filename = m.fileName;
    return [{ type: m.type, content, record: { type: "MEDIA", textBody: caption || `[${m.type.toUpperCase()}]`, mediaUrl: m.mediaUrl, mediaType: m.type } }];
  }
  if (m.type === "interactive") {
    const body = { text: fill(m.text) };
    const footer = m.footer ? { text: fill(m.footer) } : undefined;
    let interactive;
    if (m.buttonType === "list") {
      interactive = {
        type: "list",
        ...(m.header?.type === "TEXT" ? { header: { type: "text", text: m.header.text } } : {}),
        body,
        ...(footer ? { footer } : {}),
        action: { button: "Choose", sections: [{ title: "Options", rows: m.buttons.map((b, i) => ({ id: `row${i}`, title: b.text })) }] },
      };
    } else if (m.buttonType === "cta") {
      interactive = {
        type: "cta_url",
        ...(headerOf(m.header) ? { header: headerOf(m.header) } : {}),
        body,
        ...(footer ? { footer } : {}),
        action: { name: "cta_url", parameters: { display_text: m.buttons[0].text, url: m.buttons[0].url } },
      };
    } else {
      interactive = {
        type: "button",
        ...(headerOf(m.header) ? { header: headerOf(m.header) } : {}),
        body,
        ...(footer ? { footer } : {}),
        action: { buttons: m.buttons.map((b, i) => ({ type: "reply", reply: { id: `btn${i}`, title: b.text } })) },
      };
    }
    const shown = [body.text, ...m.buttons.map((b) => `[${b.text}]`)].join("\n");
    return [{ type: "interactive", content: interactive, record: { type: "INTERACTIVE", textBody: shown } }];
  }
  if (m.type === "carousel") {
    return m.cards.map((c) => {
      const caption = fill([c.text, c.button ? `👉 ${c.button}` : ""].filter(Boolean).join("\n"));
      return { type: "image", content: { link: c.url, caption }, record: { type: "MEDIA", textBody: caption, mediaUrl: c.url, mediaType: "image" } };
    });
  }
  if (m.type === "location") {
    const content = { latitude: Number(m.lat), longitude: Number(m.lng), ...(m.place ? { name: m.place } : {}), ...(m.address ? { address: m.address } : {}) };
    return [{ type: "location", content, record: { type: "TEXT", textBody: `📍 ${m.place || m.address || `${m.lat}, ${m.lng}`}` } }];
  }
  if (m.type === "contact") {
    const content = [{ name: { formatted_name: m.contactName, first_name: m.contactName }, phones: [{ phone: `+${m.contactPhone}`, wa_id: m.contactPhone, type: "WORK" }] }];
    return [{ type: "contacts", content, record: { type: "TEXT", textBody: `👤 ${m.contactName} · +${m.contactPhone}` } }];
  }
  return [];
}

function emit(account, conversation, message) {
  if (!global.io) return;
  const payload = {
    conversationId: String(conversation._id),
    customerPhone: conversation.customerPhone,
    textBody: message.textBody,
    content: message.textBody,
    direction: "OUTBOUND",
    type: message.type,
    status: message.status,
    createdAt: message.createdAt,
    _id: String(message._id),
    message,
  };
  const rooms = [`conversation:${conversation._id}`];
  if (conversation.businessId) rooms.push(`business:${conversation.businessId}`);
  if (account?.userId) rooms.push(`user:${account.userId}`);
  for (const room of rooms) global.io.to(room).emit("newWhatsAppMessage", payload);
}

/**
 * Sends a cleaned message into a chat from the account's number. Returns the saved Message rows.
 * `source` marks who sent it (AUTORESPONDER, CHATBOT, FLOW, ...). Throws on the first Meta failure.
 */
async function sendToConversation({ account, conversation, message, source, contact }) {
  const credentials = { accessToken: account.accessToken, phoneNumberId: account.phoneNumberId };
  const who = contact || { name: conversation.customerName, phone: conversation.customerPhone };
  const saved = [];
  for (const p of payloadsFor(message, who)) {
    const meta = await cloud.sendMessagePayload(conversation.customerPhone, p.type, p.content, credentials);
    const row = await Message.create({
      conversationId: conversation._id,
      businessId: conversation.businessId,
      phoneNumberId: account.phoneNumberId,
      to: conversation.customerPhone,
      contactName: conversation.customerName || "",
      direction: "OUTBOUND",
      ...p.record,
      textBody: String(p.record.textBody || "").slice(0, 4000),
      source,
      metaMessageId: meta?.messages?.[0]?.id || null,
      status: "SENT",
      sentAt: new Date(),
    });
    saved.push(row);
    emit(account, conversation, row);
  }
  if (saved.length) {
    const last = saved[saved.length - 1];
    const patch = { lastMessage: String(last.textBody || "").substring(0, 50), lastMessageAt: new Date() };
    Object.assign(conversation, patch);
    // updateOne, not save(): the webhook may still be saving the same document.
    await Conversation.updateOne({ _id: conversation._id }, { $set: patch });
  }
  return saved;
}

module.exports = { MessageError, TYPES, cleanMessage, fillTags, payloadsFor, sendToConversation };
