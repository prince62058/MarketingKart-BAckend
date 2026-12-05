// Ads Agent: a brief, website or photos become a complete Create Ad draft, and a running ad gets an AI
// review from its Meta numbers. Claude, Meta search and websites are stand-ins here; nothing real is
// called and nothing is paid for.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
let h;
let f;
let ai;
let agent;
let website;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  f = require("./helpers/securityFixtures");
  ai = require("../src/services/ai/aiGateway");
  agent = require("../src/modules/adsAgent/adsAgent.service");
  website = require("../src/modules/adsAgent/adsAgent.website");
});

after(async () => {
  if (h) await h.close();
});

beforeEach(() => {
  if (skip) return;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OPENAI_API_KEY;
  ai.resetForTests();
});

const RULES = { customEnabled: true, minBudget: 1500, maxBudget: 1000000, defaultBudget: 1500, defaultDuration: 4, maxDuration: 60, minDailySpend: 89 };
const BUSINESS = { name: "Sharma Sweets", category: "Sweet shop", services: ["Sweets", "Namkeen"], city: "Jaipur", state: "Rajasthan", whatsappNumber: 919876543210, phone: 9876500000, website: "" };

const plan = (over = {}) => ({
  adType: "lead_whatsapp",
  adTypeReason: "Sweet shops sell best over WhatsApp chats.",
  campaignName: "Diwali Sweets Box",
  variants: [
    { angle: "Festive offer", headline: "Diwali sweets, packed fresh", primaryText: "Order fresh kaju katli and Diwali gift boxes from Sharma Sweets. Message us on WhatsApp to book yours.", caption: "Message us on WhatsApp" },
    { angle: "Quality", headline: "Pure ghee, made daily", primaryText: "Made every morning in pure ghee. Message us on WhatsApp.", caption: "Fresh every day" },
    { angle: "Broken", headline: "", primaryText: "", caption: "" },
  ],
  interests: ["Indian cuisine", "Desserts"],
  ageMin: 24,
  ageMax: 70,
  gender: "All",
  locations: ["Jaipur"],
  panIndia: false,
  budgetTotal: 2900,
  budgetDays: 7,
  budgetReason: "Enough for a week of steady chats.",
  engagementGoal: "none",
  tips: ["Use a bright photo of the gift box."],
  ...over,
});

function fakeDeps(answer, extra = {}) {
  const sent = [];
  const searched = { interests: [], places: [] };
  return {
    sent,
    searched,
    deps: {
      rules: RULES,
      plans: [],
      complete: async req => {
        sent.push(req);
        return { json: answer, text: JSON.stringify(answer), provider: "anthropic" };
      },
      readWebsite: async url => ({ url: `https://${url.replace(/^https?:\/\//, "")}`, title: "Sharma Sweets Jaipur", description: "Sweets since 1980", text: "Kaju katli, gift boxes. Get our app https://play.google.com/store/apps/details?id=com.sharma_sweets" }),
      searchInterests: async name => {
        searched.interests.push(name);
        return name === "Desserts" ? [{ id: "6003", name: "Desserts", path: ["Food and drink", "Desserts"] }] : [{ id: "6001", name: "Indian cuisine (food & drink)" }];
      },
      searchLocations: async name => {
        searched.places.push(name);
        return [{ key: "1035921", name, type: "city", region: "Rajasthan", country_code: "IN", country_name: "India" }];
      },
      ...extra,
    },
  };
}

