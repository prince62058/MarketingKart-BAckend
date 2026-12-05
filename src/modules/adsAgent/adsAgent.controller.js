// HTTP side of the Ads Agent (app only). POST /api/adsAgent/draft and POST /api/adsAgent/review.
const service = require("./adsAgent.service");
const { readWebsite } = require("./adsAgent.website");
const { findOwnedBusiness } = require("../../utils/ownedBusiness");
const { safeImageUrl } = require("../../services/adContentService");
const { getMetaSearchToken } = require("../../helpers/metaAccessToken");
const { searchAdInterests, searchAdLocations } = require("../../helpers/metaTargetingSearch");
const adBudgetSettings = require("../../services/adBudgetSettingsService");
const planModel = require("../../models/planModel");
const responseBuilder = require("../../utils/responseBuilder");
const { apiResponseStatusCode } = require("../../Message/defaultMessage");
const logger = require("../../utils/logger");

const refuse = (res, status, message) => res.status(status).json({ ...responseBuilder(apiResponseStatusCode[400], message), success: false });

// Each tap is a paid AI call: keep one customer from running it in a loop.
const hits = new Map();
function throttle(kind, userId, perHour) {
  const key = `${kind}:${userId}`;
  const now = Date.now();
  const recent = (hits.get(key) || []).filter(at => now - at < 60 * 60 * 1000);
  if (recent.length >= perHour) return false;
  recent.push(now);
  hits.set(key, recent);
  return true;
}

// The Meta search token is looked up once per request, and only if a search is needed.
function metaSearch() {
  let token = null;
  const tokenOnce = async () => (token = token || (await getMetaSearchToken()));
  return {
    searchInterests: async name => searchAdInterests(await tokenOnce(), name),
    searchLocations: async name => searchAdLocations(await tokenOnce(), name, 5),
  };
}

exports.draft = async (req, res) => {
  const { businessId, brief, websiteUrl, imageUrls, budget, adType } = req.body || {};
  if (!businessId) return refuse(res, 400, "Choose a business first.");
  if (brief !== undefined && brief !== null && (typeof brief !== "string" || brief.length > 1000)) return refuse(res, 400, "Keep the description under 1,000 characters.");
  if (websiteUrl !== undefined && websiteUrl !== null && (typeof websiteUrl !== "string" || websiteUrl.length > 300)) return refuse(res, 400, "Check the website link.");
  if (imageUrls !== undefined && (!Array.isArray(imageUrls) || imageUrls.length > 3 || imageUrls.some(url => !safeImageUrl(url)))) {
    return refuse(res, 400, "Add up to 3 photos, and wait for them to finish uploading.");
  }
  const amount = budget === undefined || budget === null || budget === "" ? 0 : Number(budget);
  if (!Number.isFinite(amount) || amount < 0 || amount > 10000000) return refuse(res, 400, "Enter the budget in rupees, or leave it empty.");
  if (adType !== undefined && adType !== null && adType !== "" && !service.AD_TYPES[adType]) return refuse(res, 400, "Choose a valid ad type.");
  const text = String(brief || "").trim();
  const link = String(websiteUrl || "").trim();
  const photos = (imageUrls || []).map(url => String(url).trim());
  if (!text && !link && !photos.length) return refuse(res, 400, "Tell us what you want to promote, add your website, or add a photo.");
  if (text && text.length < 8 && !link && !photos.length) return refuse(res, 400, "Tell us a little more about what you want to promote.");

  const found = await findOwnedBusiness(req.user, businessId, {
    select: "businessName tagline businessCategoryId servicesId cityId stateId whatsappNumber businessContact websiteLink",
    populate: [
      { path: "businessCategoryId", select: "title" },
      { path: "servicesId", select: "title" },
      { path: "cityId", select: "name" },
      { path: "stateId", select: "name" },
    ],
  });
  if (!found) return refuse(res, 403, "That business is not on your account.");
  if (!throttle("draft", req.user._id, 20)) return refuse(res, 429, "You have built a lot of ads in the last hour. Please try again a little later.");

  const business = {
    name: found.businessName || "",
    tagline: found.tagline || "",
    category: found.businessCategoryId && found.businessCategoryId.title,
    services: (found.servicesId || []).map(item => item && item.title).filter(Boolean).slice(0, 6),
    city: found.cityId && found.cityId.name,
    state: found.stateId && found.stateId.name,
    whatsappNumber: found.whatsappNumber || "",
    phone: found.businessContact || "",
    website: found.websiteLink || "",
  };

  const [rules, plans] = await Promise.all([
    adBudgetSettings.get(),
    planModel
      .find({ disable: { $ne: true } })
      .select("title price duretion advertisementTypeId disable")
      .populate("advertisementTypeId", "title advertisementType")
      .lean(),
  ]);

  try {
    const result = await service.draft(
      { userId: req.user._id, business, brief: text, websiteUrl: link, imageUrls: photos, budget: amount, adType: adType || "" },
      { rules, plans, readWebsite, ...metaSearch() },
    );
    return res.status(200).json(responseBuilder(apiResponseStatusCode[200], "Ad draft ready", result));
  } catch (error) {
    if (!error.status) throw error;
    if (error.status >= 500) logger.error(`[ADS AGENT] draft failed: ${error.message}`);
    return refuse(res, error.status, error.message);
  }
};

/** Body: { internalCampaignId }. requireCampaignAccess has already checked the caller may see this ad. */
exports.review = async (req, res) => {
  const { internalCampaignId } = req.body || {};
  if (!throttle("review", req.user._id, 30)) return refuse(res, 429, "You have asked for a lot of reviews in the last hour. Please try again a little later.");
  // Loaded here, not at the top: the ads controller is large and pulls in Meta, PDF and image helpers.
  const { loadAdInsightsReport } = require("../../controllers/adsDetailsController");
  const found = await loadAdInsightsReport(internalCampaignId);
  if (!found) return refuse(res, 404, "Not found");
  const { campaign, report } = found;
  // What the ad's WhatsApp chats became (AI lead ratings, reported leads and sales); the review works without it.
  let whatsapp = null;
  try {
    whatsapp = await require("../../services/whatsappAdResults").adChatResults(found.adIds || [campaign.mainAdId, campaign.metaAdId]);
  } catch (error) {
    logger.warn(`[ADS AGENT] WhatsApp results for the review failed: ${error.message}`);
  }

  try {
    const result = await service.review({
      userId: req.user._id,
      campaign: {
        title: campaign.title,
        adTypeTitle: campaign.addTypeId && campaign.addTypeId.title,
        status: campaign.status,
        startDate: campaign.startDate,
        endDate: campaign.endDate,
        totalBudget: campaign.totalBudget,
      },
      report,
      whatsapp,
    });
    return res.status(200).json(responseBuilder(apiResponseStatusCode[200], "Ad review ready", { ...result, whatsapp }));
  } catch (error) {
    if (!error.status) throw error;
    if (error.status >= 500) logger.error(`[ADS AGENT] review failed: ${error.message}`);
    return refuse(res, error.status, error.message);
  }
};
