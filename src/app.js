const express = require("express");
const userRoutes = require("./routes/userRoute");
const advertisementRoutes = require("./routes/advertisementRoutes");
const businessCategoryRoute = require("./routes/businessCategoryRoute");
const businessRoute = require("./routes/businessRoute");
const cityRoute = require("./routes/cityRoute");
const countryRoute = require("./routes/countryRoute");
const planRoute = require("./routes/planRoute");
const adBudgetRoute = require("./routes/adBudgetRoute");
const adContentRoute = require("./routes/adContentRoute");
const adminPaymentsRoute = require("./routes/adminPaymentsRoute");
const stateRoute = require("./routes/stateRoute");
const campiagnRoute = require("./routes/externalCampignRoute");
const adsDetailsRoute = require("./routes/adsDetailsRoute");
const offeringsRoute = require("./routes/offeringsRoute");
const aiImagePlan = require("./routes/aiImagePlanRoute");
const internalCampaignRoute = require("./routes/internalCampiagnRoute");
const webhookRoute = require("./routes/webhookRoute");
const leadHistoryRoute = require("./routes/leadHistoryChangeRoute");
// const userRoleRoute = require('./routes/permissionRoute')
const ImageBusinessRoute = require("./routes/ImageBusinessRoute");
const imageCategoryRoute = require("./routes/imageCategoryRoute");
const faqRoute = require("./routes/faqRoute");
const videoYoutubeRoute = require("./routes/videoYoutubeRoute");
const companyRoute = require("./routes/companyRoute");
const videoRoute = require("./routes/videoRoute");
// PhonePe was never used by the apps; its routes stay unmounted.
// const phonePayRoute = require("./routes/phonePayRoute");
const adminDashboard = require("./routes/adminDashboard");
const recentAdsDesignRoute = require("./routes/recentAdsDesignsRoute");
const notificationRoute = require("./routes/notificationRoute");
const homePageRoute = require("./routes/homePageRoute");
const contactUsRoute = require("./routes/contactUsRoute");
const callRequestRoute = require("./routes/callRequestRoute");
const invoiceRoute = require("./routes/invoiceRoute");
const transtionRoute = require("./routes/transtionRoute");
const { manageCampaigns } = require("./controllers/adsRunChecking");
const AdsChecking = require("./controllers/AdsChecking");
const packageRoute = require("./routes/packageRoute");
const GstOfUserRoute = require("./routes/GstOfUserRoute");
const manageCampaign = require("./controllers/LeadData");
const fowllowUpController = require("./controllers/fowllowUpController");
const userRoleRoute = require("./routes/userRoleRoute");
const rolePermissionRoute = require("./routes/rolePermissionRoute");
const simplevideoRoute = require("./routes/simplevideoRoute");
const ugcVideoRoute = require("./routes/ugcVideoRoute");
const vioceOverVideoRoute = require("./routes/vioceOverVideoRoute");
const orderHistoryRoute = require("./routes/orderHistoryRoute");
const staffRoute = require("./routes/staffRoute");
const teamMemberRoute = require("./routes/teamMemberRoute");
const subscriptionRoute = require("./routes/subscriptionRoute");
const maintenanceCheck = require("./middlewares/maintenanceCheck");
const cors = require("cors"); // Import cors
// const internalCampaignRoute = require('./routes/internalCampiagnRoute')

const errorMiddleware = require("./middlewares/errorMiddleware");

const app = express();
const security = require("./middlewares/security");

// Behind the hosting proxy: req.ip / req.secure come from X-Forwarded-* (needed for rate limits).
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(security.securityHeaders);
// CORS: every origin unless CORS_ORIGINS lists the allowed sites.
app.use(security.corsPolicy());
app.use(security.globalLimit);

// Middleware for parsing JSON bodies
// `verify` stashes the raw request bytes on req.rawBody so webhook handlers
// (e.g. the WhatsApp webhook) can check Meta's X-Hub-Signature-256 HMAC,
// which has to be computed over the exact bytes Meta sent, not the re-serialized object.
// Coexistence history arrives in batches; keep other JSON endpoints at their default limit.
app.use('/api/whatsapp/webhook', express.json({limit:'8mb', verify:(req,_res,buf)=>{req.rawBody=buf;}}));
// Contact imports send up to 5,000 rows per request.
app.use('/api/whatsapp/contacts/import', express.json({limit:'5mb'}));
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  },
}));
app.use((req, res, next) => {
  // Never log OAuth codes, bearer tokens, OTPs, or customer message bodies.
  console.log(`${req.method} ${req.path}`);
  next();
});
app.use(express.urlencoded({ extended: true }));
app.use(security.sanitizeInput);

// Only the public images folder is served. Exports and anything else in public/ stay private.
app.use("/images", express.static("public/images"));

const { getLandingHtml } = require("./views/landingPage");
const {
  getDataDeletionInstructionsHtml,
  getDataDeletionStatusHtml,
  getPrivacyPolicyHtml,
  getTermsOfServiceHtml,
} = require("./views/legalPages");
const { handleMetaDataDeletion } = require("./controllers/metaDataDeletionController");

// ── Public Legal & Meta Compliance Routes ──────────────────────────────────
app.get(["/privacy-policy", "/privacy", "/api/privacy-policy", "/api/privacy"], (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(getPrivacyPolicyHtml());
});

app.get(["/terms-of-service", "/terms", "/api/terms-of-service", "/api/terms"], (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(getTermsOfServiceHtml());
});

app.get(
  [
    "/data-deletion",
    "/data-deletion-instructions",
    "/deletion",
    "/api/data-deletion",
    "/api/data-deletion-instructions",
    "/api/deletion",
  ],
  (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(getDataDeletionInstructionsHtml());
  }
);