test("a brief becomes a full draft: ad type, three tidy variants, real Meta interests and places, and the business's numbers", { skip }, async () => {
  const { deps, sent, searched } = fakeDeps(plan());
  const d = await agent.draft({ userId: "u1", business: BUSINESS, brief: "Diwali sweets gift boxes, home delivery in Jaipur", websiteUrl: "", imageUrls: [], budget: 0, adType: "" }, deps);
  assert.equal(sent[0].feature, "ads_agent");
  assert.equal(sent[0].json.properties.adType.enum.length, 8, "the schema offers the app's eight ad types");
  assert.match(sent[0].messages[0].content, /Sharma Sweets/);
  assert.match(sent[0].messages[0].content, /did not name a budget/);
  assert.equal(d.adType, "lead_whatsapp");
  assert.equal(d.variants.length, 2, "the empty variant is dropped");
  assert.ok(d.variants.every(v => v.headline.length <= 40 && v.primaryText.length <= 250));
  assert.deepEqual(d.selectedInterests.map(i => i.id), ["6001", "6003"]);
  assert.equal(d.selectedInterests[1].topic, "Desserts");
  assert.deepEqual(searched.places, ["Jaipur"]);
  assert.deepEqual(d.targetAreas[0], { id: "meta-city-1035921", address: "Jaipur, City, Rajasthan, India", latitude: 0, longitude: 0, radius: 0, metaType: "city", metaKey: "1035921", panIndia: false });
  assert.equal(d.ageRange, "24 - 65+ Years", "age is kept inside Meta's 18-65+");
  assert.equal(d.whatsappNumber, "9876543210", "ten digits, as the Create Ad form wants");
  assert.equal(d.callNumber, "9876500000");
  assert.equal(d.budget.mode, "custom");
  assert.equal(d.budget.totalBudget, 2900);
  assert.equal(d.budget.duration, 7);
  assert.deepEqual(d.warnings, []);
});

test("photos go to Claude as images, the website is read, and an app link in it is picked up", { skip }, async () => {
  const { deps, sent } = fakeDeps(plan({ adType: "app_install" }));
  const d = await agent.draft({ userId: "u1", business: BUSINESS, brief: "", websiteUrl: "sharmasweets.in", imageUrls: ["https://cdn.example.com/box.jpg"], budget: 0, adType: "" }, deps);
  const content = sent[0].messages[0].content;
  assert.equal(content[1].type, "image_url");
  assert.equal(content[1].image_url.url, "https://cdn.example.com/box.jpg");
  assert.match(content[0].text, /Sweets since 1980/);
  assert.equal(d.appStoreUrl, "https://play.google.com/store/apps/details?id=com.sharma_sweets");
  assert.equal(d.appOs, "android");
  assert.equal(d.destinationUrl, "https://sharmasweets.in");
  assert.deepEqual(d.media, [{ remoteUrl: "https://cdn.example.com/box.jpg", type: "image" }]);
});

test("the owner's own ad type and budget win, and a close package of that type is chosen", { skip }, async () => {
  const packages = [
    { _id: "p1", title: "Starter", price: 1999, duretion: 5, advertisementTypeId: { advertisementType: "CALLS" } },
    { _id: "p2", title: "Growth", price: 4999, duretion: 10, advertisementTypeId: { advertisementType: "CALLS" } },
    { _id: "p3", title: "WhatsApp Growth", price: 5000, duretion: 10, advertisementTypeId: { advertisementType: "WHATSAPP_MESSAGES" } },
  ];
  const { deps, sent } = fakeDeps(plan(), { plans: packages });
  const d = await agent.draft({ userId: "u1", business: BUSINESS, brief: "AC repair in Jaipur", budget: 5200, adType: "lead_call" }, deps);
  assert.match(sent[0].messages[0].content, /owner chose the ad type: lead_call/);
  assert.equal(d.adType, "lead_call");
  assert.equal(d.budget.mode, "package");
  assert.equal(d.budget.planId, "p2");
  assert.equal(d.budget.totalBudget, 4999);
});

