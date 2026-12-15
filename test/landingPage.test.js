// Public landing page content and its admin editor. Real app on a throwaway mongod.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
let h;
let fx;
let Landing;
let service;
let adminToken;
let customerToken;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness({ env: { PUBLIC_API_URL: "https://api.example.test" } });
  fx = require("./helpers/securityFixtures");
  Landing = require("../src/models/landingPageModel");
  service = require("../src/services/landingPageService");
  await Landing.syncIndexes();
  adminToken = fx.tokenFor(await fx.makeAdmin());
  customerToken = fx.tokenFor(await fx.makeUser());
  const Company = require("../src/models/commpanyModelV2");
  await Company.create({ name: "MarketingKart.ai", email: "hello@example.test", phone: "+91 90000 00000", address: "Indore", invoiceAccountNumber: "123456789", invoiceIfscCode: "HDFC0001" });
  const Faq = require("../src/models/faqModel");
  await Faq.create({ question: "How do I pay?", answer: "UPI, card or wallet." });
  await Faq.create({ question: "Hidden one", answer: "Not shown", disable: true });
});

after(async () => {
  if (h) await h.close();
});

beforeEach(async () => {
  if (skip) return;
  await Landing.deleteMany({});
  service.clearCache();
});

test("the public page gets the defaults, company contact and active FAQs", { skip }, async () => {
  const r = await h.call("GET", "/api/landing");
  assert.equal(r.status, 200, r.text);
  const { content, company } = r.body.data;
  assert.equal(content.services.length, 5);
  assert.equal(content.hero.primaryUrl, "https://play.google.com/store/apps/details?id=com.marketingkart.app");
  assert.equal(content.showcase.slides[0].image, "https://api.example.test/images/landing/showcase-1.jpg");
  assert.equal(content.nav.links[0].url, "#services", "links stay as they are");
  assert.equal(company.email, "hello@example.test");
  assert.equal(company.invoiceAccountNumber, undefined, "no bank details");
  assert.equal(content.faq.items[0].question, "How do I pay?");
  assert.ok(!content.faq.items.some((f) => f.question === "Hidden one"));
  assert.match(r.text, /₹1,499/);
});

test("customers and signed-out callers cannot read or change the editor", { skip }, async () => {
  assert.equal((await h.call("GET", "/api/admin/landing")).status, 401);
  assert.ok([401, 403].includes((await h.call("GET", "/api/admin/landing", { token: customerToken })).status));
  const put = await h.call("PUT", "/api/admin/landing", { token: customerToken, body: { content: { hero: { title: "Hacked" } } } });
  assert.ok([401, 403].includes(put.status));
  assert.equal(await Landing.countDocuments(), 0);
});

test("an admin saves content; it is cleaned, merged over the defaults and shown publicly", { skip }, async () => {
  const long = "x".repeat(5000);
  const r = await h.call("PUT", "/api/admin/landing", {
    token: adminToken,
    body: {
      content: {
        hero: { title: "  Grow faster  ", primaryUrl: "javascript:alert(1)", secondaryUrl: "#contact", subtitle: long, $where: "1", extra: "dropped" },
        sections: { showcase: false, faq: "yes" },
        stats: [{ value: "10k", label: "Leads", junk: 1 }, "not an item"],
        showcase: { slides: Array.from({ length: 40 }, (_, i) => ({ title: `S${i}`, image: "https://cdn.example.test/a.jpg", ratio: 99 })) },
        testimonials: { items: [{ quote: "Great", name: "Asha", role: "Owner", company: "Asha Sarees", avatar: "ftp://x" }] },
        notASection: { a: 1 },
      },
    },
  });
  assert.equal(r.status, 200, r.text);
  const saved = (await Landing.findOne({ key: "default" }).lean()).content;
  assert.deepEqual(Object.keys(saved.hero).sort(), ["primaryUrl", "secondaryUrl", "subtitle", "title"]);
  assert.equal(saved.hero.title, "Grow faster");
  assert.equal(saved.hero.primaryUrl, "", "unsafe link removed");
  assert.equal(saved.hero.subtitle.length, 1200);
  assert.equal(saved.notASection, undefined);
  assert.equal(saved.sections.showcase, false);
  assert.equal(saved.sections.faq, true);
  assert.deepEqual(saved.stats, [{ value: "10k", label: "Leads" }]);
  assert.equal(saved.showcase.slides.length, 24);
  assert.equal(saved.showcase.slides[0].ratio, 10);
  assert.deepEqual(saved.testimonials.items[0], { quote: "Great", name: "Asha", role: "Owner", company: "Asha Sarees", avatar: "" });

  const pub = (await h.call("GET", "/api/landing")).body.data.content;
  assert.equal(pub.hero.title, "Grow faster");
  assert.equal(pub.hero.highlight, "in full colour.", "untouched fields keep the defaults");
  assert.equal(pub.services.length, 5);
  assert.equal(pub.sections.showcase, false);
  assert.equal(pub.sections.pricing, true);
});

