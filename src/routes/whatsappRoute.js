const express = require("express");
const router = express.Router();
const templateController = require("../controllers/whatsappTemplateController");
const campaignController = require("../controllers/whatsappCampaignController");
const webhookController = require("../controllers/webhookController");
const accountController = require("../controllers/whatsappAccountController");
const metaOAuthController = require("../controllers/metaOAuthController");
const flowController = require("../controllers/whatsappFlowController");
const { authUser, isAdmin } = require("../middlewares/authMidd");
const { uploadExcel, uploadWhatsAppMedia } = require("../middlewares/multer");

// ─── Webhook (no auth — Meta calls this directly) ──────────────────────────
router.get("/whatsapp/webhook", webhookController.getWhatsAppWebhook);
router.post("/whatsapp/webhook", require("../services/whatsappCoexistenceService").capture, webhookController.postWhatsAppWebhook);
router.get("/whatsapp/debug-logs", authUser, isAdmin, webhookController.getDebugLogs);

// ─── Stats & Account (mobile dashboard) ─────────────────────────────────────
router.get("/whatsapp/stats", authUser, campaignController.getWhatsAppStats);
router.post("/whatsapp/account/connect", authUser, isAdmin, accountController.connectAccount);
router.post("/whatsapp/account/connect-facebook", authUser, (_req, res) => res.status(410).json({success:false,message:'Update MarketingKart and use Connect WhatsApp to select your own business number.'}));
router.get("/whatsapp/account", authUser, accountController.getAccountDetails);
// "Pay Meta directly" (CUSTOMER) means MarketingKart charges nothing per message, so only an
// admin may switch an account to it; anyone may go back to wallet billing (PLATFORM).
router.put("/whatsapp/account/billing-mode", authUser, (req, res, next) => {
  // Same test the controller uses: only the exact value "CUSTOMER" switches to Meta billing.
  if (req.user?.userType !== "ADMIN" && req.body?.billingMode === "CUSTOMER") {
    return res.status(403).json({ success: false, message: "Contact MarketingKart support to bill messages to your own Meta account." });
  }
  return next();
}, accountController.setBillingMode);
router.post("/whatsapp/account/disconnect", authUser, accountController.disconnectAccount);

// ─── Meta OAuth / Embedded Signup Flow ──────────────────────────────────────
router.get("/whatsapp/meta/start", authUser, metaOAuthController.startOAuth);
router.get("/whatsapp/meta/signup", metaOAuthController.signupPage);
router.post("/whatsapp/meta/complete", metaOAuthController.completeSignup);
router.get("/whatsapp/meta/callback", metaOAuthController.handleCallback);
router.get("/whatsapp/meta/status", authUser, metaOAuthController.checkStatus);
// Facebook SDK login for people who already have a WhatsApp Business API number
router.post("/whatsapp/meta/sdk/discover", authUser, metaOAuthController.sdkDiscover);
router.post("/whatsapp/meta/sdk/connect", authUser, metaOAuthController.sdkConnect);
router.post("/whatsapp/meta/sdk/allow-events", authUser, metaOAuthController.sdkAllowEvents);

