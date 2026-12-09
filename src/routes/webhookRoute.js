const express = require("express");
const controller = require("../controllers/webhookController");

const asyncHandler = require("../utils/asyncHandler");
const { authUser, adminOnly } = require("../middlewares/authMidd");
const { requirePermission, staffPermission } = require("../middlewares/adminPermission");
const { requireBusinessAccess, requireLeadAccess } = require("../middlewares/businessAccessMidd");
const { upload } = require("../middlewares/multer");
const router = express.Router();

// The business and lead guards let every admin account through, and without a businessId the lead
// lists answer with every customer's leads. Customers pass this check and stay scoped by those guards;
// a staff account needs the LEAD permission (super admins have every permission).
const leadStaff = staffPermission("LEAD");

router.post(
  "/webhook/getWebhook",
  // asyncHandler(authUser),
  asyncHandler(controller.postWebhook)
);
router.post(
  "/user/uploadLeadDocument",
  asyncHandler(authUser),
  leadStaff,
  // Refuse before the file is stored when the lead id is in the query; the body form is checked after.
  (req, res, next) => (req.query.leadId ? requireLeadAccess("query", "leadId")(req, res, next) : next()),
  upload.single("document"),
  requireLeadAccess("body", "leadId"),
  asyncHandler(controller.uploadLeadDocument)
);

router.get(
  "/webhook/getWebhook",
  // asyncHandler(authUser),
  asyncHandler(controller.getWebhook)
);

router.get(
  "/getLeadOfYourBussinessByMemberId",
  asyncHandler(authUser),
  leadStaff,
  requireBusinessAccess("query", "businessId"),
  asyncHandler(controller.getLeadOfYourBussinessByMemberId)
);

router.get(
  "/getSingleLeadDetail",
  asyncHandler(authUser),
  leadStaff,
  requireLeadAccess("query", "leadId"),
  asyncHandler(controller.getSingleLeadDetail)
);
router.get(
  "/getAllLeadsByPagination",
  adminOnly,
  requirePermission("LEAD"),
  asyncHandler(controller.getAllLeadsByPagination)
);

router.get(
  "/getLeadOfYourBusinessByMemberIdExcel",
  asyncHandler(authUser),
  leadStaff,
  requireBusinessAccess("query", "businessId"),
  asyncHandler(controller.getLeadOfYourBusinessByMemberIdExcel)
);

// Customers pass through and the controller scopes them to their own businesses; a staff account
// reads every customer's leads here, so it needs the LEAD permission.
router.get(
  "/getAllLeadsByPaginationForAdmin",
  asyncHandler(authUser),
  leadStaff,
  asyncHandler(controller.getAllLeadsByPaginationForAdmin)
);

// Pull-to-refresh on the Leads tab: ask Meta for this business's Instant Form
// leads right now instead of waiting for the hourly catch-up.
router.get(
  "/leads/syncNow",
  asyncHandler(authUser),
  leadStaff,
  asyncHandler(controller.syncLeadsNow)
);
router.get(
  "/getLeadDetails",
  asyncHandler(authUser),
  leadStaff,
  requireLeadAccess("query", "leadId"),
  asyncHandler(controller.getLeadDetails)
);

router.put('/updateLeadDetails',
asyncHandler(authUser),
leadStaff,
requireLeadAccess("query", "leadId"),
asyncHandler(controller.updateLeadDetails)
)

router.put('/updateLeadSeenStatus',
  asyncHandler(authUser),
  leadStaff,
  requireLeadAccess("query", "leadId"),
  asyncHandler(controller.updateLeadSeenStatus)
)  

router.post('/bulkImportLeads',
  asyncHandler(authUser),
  leadStaff,
  requireBusinessAccess("body", "businessId"),
  asyncHandler(controller.bulkImportLeads)
)


module.exports = router;