test("budget rules: a custom budget keeps Meta's daily minimum, and with custom off a package is used", { skip }, async () => {
  const custom = agent.chooseBudget({ wanted: 1500, days: 30, reason: "", adType: "lead_whatsapp", plans: [], rules: RULES });
  assert.equal(custom.totalBudget, 1500);
  assert.equal(custom.duration, 10, "1500 x 65% = 975, at least 89 a day is 10 days");
  const tiny = agent.chooseBudget({ wanted: 200, days: 3, reason: "", adType: "lead_whatsapp", plans: [], rules: RULES });
  assert.equal(tiny.totalBudget, 1500, "raised to the minimum");
  const packageOnly = agent.chooseBudget({
    wanted: 99999, days: 3, reason: "", adType: "lead_whatsapp", rules: { ...RULES, customEnabled: false },
    plans: [{ _id: "w1", title: "WA", price: 2500, duretion: 7, advertisementTypeId: { advertisementType: "WHATSAPP_MESSAGES" } }],
  });
  assert.equal(packageOnly.mode, "package");
  assert.equal(packageOnly.planId, "w1");
});

test("Pan India, missing numbers and an unreadable website come back as clear notes, not failures", { skip }, async () => {
  const { deps, searched } = fakeDeps(plan({ panIndia: true, locations: [] }), {
    readWebsite: async () => { throw Object.assign(new Error("That website did not open."), { status: 422 }); },
  });
  const d = await agent.draft({ userId: "u1", business: { ...BUSINESS, whatsappNumber: null, phone: null }, brief: "Handmade candles shipped across India", websiteUrl: "candles.example", budget: 0 }, deps);
  assert.equal(d.targetAreas.length, 1);
  assert.equal(d.targetAreas[0].panIndia, true);
  assert.equal(d.location, "All India (Pan India)");
  assert.deepEqual(searched.places, []);
  assert.equal(d.whatsappNumber, "");
  assert.ok(d.warnings.some(w => /did not open/.test(w)));
  assert.ok(d.warnings.some(w => /WhatsApp number/.test(w)));
});

test("an answer with no usable ad text is a 502, not an empty draft", { skip }, async () => {
  const { deps } = fakeDeps(plan({ variants: [{ angle: "x", headline: "", primaryText: "", caption: "" }] }));
  await assert.rejects(agent.draft({ userId: "u1", business: BUSINESS, brief: "Sweets in Jaipur", budget: 0 }, deps), e => e.status === 502);
});

test("website reader: text, title and description only; private hosts refused; redirects checked again", { skip }, async () => {
  const page = website.extract(`<html><head><title>Sharma &amp; Sons</title><meta name="description" content="Fresh sweets"><script>var secret = 1;</script><style>.a{}</style></head><body><h1>Kaju Katli</h1><p>Gift boxes</p></body></html>`);
  assert.equal(page.title, "Sharma & Sons");
  assert.equal(page.description, "Fresh sweets");
  assert.match(page.text, /Kaju Katli\. Gift boxes/);
  assert.doesNotMatch(page.text, /secret/);

  await assert.rejects(website.readWebsite("http://127.0.0.1/admin"), e => e.status === 400);
  await assert.rejects(website.readWebsite("localhost:3000"), e => e.status === 400);

  const calls = [];
  const http = {
    get: async url => {
      calls.push(url);
      if (url === "https://shop.example/") return { status: 301, headers: { location: "https://www.shop.example/" }, data: "" };
      return { status: 200, headers: { "content-type": "text/html" }, data: "<title>Shop</title><p>We sell shoes across Jaipur and Delhi.</p>" };
    },
  };
  const read = await website.readWebsite("shop.example", { http });
  assert.deepEqual(calls, ["https://shop.example/", "https://www.shop.example/"]);
  assert.equal(read.url, "https://www.shop.example/");
  assert.equal(read.title, "Shop");

  const toPrivate = { get: async () => ({ status: 302, headers: { location: "https://10.0.0.5/" }, data: "" }) };
  await assert.rejects(website.readWebsite("shop.example", { http: toPrivate }), e => e.status === 422);
  const pdf = { get: async () => ({ status: 200, headers: { "content-type": "application/pdf" }, data: "%PDF" }) };
  await assert.rejects(website.readWebsite("shop.example", { http: pdf }), e => e.status === 422 && /not a web page/.test(e.message));
});

