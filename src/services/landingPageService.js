// Content for the public landing page. The admin saves a copy of the content (cleaned against the
// shape of landingDefaults); the public read merges it over the defaults and adds the company's
// public contact details and the active FAQs from the existing admin screens.
const mongoose = require("mongoose");
const Landing = require("../models/landingPageModel");
const { DEFAULTS, ITEM_SHAPES, LONG_TEXT, URL_KEYS, NUMBER_MAX } = require("../data/landingDefaults");

const MAX_ITEMS = 24;
const CACHE_MS = 60 * 1000;
let cached = null;
let cachedAt = 0;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function cleanUrl(value) {
  const s = String(value ?? "").trim().slice(0, 1000);
  if (!s) return "";
  return /^(https?:\/\/|\/(?!\/)|#|mailto:|tel:)/i.test(s) ? s : "";
}

/**
 * Keeps only what the defaults allow, in the defaults' types. Arrays take their item shape from
 * ITEM_SHAPES or the first default item. Returns undefined for "nothing usable".
 */
function clean(input, shape, path = "") {
  if (input === undefined || input === null) return undefined;
  if (typeof shape === "boolean") return Boolean(input);
  if (typeof shape === "number") {
    const n = Number(input);
    const max = NUMBER_MAX[path.split(".").pop()] ?? 10;
    return Number.isFinite(n) ? Math.max(0, Math.min(n, max)) : undefined;
  }
  if (typeof shape === "string") {
    if (typeof input === "object") return undefined;
    const key = path.split(".").pop();
    if (URL_KEYS.test(key)) return cleanUrl(input);
    return String(input).trim().slice(0, LONG_TEXT.has(key) ? 1200 : 300);
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(input)) return undefined;
    const itemShape = ITEM_SHAPES[path] ?? shape[0] ?? "";
    return input
      .slice(0, MAX_ITEMS)
      .map((item) => clean(item, itemShape, path))
      .filter((item) => item !== undefined && item !== "" && !(isObject(item) && Object.keys(item).length === 0));
  }
  if (isObject(shape)) {
    if (!isObject(input)) return undefined;
    const out = {};
    for (const key of Object.keys(shape)) {
      const value = clean(input[key], shape[key], path ? `${path}.${key}` : key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  return undefined;
}

/** Saved values over the defaults: objects key by key, arrays and plain values replace. */
function merge(base, over) {
  if (over === undefined) return base;
  if (isObject(base) && isObject(over)) {
    const out = { ...base };
    for (const key of Object.keys(over)) out[key] = merge(base[key], over[key]);
    return out;
  }
  return over;
}

/** Turns "/images/..." into an address on this API, so the landing site and the admin both load it. */
function absolutize(value, base) {
  if (Array.isArray(value)) return value.map((v) => absolutize(v, base));
  if (isObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = typeof v === "string" && URL_KEYS.test(k) && /^\/images\//.test(v) && !/(^url$|Url$)/.test(k) ? `${base}${v}` : absolutize(v, base);
    }
    return out;
  }
  return value;
}

function publicBase() {
  return String(process.env.PUBLIC_API_URL || "https://api.marketingkart.in").replace(/\/+$/, "").replace(/\/api$/, "");
}

async function savedDoc() {
  return Landing.findOne({ key: "default" }).lean();
}

/** Company contact details the landing page may show (never invoice or bank fields). */
async function companyContact() {
  try {
    const Company = require("../models/commpanyModelV2");
    const c = await Company.findOne().select("name address phone whatsappSupport email website logo playStoreUrl").lean();
    if (!c) return {};
    const pick = (k) => (typeof c[k] === "string" ? c[k].trim() : "");
    return {
      name: pick("name"),
      address: pick("address"),
      phone: pick("phone"),
      whatsapp: pick("whatsappSupport"),
      email: pick("email"),
      website: pick("website"),
      logo: pick("logo"),
      playStoreUrl: pick("playStoreUrl"),
    };
  } catch {
    return {};
  }
}

/** Active FAQs from the admin FAQ screen. */
async function activeFaqs() {
  try {
    const Faq = require("../models/faqModel");
    const rows = await Faq.find({ disable: { $ne: true } }).select("question answer").sort({ createdAt: 1 }).limit(30).lean();
    return rows
      .filter((r) => r.question && r.answer)
      .map((r) => ({ question: String(r.question).slice(0, 300), answer: String(r.answer).slice(0, 1200) }));
  } catch {
    return [];
  }
}

/** What the landing page renders. Cached for a minute. */
async function publicContent({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cachedAt < CACHE_MS) return cached;
  const [doc, company, faqs] = await Promise.all([savedDoc(), companyContact(), activeFaqs()]);
  const content = merge(DEFAULTS, doc?.content || {});
  // FAQs written on the admin FAQ screen come first; the landing page's own list follows.
  if (faqs.length) content.faq = { ...content.faq, items: [...faqs, ...(content.faq.items || [])].slice(0, MAX_ITEMS) };
  const result = { content: absolutize(content, publicBase()), company, updatedAt: doc?.updatedAt || null };
  cached = result;
  cachedAt = Date.now();
  return result;
}

function clearCache() {
  cached = null;
  cachedAt = 0;
}

/** For the admin editor: the full content (defaults filled in), plus the defaults to reset fields. */
async function adminContent() {
  const doc = await savedDoc();
  return {
    content: absolutize(merge(DEFAULTS, doc?.content || {}), publicBase()),
    defaults: absolutize(DEFAULTS, publicBase()),
    updatedAt: doc?.updatedAt || null,
  };
}

/** Saves the admin's content. `null` resets everything to the defaults. */
async function save(input, adminId = null) {
  const content = input === null ? {} : clean(input, DEFAULTS) || {};
  const set = { content };
  if (adminId && mongoose.isValidObjectId(adminId)) set.updatedBy = adminId;
  await Landing.updateOne({ key: "default" }, { $set: set }, { upsert: true });
  clearCache();
  return adminContent();
}

module.exports = { publicContent, adminContent, save, clean, merge, clearCache, cleanUrl, DEFAULTS };