app.get(["/data-deletion-status", "/api/data-deletion-status"], (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(getDataDeletionStatusHtml(req.query.id));
});

// Meta Data Deletion Callback (POST)
app.post(
  ["/data-deletion", "/api/meta/data-deletion", "/api/webhook/facebook/data-deletion"],
  handleMetaDataDeletion
);

// Readiness for load balancers: 503 when MongoDB or Redis is unreachable ("/" and "/health" only prove the process is up).
app.get("/healthz", require("./utils/readiness").readinessHandler());

app.get(["/", "/health"], (req, res) => {
  // If client specifically requests JSON via format param or pure JSON header without HTML accept
  const wantsJson = req.query.format === "json" || 
                    (req.headers.accept && req.headers.accept.includes("application/json") && !req.headers.accept.includes("text/html"));
  
  if (wantsJson) {
    return res.json({
      status: "ok",
      message: "MarketingKart API Gateway is operational",
      version: "1.0.0",
      environment: process.env.NODE_ENV || "production",
      timestamp: new Date().toISOString()
    });
  }

  // Otherwise send the modern landing dashboard HTML
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(getLandingHtml());
});

// Maintenance middleware (handles skipping internally)
app.use(maintenanceCheck);

// Routes

app.use("/api", userRoutes);
app.use("/api", invoiceRoute);
app.use("/api", advertisementRoutes);
app.use("/api", businessCategoryRoute);
app.use("/api", businessRoute);
app.use("/api", cityRoute);
app.use("/api", countryRoute);
app.use("/api", planRoute);
app.use("/api", adBudgetRoute);
app.use("/api", adContentRoute);
app.use("/api", adminPaymentsRoute);
app.use("/api", stateRoute);
app.use("/api", campiagnRoute);
app.use("/api", adsDetailsRoute);
app.use("/api", offeringsRoute);
app.use("/api", aiImagePlan);
app.use("/api", internalCampaignRoute);
app.use("/api", webhookRoute);
app.use("/api", leadHistoryRoute);
// app.use('/api', userRoleRoute)
app.use("/api", ImageBusinessRoute);
app.use("/api", imageCategoryRoute);
app.use("/api", faqRoute);
app.use("/api", companyRoute);
app.use("/api", require("./routes/moduleFlagsRoute"));
app.use("/api", videoRoute);
// app.use("/api", phonePayRoute);
app.use("/api", adminDashboard);
app.use("/api", notificationRoute);
app.use("/api", homePageRoute);
app.use("/api", contactUsRoute);
app.use("/api", callRequestRoute);
app.use("/api", require("./routes/googleAdsInquiryRoute"));
app.use("/api", transtionRoute);
app.use("/api", packageRoute);
app.use("/api", GstOfUserRoute);
app.use("/api", userRoleRoute);
app.use("/api", rolePermissionRoute);
app.use("/api", vioceOverVideoRoute);
app.use("/api", ugcVideoRoute);
app.use("/api", require("./routes/reelSampleRoute"));
app.use("/api", require("./routes/reelContentRoute"));
app.use("/api", simplevideoRoute);
app.use("/api", orderHistoryRoute);
app.use("/api", videoYoutubeRoute);
// Error handling middleware
app.use("/api", recentAdsDesignRoute);
app.use("/api", teamMemberRoute);
app.use("/api", subscriptionRoute);
app.use("/api", require("./modules/aiVideo/aiVideo.routes"));
app.use("/api", require("./modules/aiVideo/aiVideo.admin.routes"));
// Public landing page content and its admin editor ("Landing Page").
app.use("/api", require("./routes/landingPageRoute"));
// Company WhatsApp welcome + follow-ups (admin page "WhatsApp Follow-ups").
app.use("/api", require("./routes/whatsappNudgeAdminRoute"));
app.use("/api/staff", staffRoute);

// Super-admin controls: suspended customers and switched-off features are refused here,
// before any WhatsApp panel route runs. The admin pages and the panel's settings feed follow.
app.use("/api", require("./services/whatsappControls").guard);
app.use("/api", require("./modules/waAdmin/waAdmin.routes"));
app.use("/api", require("./modules/waAdmin/waNotifications").router);
app.use("/api", require("./routes/whatsappRoute"));
app.use("/api", require("./routes/rcsRoute"));
app.use("/api/premium-plan", require("./routes/premiumPlanRoute"));
app.use("/api", require("./routes/pageLinkOAuthRoute"));
app.use("/api", require("./routes/whatsappWalletRoute"));
app.use("/api", require("./routes/whatsappAccountMenuRoute"));
app.use("/api", require("./routes/whatsappPanelBrandRoute"));
app.use("/api", require("./routes/whatsappContactRoute"));
app.use("/api", require("./routes/whatsappBusinessProfileRoute"));
app.use("/api", require("./routes/whatsappLinkRoute"));
app.use("/api", require("./routes/whatsappAutomationRoute"));
app.use("/api", require("./routes/whatsappScheduleRoute"));
app.use("/api", require("./routes/whatsappOptRoute"));
app.use("/api", require("./routes/whatsappIntegrationRoute").settings);
app.use("/api", require("./routes/whatsappSupportRoute"));
app.use("/api/whatsapp/chat", require("./routes/whatsappChatRoute"));
app.use("/api/v1/google-sheets", require("./routes/whatsappIntegrationRoute").sheets);
app.use("/api/v1", require("./routes/whatsappPublicApiRoute"));
app.use("/api", require("./routes/whatsappDeveloperRoute"));
app.use(errorMiddleware);
module.exports = app;
