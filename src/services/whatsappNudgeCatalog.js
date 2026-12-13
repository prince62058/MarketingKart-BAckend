// The follow-up templates the company number sends: per product (Meta Ads app, WhatsApp
// Marketing, AI Video, Google Ads) and per moment (payment left unfinished, no purchase after a
// day, after three days, and a cross-sell after buying something else).
// Body {{1}} is the person's first name. Header images live in public/images/nudges/ (made from
// src/scripts/nudge-creatives/creative.html). Prices are the live starting prices on 2026-12-13.

const PLAY_STORE = "https://play.google.com/store/apps/details?id=com.marketingkart.app";
const WHATSAPP_PANEL = "https://whatsapp.marketingkart.in";
const FOOTER = "MarketingKart.ai – AI-Powered Marketing Platform";
const LANGUAGE = "en";
const STOP_TEXT = "Stop Offers";

const T = (product, kind, body, cta, url = PLAY_STORE) => ({
  name: `mk_${product}_${kind}`,
  product,
  kind,
  image: `/images/nudges/${product}_${kind}.jpg`,
  body,
  cta: { text: cta, url },
});

const TEMPLATES = [
  // ── Meta Ads (the mobile app) ──────────────────────────────────────────────
  T("meta_ads", "checkout",
    "Hi {{1}}, your ad booking on MarketingKart.ai is not complete yet. ⏳\n\n" +
    "You were one step away from getting new customers from Facebook and Instagram.\n\n" +
    "✅ Pay by wallet, UPI, card or net banking\n" +
    "✅ Our team checks every ad before it goes live\n" +
    "✅ Leads come straight to your app\n\n" +
    "Open the app and finish your booking in under 2 minutes.",
    "Complete My Booking"),
  T("meta_ads", "day1",
    "Hi {{1}}, still thinking about getting more customers? 🤔\n\n" +
    "MarketingKart.ai runs Facebook and Instagram ads for your business:\n\n" +
    "✅ Leads on your WhatsApp or phone\n" +
    "✅ Plans from ₹1,499, ad spend and GST included\n" +
    "✅ An expert reviews every ad\n\n" +
    "Start your first ad today in a few taps.",
    "Start My First Ad"),
  T("meta_ads", "day3",
    "Hi {{1}}, local businesses use ads to get new enquiries every day. 📈\n\n" +
    "Your trial ad is still waiting for you:\n\n" +
    "🎯 Shown to people in your own city\n" +
    "📲 Every lead lands in your MarketingKart.ai app\n" +
    "💬 Our team helps you at every step\n\n" +
    "Trial ad at just ₹1,499, for the first 500 customers only.",
    "Claim My Trial Ad"),
  T("meta_ads", "crosssell",
    "Hi {{1}}, thank you for choosing MarketingKart.ai! 🙏\n\n" +
    "Want more customers to message you? Run Facebook and Instagram ads with us:\n\n" +
    "✅ Ads that bring chats straight to your WhatsApp\n" +
    "✅ Plans from ₹1,499, everything included\n" +
    "✅ Track every lead in one app\n\n" +
    "Try a trial ad today.",
    "Try a Trial Ad"),

  // ── WhatsApp Marketing (panel) ─────────────────────────────────────────────
  T("whatsapp", "checkout",
    "Hi {{1}}, your WhatsApp Marketing payment is not complete yet. ⏳\n\n" +
    "Finish it to start sending offers to all your customers:\n\n" +
    "✅ Official WhatsApp Business API\n" +
    "✅ Bulk campaigns with images and buttons\n" +
    "✅ Chatbot and a shared team inbox\n\n" +
    "Open the panel to complete your payment.",
    "Complete Payment", WHATSAPP_PANEL),
  T("whatsapp", "day1",
    "Hi {{1}}, have you sent your first WhatsApp campaign yet? 📢\n\n" +
    "Reach all your customers in one click:\n\n" +
    "✅ 7-day free trial plan\n" +
    "✅ Send offers, festival wishes and reminders\n" +
    "✅ See who read and who replied\n\n" +
    "Connect your number and start today.",
    "Start Free Trial", WHATSAPP_PANEL),
  T("whatsapp", "day3",
    "Hi {{1}}, let an AI agent answer your customers 24×7. 🤖\n\n" +
    "With MarketingKart.ai WhatsApp Marketing:\n\n" +
    "✅ AI agent replies even at night\n" +
    "✅ Auto replies for common questions\n" +
    "✅ Plans from ₹999 a month\n\n" +
    "Set it up in a few minutes.",
    "Set It Up Now", WHATSAPP_PANEL),
  T("whatsapp", "crosssell",
    "Hi {{1}}, thank you for choosing MarketingKart.ai! 🙏\n\n" +
    "Now follow up every lead on WhatsApp, automatically:\n\n" +
    "✅ Bulk offers to all your customers\n" +
    "✅ AI agent that replies 24×7\n" +
    "✅ 7-day free trial plan\n\n" +
    "Start WhatsApp Marketing today.",
    "Try It Free", WHATSAPP_PANEL),

  // ── AI Video (in the app) ──────────────────────────────────────────────────
  T("ai_video", "checkout",
    "Hi {{1}}, your AI Video payment is not complete, so your credits are not added yet. ⏳\n\n" +
    "Finish it in the app to start making videos:\n\n" +
    "✅ Talking avatar videos from any script\n" +
    "✅ Your own photo and voice\n" +
    "✅ Hindi, English and more\n\n" +
    "Open AI Video to complete your payment.",
    "Complete Payment"),
  T("ai_video", "day1",
    "Hi {{1}}, your first AI video is just a script away. 🎬\n\n" +
    "✅ Type a script, get a talking video\n" +
    "✅ No camera, no studio, no editing\n" +
    "✅ Credit packs from ₹600\n\n" +
    "Create your first video in the MarketingKart.ai app today.",
    "Create My Video"),
  T("ai_video", "day3",
    "Hi {{1}}, a short video tells your offer faster than a photo. 📱\n\n" +
    "Make promo videos for your business with AI:\n\n" +
    "✅ An avatar made from your own photo\n" +
    "✅ Your own cloned voice\n" +
    "✅ Ready in minutes\n\n" +
    "Try AI Video in the MarketingKart.ai app.",
    "Try AI Video"),
  T("ai_video", "crosssell",
    "Hi {{1}}, thank you for choosing MarketingKart.ai! 🙏\n\n" +
    "Turn your offers into talking videos with AI:\n\n" +
    "✅ Avatar from your photo, in your own voice\n" +
    "✅ Made for ads, reels and WhatsApp status\n" +
    "✅ Credit packs from ₹600\n\n" +
    "Create your first AI video today.",
    "Create a Video"),

  // ── Google Ads (enquiry form) ──────────────────────────────────────────────
  T("google_ads", "checkout",
    "Hi {{1}}, thank you for your interest in Google Ads with MarketingKart.ai! 🙌\n\n" +
    "Our Google Ads expert will contact you soon to plan your campaign:\n\n" +
    "✅ Show up when people search for your service\n" +
    "✅ Pay for real clicks, not for views\n" +
    "✅ A dedicated expert manages your ads\n\n" +
    "Meanwhile, explore MarketingKart.ai in the app.",
    "Explore the App"),
  T("google_ads", "day1",
    "Hi {{1}}, are you still planning to grow with Google Ads? 🔍\n\n" +
    "People search for your service on Google every day. Be the business they find first:\n\n" +
    "✅ Ads on Google search results\n" +
    "✅ Calls and enquiries from people ready to buy\n" +
    "✅ Expert setup and management\n\n" +
    "Reply or call us to plan your campaign.",
    "Open MarketingKart"),
  T("google_ads", "crosssell",
    "Hi {{1}}, thank you for choosing MarketingKart.ai! 🙏\n\n" +
    "Reach customers when they are searching on Google too:\n\n" +
    "✅ Ads on Google search results\n" +
    "✅ Calls and enquiries from people ready to buy\n" +
    "✅ Managed by our Google Ads experts\n\n" +
    "Tell us about your business and we will plan it for you.",
    "Plan My Google Ads"),
];

