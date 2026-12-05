const express = require("express");
const controller = require("../controllers/adContentController");
const { authUser } = require("../middlewares/authMidd");
const asyncHandler = require("../utils/asyncHandler");
const { requireCampaignAccess } = require("../middlewares/businessAccessMidd");
const adsAgent = require("../modules/adsAgent/adsAgent.controller");

const router = express.Router();

// Writes the campaign name, headline, primary text and caption for the Create Ad screen.
router.post("/adContent/generate", asyncHandler(authUser), asyncHandler(controller.generate));

// Ads Agent (app only): a brief, website or photos become a full Create Ad draft; nothing is created or paid here.
router.post("/adsAgent/draft", asyncHandler(authUser), asyncHandler(adsAgent.draft));
// AI review of a running ad from its Meta numbers. Only someone who can see the ad may ask.
router.post("/adsAgent/review", asyncHandler(authUser), requireCampaignAccess("body", "internalCampaignId"), asyncHandler(adsAgent.review));

module.exports = router;