test("review: an ad with no Meta numbers is answered without the AI; with numbers the AI judges them", { skip }, async () => {
  let calls = 0;
  const complete = async req => {
    calls += 1;
    assert.equal(req.feature, "ads_review");
    assert.match(req.messages[0].content, /CTR 0\.40%/);
    assert.match(req.messages[0].content, /cost per result ₹200/);
    return { json: { verdict: "poor", headline: "People see it but rarely click", summary: "Your ad reached 9,000 people but only 0.4% clicked.", suggestions: [{ action: "new_creative", title: "Try a new photo", why: "CTR is 0.4%, under the usual 0.8%." }, { action: "dance", title: "x", why: "y" }] } };
  };
  const early = await agent.review({ userId: "u1", campaign: {}, report: { hasMetaData: false, kpi: {} } }, { complete });
  assert.equal(early.verdict, "too_early");
  assert.equal(calls, 0);
  const report = { hasMetaData: true, totalLeads: 5, kpi: { reach: 9000, impressions: 12000, clicks: 48, linkClicks: 40, ctr: 0.4, cpc: 20.8, cpm: 83, spend: 1000, frequency: 1.3 }, dailyTrend: [{ date: "2026-12-01", impressions: 6000, clicks: 20, spend: 500, leads: 2 }] };
  const out = await agent.review({ userId: "u1", campaign: { title: "Diwali", startDate: "2026-12-01", endDate: "2026-12-08", totalBudget: 3000 }, report, now: new Date("2026-12-04") }, { complete });
  assert.equal(out.verdict, "poor");
  assert.deepEqual(out.suggestions.map(s => s.action), ["new_creative"], "unknown actions are dropped");
});