const BY_NAME = Object.fromEntries(TEMPLATES.map((t) => [t.name, t]));
const find = (product, kind) => BY_NAME[`mk_${product}_${kind}`] || null;

// What to offer someone after they buy, in order (first after the cross-sell delay, then a week
// apart). Google Ads is sold through a call, so an enquiry leads to the app.
const CROSS_SELL = {
  meta_ads: ["whatsapp", "ai_video", "google_ads"],
  whatsapp: ["meta_ads", "ai_video"],
  ai_video: ["meta_ads", "whatsapp"],
  google_ads: ["meta_ads"],
};

/** The Meta components to create a template (header sample is uploaded at submit). */
function templateComponents(template, { imageUrl, callNumber }) {
  const buttons = [{ type: "URL", text: template.cta.text, url: template.cta.url }];
  if (callNumber) buttons.push({ type: "PHONE_NUMBER", text: "Call Us", phone_number: callNumber });
  else buttons.push({ type: "QUICK_REPLY", text: "Talk to an Expert" });
  // Meta wants quick replies after call-to-action buttons. "Stop Offers" lets people opt out.
  buttons.push({ type: "QUICK_REPLY", text: STOP_TEXT });
  return [
    { type: "HEADER", format: "IMAGE", example: { header_handle: [imageUrl] } },
    { type: "BODY", text: template.body, example: { body_text: [["Rahul"]] } },
    { type: "FOOTER", text: FOOTER },
    { type: "BUTTONS", buttons },
  ];
}

/** What a send fills in: the header image and the first name. */
function sendComponents(imageUrl, name) {
  const first = String(name || "").trim().split(/\s+/)[0];
  const safe = first && !/^(user|unknown)\b/i.test(first) && first.length <= 30 && !/^\d+$/.test(first) ? first : "there";
  return [
    { type: "header", parameters: [{ type: "image", image: { link: imageUrl } }] },
    { type: "body", parameters: [{ type: "text", text: safe }] },
  ];
}

module.exports = { TEMPLATES, BY_NAME, CROSS_SELL, find, templateComponents, sendComponents, LANGUAGE, FOOTER, STOP_TEXT, PLAY_STORE, WHATSAPP_PANEL };
