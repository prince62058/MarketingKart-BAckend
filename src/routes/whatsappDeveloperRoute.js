const express = require("express");
const { authUser } = require("../middlewares/authMidd");
const { staffPermission } = require("../middlewares/adminPermission");
// An admin account acting here (another customer's keys, packages, invoices) needs WA_ADMIN and an
// active staff record; customers pass straight through to their own line.
const staff = staffPermission("WA_ADMIN");
const ctrl = require("../controllers/whatsappDeveloperController");

const router = express.Router();

router.get("/whatsapp/developer/desk", authUser, staff, ctrl.desk);
router.get("/whatsapp/developer/calls", authUser, staff, ctrl.calls);
router.get("/whatsapp/developer/directory", authUser, staff, ctrl.directory);
router.get("/whatsapp/developer/overview", authUser, staff, ctrl.overview);
router.get("/whatsapp/developer/keys", authUser, staff, ctrl.listKeys);
router.post("/whatsapp/developer/keys", authUser, staff, ctrl.createKey);
router.post("/whatsapp/developer/keys/:keyId/revoke", authUser, staff, ctrl.revokeKey);
router.post("/whatsapp/developer/keys/:keyId/regenerate", authUser, staff, ctrl.regenerateKey);
router.get("/whatsapp/developer/webhook", authUser, staff, ctrl.getWebhook);
router.put("/whatsapp/developer/webhook", authUser, staff, ctrl.saveWebhook);
router.post("/whatsapp/developer/webhook/rotate", authUser, staff, ctrl.rotateWebhook);

router.put("/whatsapp/developer/contracts/:userId", authUser, staff, ctrl.saveContract);

router.route("/whatsapp/developer/bot-profile").get(authUser, staff, ctrl.botProfile).put(authUser, staff, ctrl.botProfile);

router.get("/whatsapp/developer/invoices", authUser, staff, ctrl.invoices);
router.route("/whatsapp/developer/customers/:userId/invoices").get(authUser,staff,ctrl.invoices).post(authUser,staff,ctrl.invoices);
router.post("/whatsapp/developer/invoices/:id/checkout",authUser,staff,ctrl.checkoutInvoice);

router.post("/whatsapp/developer/payment-events",async (req,res) => {
  try {
    await require("../services/developerInvoices").receivePayment(req.rawBody,req.get("x-razorpay-signature"),req.body);
    return res.sendStatus(204);
  } catch(error) { return res.status(error.status || 500).json({success:false,message:"Payment event could not be accepted"}); }
});

const templates = require("../controllers/whatsappTemplateController");
router.get("/whatsapp/developer/template-reviews", authUser, staff, templates.listReviews);
router.post("/whatsapp/developer/template-reviews/:templateId/release", authUser, staff, templates.releaseTemplate);
router.post("/whatsapp/developer/template-reviews/:templateId/hold", authUser, staff, templates.holdTemplate);
router.get("/whatsapp/developer/customers",authUser,staff,ctrl.customers);
router.post("/whatsapp/developer/customer-lookup",authUser,staff,ctrl.customers);

router.post("/whatsapp/developer/send",authUser,staff,ctrl.panelSend);

module.exports = router;