// ─── Templates ──────────────────────────────────────────────────────────────
router.post("/whatsapp/templates/sync", authUser, templateController.syncTemplates);
router.post("/whatsapp/templates/ai-generate", authUser, templateController.aiGenerateTemplate);
router.post("/whatsapp/templates", authUser, lockNewTemplateFields, templateController.createTemplate);
router.get("/whatsapp/templates", authUser, templateController.getAllTemplates);
router.get("/whatsapp/templates/:templateId", authUser, templateController.getTemplateById);
// Status, category and Meta ids come from Meta (template sync), never from the customer: billing
// is priced by category, and status decides what may be sent. What Meta approved (name, language,
// content) cannot change either: a customer may only set the sample media an approved template
// sends with.
const TEMPLATE_EDITABLE_FIELDS = ["headerMediaUrl"];
function lockTemplateFields(req, _res, next) {
  if (req.user?.userType !== "ADMIN" && req.body && typeof req.body === "object") {
    for (const k of Object.keys(req.body)) if (!TEMPLATE_EDITABLE_FIELDS.includes(k)) delete req.body[k];
  }
  next();
}
// A new template starts PENDING with Meta; the request never sets its status or ids.
const NEW_TEMPLATE_LOCKED_FIELDS = ["status", "metaTemplateId", "wabaId", "phoneNumberId", "createdBy", "disable", "deskReview", "rejectedReason", "qualityScore", "quality", "_id"];
function lockNewTemplateFields(req, _res, next) {
  if (req.user?.userType !== "ADMIN" && req.body && typeof req.body === "object") {
    for (const k of NEW_TEMPLATE_LOCKED_FIELDS) delete req.body[k];
  }
  next();
}
router.put("/whatsapp/templates/:templateId", authUser, lockTemplateFields, templateController.updateTemplate);
router.delete("/whatsapp/templates/:templateId", authUser, templateController.deleteTemplate);
router.post("/whatsapp/templates/upload-media", authUser, uploadWhatsAppMedia.single("media"), templateController.uploadMedia);

// ─── Campaigns ──────────────────────────────────────────────────────────────
// POST /whatsapp/send-campaign → alias used by mobile RTK Query
router.post(
  "/whatsapp/send-campaign",
  authUser,
  uploadExcel.single("contacts"),
  campaignController.createCampaign
);
router.post(
  "/whatsapp/campaigns",
  authUser,
  uploadExcel.single("contacts"),
  campaignController.createCampaign
);
router.post("/whatsapp/campaigns/ai-fill", authUser, campaignController.aiFillCampaign);
// Reads the numbers out of an Excel / CSV file for the app's campaign builder. Sends nothing.
router.post("/whatsapp/campaigns/parse-contacts", authUser, uploadExcel.single("contacts"), campaignController.parseContacts);
router.get("/whatsapp/campaigns/quote", authUser, campaignController.quoteCampaign);
router.get("/whatsapp/campaigns", authUser, campaignController.getAllCampaigns);
router.get("/whatsapp/campaigns/:campaignId", authUser, campaignController.getCampaignById);
router.get("/whatsapp/campaigns/:campaignId/segments", authUser, campaignController.getCampaignSegments);
router.post("/whatsapp/campaigns/:campaignId/retarget", authUser, campaignController.retargetAudience);
router.put("/whatsapp/campaigns/:campaignId/pause", authUser, campaignController.pauseCampaign);
router.put("/whatsapp/campaigns/:campaignId/resume", authUser, campaignController.resumeCampaign);
router.delete("/whatsapp/campaigns/:campaignId", authUser, campaignController.deleteCampaign);

// ─── Report ─────────────────────────────────────────────────────────────────
router.get("/whatsapp/report", authUser, campaignController.getCampaignReport);

// ─── Flows (WhatsApp forms) ─────────────────────────────────────────────────
router.get("/whatsapp/flows/starters", authUser, flowController.listStarters);
router.post("/whatsapp/flows/sync", authUser, flowController.syncFlows);
router.get("/whatsapp/flows", authUser, flowController.listFlows);
router.post("/whatsapp/flows", authUser, flowController.createFlow);
router.get("/whatsapp/flows/:flowId", authUser, flowController.getFlow);
router.put("/whatsapp/flows/:flowId", authUser, flowController.updateFlow);
router.delete("/whatsapp/flows/:flowId", authUser, flowController.deleteFlow);
router.post("/whatsapp/flows/:flowId/publish", authUser, flowController.publishFlow);
router.post("/whatsapp/flows/:flowId/deprecate", authUser, flowController.deprecateFlow);
router.get("/whatsapp/flows/:flowId/preview", authUser, flowController.previewFlow);
router.post("/whatsapp/flows/:flowId/send", authUser, flowController.sendFlow);
router.get("/whatsapp/flows/:flowId/responses", authUser, flowController.listResponses);

module.exports = router;
