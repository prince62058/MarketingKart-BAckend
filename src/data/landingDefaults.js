// What the public landing page (marketingkart.in) shows until an admin changes it on the admin
// "Landing Page" screen. The admin's saved copy replaces a section field by field; anything it
// leaves out falls back to these. Prices are the live plans at the time of writing (Dec 2026).
//
// This object is also the shape the admin may save: keys not in here are dropped, strings are cut
// to length, and array items follow ITEM_SHAPES (or the first default item).
const PLAY_STORE = "https://play.google.com/store/apps/details?id=com.marketingkart.app";
const WHATSAPP_PANEL = "https://whatsapp.marketingkart.in";
const IMG = "/images/landing";
// Hero film: a peacock lands and opens its train. Hotlinked demo clip — upload your own on the admin
// "Landing Page" screen before launch (any MP4/WebM; set the reveal seconds to match it).
const HERO_VIDEO = "https://thinkingods.com/demos/peacock-hero/hero.mp4";

const DEFAULTS = {
  seo: {
    title: "MarketingKart.ai — AI-Powered Marketing Platform for Indian Businesses",
    description:
      "Run Facebook & Instagram ads, WhatsApp marketing, AI avatar videos, Google Ads and RCS messages from one app. Plans from ₹999, first ad from ₹1,499.",
    ogImage: `${IMG}/og.jpg`,
  },
  sections: {
    orbit: true,
    services: true,
    story: true,
    showcase: true,
    pricing: true,
    testimonials: true,
    faq: true,
    contact: true,
  },
  nav: {
    links: [
      { label: "Services", url: "#services" },
      { label: "How it works", url: "#how" },
      { label: "Pricing", url: "#pricing" },
      { label: "FAQ", url: "#faq" },
      { label: "Contact", url: "#contact" },
    ],
    ctaLabel: "Get the App",
    ctaUrl: PLAY_STORE,
  },
  hero: {
    eyebrow: "AI-Powered Marketing Platform",
    title: "Grow your business",
    highlight: "in full colour.",
    subtitle:
      "MarketingKart.ai runs your Facebook & Instagram ads, WhatsApp campaigns, AI avatar videos, Google Ads and RCS messages — planned by AI, reviewed by experts, tracked in one app.",
    primaryLabel: "Download the App",
    primaryUrl: PLAY_STORE,
    secondaryLabel: "Talk to an Expert",
    secondaryUrl: "#contact",
    note: "Trusted setup by our marketing team · No marketing skills needed",
    audiencePrefix: "Built for",
    audiences: ["boutiques", "restaurants", "clinics", "coaching centres", "real estate", "salons", "local stores"],
    // The film behind the hero and the giant word the bird appears in front of.
    bigWord: "MARKETINGKART",
    videoUrl: HERO_VIDEO,
    // Seconds into the film: the text appears at revealAt, the giant word fades at fanOpenAt.
    revealAt: 6,
    fanOpenAt: 7,
  },
  // The 3D section under the hero: five channels orbiting one AI core, with the numbers beside it.
  orbit: {
    eyebrow: "One app, five channels",
    title: "Your whole marketing, in one orbit",
    subtitle:
      "Ads, WhatsApp, AI video, Google and RCS all move around one AI core — so every lead, chat and rupee shows up in the same place.",
  },
  stats: [
    { value: "5", label: "Marketing channels in one app" },
    { value: "₹1,499", label: "First ad, ad spend + GST included" },
    { value: "24×7", label: "AI agent replies on WhatsApp" },
    { value: "7 days", label: "Free WhatsApp Marketing trial" },
  ],
  servicesIntro: {
    eyebrow: "What we do",
    title: "Every channel your customers use, run from one app",
    subtitle: "Pick a service, set a budget — our AI builds it and our experts check it before it goes live.",
  },
  services: [
    {
      key: "meta_ads",
      title: "Meta Ads",
      tagline: "Facebook & Instagram ads that bring leads",
      description: "Pick a goal and a budget. We design the creative, target your city and launch on Facebook and Instagram. Every lead lands in your app.",
      points: ["Plans from ₹1,499, ad spend + GST included", "Creative designed for you", "Leads on WhatsApp or call"],
      priceLabel: "From ₹1,499",
      ctaLabel: "Start my first ad",
      ctaUrl: PLAY_STORE,
      image: `${IMG}/service-meta-ads.jpg`,
      colorFrom: "#1d4ed8",
      colorTo: "#7c3aed",
    },
    {
      key: "whatsapp",
      title: "WhatsApp Marketing",
      tagline: "Official WhatsApp Business API",
      description: "Send offers to all your customers in one click, reply with a 24×7 AI agent and share one inbox with your team.",
      points: ["Bulk campaigns with images and buttons", "Chatbot, Flows and AI agent", "7-day free trial, plans from ₹999/month"],
      priceLabel: "From ₹999/mo",
      ctaLabel: "Open WhatsApp Panel",
      ctaUrl: WHATSAPP_PANEL,
      image: `${IMG}/service-whatsapp.jpg`,
      colorFrom: "#059669",
      colorTo: "#0d9488",
    },
    {
      key: "ai_video",
      title: "AI Video",
      tagline: "Talking avatar videos from a script",
      description: "Type a script and get a video with an avatar made from your photo, in your own cloned voice — in Hindi, English and more.",
      points: ["Avatar from your photo", "Clone your own voice", "Packs from ₹600"],
      priceLabel: "From ₹600",
      ctaLabel: "Create my video",
      ctaUrl: PLAY_STORE,
      image: `${IMG}/service-ai-video.jpg`,
      colorFrom: "#ea580c",
      colorTo: "#db2777",
    },
    {
      key: "google_ads",
      title: "Google Ads",
      tagline: "Be found first when customers search",
      description: "Show up on Google search when people near you are ready to buy. A dedicated expert plans and manages your campaign.",
      points: ["Ads on Google search results", "Calls from ready buyers", "Managed by our experts"],
      priceLabel: "Expert-managed",
      ctaLabel: "Plan my campaign",
      ctaUrl: "#contact",
      image: `${IMG}/service-google-ads.jpg`,
      colorFrom: "#0284c7",
      colorTo: "#16a34a",
    },
    {
      key: "rcs",
      title: "RCS Messaging",
      tagline: "Rich messages in the SMS inbox",
      description: "Branded messages with images, carousels and buttons in your customers' default messages app — no app install needed.",
      points: ["Verified sender with your logo", "Images, carousels and buttons", "Delivery and read reports"],
      priceLabel: "Business plans",
      ctaLabel: "Talk to us",
      ctaUrl: "#contact",
      image: `${IMG}/service-rcs.jpg`,
      colorFrom: "#4f46e5",
      colorTo: "#0891b2",
    },
  ],
  story: {
    eyebrow: "How it works",
    title: "From sign-in to your first lead in four steps",
    steps: [
      { title: "Sign in with your number", text: "Download the MarketingKart.ai app and sign in with your mobile number. No forms, no agency calls.", image: `${IMG}/step-1.jpg` },
      { title: "Choose a service and budget", text: "Pick ads, WhatsApp, AI video or Google — plans start at ₹999 and include everything up front.", image: `${IMG}/step-2.jpg` },
      { title: "AI plans, experts review", text: "Our AI writes the copy and builds the creative; a marketing expert checks every campaign before it goes live.", image: `${IMG}/step-3.jpg` },
      { title: "Leads arrive in your inbox", text: "Every lead, chat and call lands in one app, with reports that show exactly what your money did.", image: `${IMG}/step-4.jpg` },
    ],
  },
  showcase: {
    eyebrow: "Made with MarketingKart.ai",
    title: "Creatives, campaigns and videos — built for your business",
    subtitle: "A look at what our AI and our team make every day.",
    slides: [
      { title: "Facebook & Instagram Ads", subtitle: "Creatives that bring local leads", image: `${IMG}/showcase-1.jpg`, ratio: 0, url: "#services" },
      { title: "WhatsApp Campaigns", subtitle: "Offers with images and buttons", image: `${IMG}/showcase-2.jpg`, ratio: 0, url: "#services" },
      { title: "AI Avatar Videos", subtitle: "Your face, your voice, any script", image: `${IMG}/showcase-3.jpg`, ratio: 0, url: "#services" },
      { title: "Lead Inbox", subtitle: "Every enquiry in one place", image: `${IMG}/showcase-4.jpg`, ratio: 0, url: "#how" },
      { title: "Google Search Ads", subtitle: "Calls from ready buyers", image: `${IMG}/showcase-5.jpg`, ratio: 0, url: "#services" },
      { title: "Team Inbox", subtitle: "Reply together, never miss a chat", image: `${IMG}/showcase-6.jpg`, ratio: 0, url: "#services" },
      { title: "Campaign Reports", subtitle: "See what every rupee did", image: `${IMG}/showcase-7.jpg`, ratio: 0, url: "#pricing" },
      { title: "Festive Offers", subtitle: "Ready-made seasonal creatives", image: `${IMG}/showcase-8.jpg`, ratio: 0, url: "#contact" },
    ],
  },
  pricing: {
    eyebrow: "Simple pricing",
    title: "Start small. Grow when it works.",
    subtitle: "Prices include GST. No setup fees, no long contracts.",
    plans: [
      {
        name: "Trial Ad",
        price: "₹1,499",
        period: "3-day ad",
        description: "Your first Facebook & Instagram ad, designed and launched for you.",
        features: ["Ad spend, design and GST included", "Targeted to your city", "Leads straight to your app"],
        ctaLabel: "Start my ad",
        ctaUrl: PLAY_STORE,
        highlight: false,
      },
      {
        name: "WhatsApp Marketing",
        price: "₹999",
        period: "per month",
        description: "Official WhatsApp Business API with campaigns, chatbot and AI agent.",
        features: ["7-day free trial", "Bulk campaigns with images", "24×7 AI agent + team inbox"],
        ctaLabel: "Start free trial",
        ctaUrl: WHATSAPP_PANEL,
        highlight: true,
      },
      {
        name: "AI Video",
        price: "₹600",
        period: "100 credits",
        description: "Talking avatar videos from your photo and voice. One video is 30 credits.",
        features: ["Avatar from your photo", "Voice clone", "Hindi, English and more"],
        ctaLabel: "Create a video",
        ctaUrl: PLAY_STORE,
        highlight: false,
      },
    ],
  },
  testimonials: {
    eyebrow: "Customers",
    title: "What businesses say",
    items: [],
  },
  faq: {
    eyebrow: "FAQ",
    title: "Questions, answered",
    items: [
      { question: "Do I need marketing experience?", answer: "No. You pick a goal and a budget; our AI builds the campaign and an expert checks it before it goes live." },
      { question: "What does the ₹1,499 trial ad include?", answer: "A 3-day Facebook & Instagram ad with the creative, the ad spend and GST included. Leads arrive in your app." },
      { question: "Is WhatsApp Marketing the official API?", answer: "Yes. It runs on Meta's official WhatsApp Business API with your own verified number, and starts with a 7-day free trial." },
      { question: "Can I talk to a person?", answer: "Yes. Send the form below or call us — a marketing expert will help you choose the right plan." },
    ],
  },
  cta: {
    title: "Ready for more customers?",
    subtitle: "Download the app, sign in with your number and launch your first campaign today.",
    buttonLabel: "Get MarketingKart.ai",
    buttonUrl: PLAY_STORE,
  },
  contact: {
    eyebrow: "Contact",
    title: "Talk to a marketing expert",
    subtitle: "Tell us about your business. We call back within one working day.",
    buttonLabel: "Request a call back",
  },
  footer: {
    tagline: "AI-powered marketing for every business — ads, WhatsApp, video and search in one app.",
    links: [
      { label: "WhatsApp Panel", url: WHATSAPP_PANEL },
      { label: "Get the App", url: PLAY_STORE },
      { label: "Pricing", url: "#pricing" },
      { label: "Contact", url: "#contact" },
    ],
  },
};

// Shapes of list items whose default list may be empty.
const ITEM_SHAPES = {
  "testimonials.items": { quote: "", name: "", role: "", company: "", avatar: "" },
};

// Longest text allowed per key (others: 300).
const LONG_TEXT = new Set(["description", "subtitle", "text", "answer", "quote", "tagline", "note"]);
// Keys that hold a link or an image address.
const URL_KEYS = /(^url$|Url$|^image$|^ogImage$|^avatar$)/;
// Largest number allowed per key (others: 10, e.g. a slide's width ratio).
const NUMBER_MAX = { revealAt: 120, fanOpenAt: 120 };

module.exports = { DEFAULTS, ITEM_SHAPES, LONG_TEXT, URL_KEYS, NUMBER_MAX, PLAY_STORE, WHATSAPP_PANEL };