test("HTTP: the draft needs the caller's own business and some input; the review needs access to the ad", { skip }, async () => {
  const owner = await f.makeUser({ name: "Owner" });
  const other = await f.makeUser({ name: "Other" });
  const shop = await f.makeBusiness(owner, { businessName: "Sharma Sweets", whatsappNumber: 9876543210 });
  const real = ai.complete;
  process.env.ANTHROPIC_API_KEY = "unit";
  try {
    ai.complete = async req => {
      assert.equal(String(req.userId), String(owner._id));
      return { json: plan({ panIndia: true, locations: [], interests: [] }), provider: "anthropic" };
    };
    const empty = await h.call("POST", "/api/adsAgent/draft", { token: f.tokenFor(owner), body: { businessId: String(shop._id) } });
    assert.equal(empty.status, 400);
    const foreign = await h.call("POST", "/api/adsAgent/draft", { token: f.tokenFor(other), body: { businessId: String(shop._id), brief: "Diwali sweets in Jaipur" } });
    assert.equal(foreign.status, 403);
    const badPhoto = await h.call("POST", "/api/adsAgent/draft", { token: f.tokenFor(owner), body: { businessId: String(shop._id), brief: "Diwali sweets", imageUrls: ["file:///etc/passwd"] } });
    assert.equal(badPhoto.status, 400);
    const ok = await h.call("POST", "/api/adsAgent/draft", { token: f.tokenFor(owner), body: { businessId: String(shop._id), brief: "Diwali sweets in Jaipur" } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.data.adType, "lead_whatsapp");
    assert.equal(ok.body.data.whatsappNumber, "9876543210");
    assert.equal(ok.body.data.targetAreas[0].panIndia, true);
  } finally {
    ai.complete = real;
  }

  const Campaign = require("../src/models/internalCampiagnModel");
  const ad = await Campaign.create({ businessId: shop._id, title: "Diwali sweets" });
  const stranger = await h.call("POST", "/api/adsAgent/review", { token: f.tokenFor(other), body: { internalCampaignId: String(ad._id) } });
  assert.equal(stranger.status, 404);
  const mine = await h.call("POST", "/api/adsAgent/review", { token: f.tokenFor(owner), body: { internalCampaignId: String(ad._id) } });
  assert.equal(mine.status, 200, mine.text);
  assert.equal(mine.body.data.verdict, "too_early");
});

test("review: an ad's WhatsApp chats are judged by the AI lead ratings and the sales reported, matched by the Meta ad id", { skip }, async () => {
  const { adChatResults } = require("../src/services/whatsappAdResults");
  const Conversation = require("../src/models/whatsappConversationModel");
  const Account = require("../src/models/whatsappAccountModel");
  const Contact = require("../src/models/whatsappContactModel");
  const Event = require("../src/models/whatsappConversionEventModel");
  const owner = await f.makeUser({ name: "Ad review owner" });
  await Account.create({ userId: owner._id, phoneNumberId: "PN-REVIEW", wabaId: "77", accessToken: "t", status: "CONNECTED" });
  const ratings = [{ ai_intent: "hot", ai_score: 90 }, { ai_intent: "warm", ai_score: 50 }, { ai_intent: "cold", ai_score: 10 }, null];
  for (let i = 0; i < ratings.length; i += 1) {
    const phone = `91988000000${i}`;
    const chat = await Conversation.create({ wabaId: "77", phoneNumberId: "PN-REVIEW", customerPhone: phone, ctwa: { adId: "AD-REVIEW-1", capturedAt: new Date() } });
    if (ratings[i]) await Contact.create({ userId: owner._id, phone, custom: ratings[i] });
    if (i === 0) {
      await Event.create({ conversationId: chat._id, userId: owner._id, eventName: "Purchase", eventId: `e${i}`, value: 1800, adId: "AD-REVIEW-1", status: "SENT" });
      await Event.create({ conversationId: chat._id, userId: owner._id, eventName: "LeadSubmitted", eventId: `l${i}`, adId: "AD-REVIEW-1", status: "SENT" });
    }
  }
  // Another ad's chat and another owner's same phone do not count.
  await Conversation.create({ wabaId: "77", phoneNumberId: "PN-REVIEW", customerPhone: "919880009999", ctwa: { adId: "AD-OTHER", capturedAt: new Date() } });
  const stranger = await f.makeUser({ name: "Someone else" });
  await Contact.create({ userId: stranger._id, phone: "919880000003", custom: { ai_intent: "hot", ai_score: 99 } });

  const results = await adChatResults(["AD-REVIEW-1", "", null]);
  assert.deepEqual(results, { chats: 4, hot: 1, warm: 1, cold: 1, scored: 3, averageScore: 50, leadsReported: 1, sales: 1, salesValue: 1800, capped: false });
  assert.equal(await adChatResults(["AD-NOBODY"]), null, "no chats here: nothing is said about WhatsApp");
  assert.equal(await adChatResults([]), null);

  let facts = "";
  const complete = async req => {
    facts = req.messages[0].content;
    assert.match(req.system, /qualified leads and sales/);
    return { json: { verdict: "okay", headline: "Chats come, few buy", summary: "4 chats, 1 hot lead and 1 sale of ₹1,800.", suggestions: [{ action: "follow_up_leads", title: "Call the hot lead", why: "1 hot lead is waiting." }] } };
  };
  const report = { hasMetaData: true, totalLeads: 4, kpi: { reach: 3000, impressions: 5000, clicks: 60, linkClicks: 50, ctr: 1.2, cpc: 10, cpm: 120, spend: 600, frequency: 1.6 } };
  await agent.review({ userId: "u1", campaign: { title: "Diwali" }, report, whatsapp: results }, { complete });
  assert.match(facts, /WhatsApp chats from this ad tracked in MarketingKart: 4\./);
  assert.match(facts, /1 as hot and 1 as warm leads, 1 as just looking; average lead score 50\/100/);
  assert.match(facts, /Cost per hot or warm lead ₹300/);
  assert.match(facts, /1 lead\(s\), 1 sale\(s\) worth ₹1,800/);
  await agent.review({ userId: "u1", campaign: { title: "Diwali" }, report }, { complete });
  assert.doesNotMatch(facts, /WhatsApp/, "without chats the review is about Meta's numbers only");
});