test("reset brings back the defaults; bad bodies are refused", { skip }, async () => {
  await h.call("PUT", "/api/admin/landing", { token: adminToken, body: { content: { hero: { title: "Changed" } } } });
  const bad = await h.call("PUT", "/api/admin/landing", { token: adminToken, body: { content: "nope" } });
  assert.equal(bad.status, 400);
  const reset = await h.call("PUT", "/api/admin/landing", { token: adminToken, body: { reset: true } });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.data.content.hero.title, "Grow your business");
  assert.ok(reset.body.data.defaults.services.length === 5);
  const pub = (await h.call("GET", "/api/landing")).body.data.content;
  assert.equal(pub.hero.title, "Grow your business");
});

test("the image relay only fetches from our own storage", { skip }, async () => {
  const other = await h.call("GET", `/api/landing/media?src=${encodeURIComponent("https://evil.example.test/a.jpg")}`);
  assert.equal(other.status, 400);
  const plain = await h.call("GET", `/api/landing/media?src=${encodeURIComponent("http://127.0.0.1:1/a.jpg")}`);
  assert.equal(plain.status, 400);
  assert.equal((await h.call("GET", "/api/landing/media?src=not-a-url")).status, 400);
});

async function uploadAs(token, bytes, type, name) {
  const form = new FormData();
  form.append("image", new Blob([bytes], { type }), name);
  const res = await fetch(`${h.base}/api/admin/landing/upload`, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("uploads take real images only, from admins only", { skip }, async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const ok = await uploadAs(adminToken, png, "image/png", "logo.png");
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.match(ok.body.data.url, /^https:\/\/cdn\.test\/MARKETINGKART\/LANDING\//);
  assert.equal((await uploadAs(adminToken, Buffer.from("%PDF-1.4 not an image"), "application/pdf", "a.pdf")).status, 400);
  assert.equal((await uploadAs(adminToken, Buffer.from("<html>hi</html>........"), "image/png", "fake.png")).status, 400, "declared type alone is not enough");
  assert.ok([401, 403].includes((await uploadAs(customerToken, png, "image/png", "logo.png")).status));
  const none = await h.call("POST", "/api/admin/landing/upload", { token: adminToken, body: {} });
  assert.equal(none.status, 400);
});

test("the hero film can be an uploaded MP4, and its reveal seconds go past 10", { skip }, async () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(64)]);
  const ok = await uploadAs(adminToken, mp4, "video/mp4", "hero.mp4");
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal((await uploadAs(adminToken, mp4, "image/png", "hero.png")).status, 400, "a film declared as an image is refused");

  const put = await h.call("PUT", "/api/admin/landing", {
    token: adminToken,
    body: { content: { hero: { videoUrl: ok.body.data.url, revealAt: 14.5, fanOpenAt: 999, bigWord: "KART", extra: "x" }, showcase: { slides: [{ title: "s", ratio: 30 }] } } },
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const hero = put.body.data.content.hero;
  assert.equal(hero.videoUrl, ok.body.data.url);
  assert.equal(hero.revealAt, 14.5);
  assert.equal(hero.fanOpenAt, 120);
  assert.equal(hero.bigWord, "KART");
  assert.equal(hero.extra, undefined, "unknown keys are dropped");
  assert.equal(put.body.data.content.showcase.slides[0].ratio, 10);
  assert.equal(put.body.data.content.sections.orbit, true);
  assert.equal((await h.call("PUT", "/api/admin/landing", { token: adminToken, body: { reset: true } })).status, 200);
});

test("link cleaning", () => {
  const { cleanUrl } = require("../src/services/landingPageService");
  assert.equal(cleanUrl("https://a.test/x"), "https://a.test/x");
  assert.equal(cleanUrl("/images/a.jpg"), "/images/a.jpg");
  assert.equal(cleanUrl("#pricing"), "#pricing");
  assert.equal(cleanUrl("tel:+919000000000"), "tel:+919000000000");
  assert.equal(cleanUrl("//evil.test"), "");
  assert.equal(cleanUrl("data:text/html,x"), "");
  assert.equal(cleanUrl(" javascript:alert(1)"), "");
});
