const express = require("express");
const {
  createGoogleAdsInquiry,
  getAllGoogleAdsInquiries,
  updateGoogleAdsInquiryStatus,
  deleteGoogleAdsInquiry,
} = require("../controllers/googleAdsInquiryController");

const { adminOnly } = require("../middlewares/authMidd");
const { requirePermission } = require("../middlewares/adminPermission");

const router = express.Router();

// Public / User inquiry submission
router.post("/googleAdsInquiry", require("../middlewares/rateLimit").limits.publicForm, require("../middlewares/authMidd").optionalAuth, createGoogleAdsInquiry);
router.post("/createGoogleAdsInquiry", require("../middlewares/rateLimit").limits.publicForm, require("../middlewares/authMidd").optionalAuth, createGoogleAdsInquiry);

// Admin listing and management: staff need the Google Ads Inquiries permission.
const manageInquiries = [adminOnly, requirePermission("GOOGLE_ADS_INQUIRIES")];
router.get("/getAllGoogleAdsInquiry", manageInquiries, getAllGoogleAdsInquiries);
router.get("/googleAdsInquiries", manageInquiries, getAllGoogleAdsInquiries);
router.put("/updateGoogleAdsInquiry/:id", manageInquiries, updateGoogleAdsInquiryStatus);
router.delete("/deleteGoogleAdsInquiry/:id", manageInquiries, deleteGoogleAdsInquiry);

module.exports = router;
