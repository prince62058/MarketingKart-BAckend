// Reads the website a customer names, so the Ads Agent can write the ad from it: the page title, its
// description and the start of the visible text. Only public https hosts are fetched (helpers/safeUrl
// refuses private, loopback and link-local addresses), each redirect is checked again, and the page is
// cut off by size and time.
const axios = require("axios");
const { assertPublicUrl, publicFetchOptions } = require("../../helpers/safeUrl");

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
function decode(text) {
  return String(text || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (whole, code) => {
    const key = code.toLowerCase();
    if (ENTITIES[key]) return ENTITIES[key];
    if (key.startsWith("#x")) return String.fromCodePoint(parseInt(key.slice(2), 16) || 32);
    if (key.startsWith("#")) return String.fromCodePoint(parseInt(key.slice(1), 10) || 32);
    return whole;
  });
}

const squash = text => decode(text).replace(/\s+/g, " ").trim();

function metaContent(html, name) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const key = (tag.match(/\b(?:name|property)\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (!key || key.toLowerCase() !== name) continue;
    const content = (tag.match(/\bcontent\s*=\s*"([^"]*)"/i) || tag.match(/\bcontent\s*=\s*'([^']*)'/i) || [])[1];
    if (content) return squash(content);
  }
  return "";
}

/** The parts of a page worth giving the AI. Pure, so it is tested without the network. */
function extract(html) {
  const page = String(html || "");
  const title = squash((page.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "") || metaContent(page, "og:title");
  const description = metaContent(page, "description") || metaContent(page, "og:description");
  const text = squash(
    page
      .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|section|article)>/gi, ". ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/(\.\s*){2,}/g, ". ")
    .trim();
  return { title: title.slice(0, 150), description: description.slice(0, 300), text: text.slice(0, 3000) };
}

/** A typed link made into a checked https URL. Typed "http://" or a bare domain is tried over https. */
function normalise(raw) {
  let text = String(raw || "").trim();
  if (!text) return "";
  if (/^http:\/\//i.test(text)) text = `https://${text.slice(7)}`;
  if (!/^https:\/\//i.test(text)) text = `https://${text}`;
  try {
    return assertPublicUrl(text);
  } catch (_) {
    throw httpError(400, "Use your website's public link, for example https://yourshop.com");
  }
}

/**
 * { url, title, description, text } for a public web page, or a 422 that says what went wrong.
 * `http` is axios, or a stand-in with the same get() in tests.
 */
async function readWebsite(raw, { http = axios } = {}) {
  let url = normalise(raw);
  if (!url) throw httpError(400, "Add a website link.");
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let res;
    try {
      res = await http.get(url, {
        ...publicFetchOptions(),
        timeout: 8000,
        maxContentLength: MAX_BYTES,
        responseType: "text",
        transformResponse: [data => data],
        validateStatus: () => true,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; MarketingKartAdsAgent/1.0)",
          Accept: "text/html,application/xhtml+xml",
        },
      });
    } catch (_) {
      throw httpError(422, "We could not open that website. Check the link, or leave it empty.");
    }
    const location = res.headers && (res.headers.location || res.headers.Location);
    if (res.status >= 300 && res.status < 400 && location) {
      try {
        url = assertPublicUrl(new URL(location, url).toString());
      } catch (_) {
        throw httpError(422, "That website sends visitors to a link we cannot open.");
      }
      continue;
    }
    if (res.status >= 400) throw httpError(422, "That website did not open. Check the link, or leave it empty.");
    const type = String((res.headers && res.headers["content-type"]) || "");
    if (type && !/html|text\/plain/i.test(type)) throw httpError(422, "That link is not a web page.");
    const page = extract(res.data);
    if (!page.title && !page.description && page.text.length < 40) {
      throw httpError(422, "That website has almost no text we can read.");
    }
    return { url, ...page };
  }
  throw httpError(422, "That website redirects too many times.");
}

module.exports = { readWebsite, extract, normalise };
