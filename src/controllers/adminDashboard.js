const userModel = require("../models/userModel");
const internalCampiagnModel = require("../models/internalCampiagnModel");
const businessModel = require("../models/businessModel");
const leadModel = require("../models/leadModel");
const AdErrorLog = require("../models/AdErrorLog");
const ExternalCampaignsModel = require("../models/ExternalCampaignsModel");

const transtionModel = require("../models/transtionModel");
const crypto = require("crypto");
const axios = require("axios");
const mongoose = require("mongoose");
const escapeRegex = require("../helpers/escapeRegex");
const { normalizeMobileNumber } = require("../utils/mobileValidetionHandler");
const { hasPermission } = require("../middlewares/adminPermission");
const {
  syncCampaignStatuses,
  applyStatusToDocs,
} = require("../helpers/metaStatusHelper");

// Create the appsecret_proof
exports.permanentToken = (req, res) => {
  try {
    const { accessToken, appSecret } = req.query;
    const appsecretProof = crypto
      .createHmac("sha256", appSecret)
      .update(accessToken)
      .digest("hex");

    // console.log("appsecret_proof:", appsecretProof);
    return res.status(200).send({
      success: true,
      message: "generate token successfully",
      data: appsecretProof,
    });
  } catch (error) {
    return res.status(500).send({ success: false, message: error.message });
  }
};

exports.DashBoardApiAdmin = async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 1);

    const statuses = [
      "ACTIVE", "PAUSED", "DELETED", "ARCHIVED",
      "IN_REVIEW", "IN_PROGRESS", "COMPLETED", "SCHEDULED",
    ];

    // The dashboard is open to every staff member, but platform revenue belongs to the
    // TRANSACTION page. Staff without it get the same keys with 0 and revenueHidden: true;
    // an admin with no staff record (super admin) sees everything, as before.
    const showRevenue = await hasPermission(req.authUser || req.user, "TRANSACTION");
    const revenueQuery = (pipeline) => (showRevenue ? transtionModel.aggregate(pipeline) : []);

    // Parallelize independent counts and aggregations
    const [
      basicCounts,
      statusWiseAdsAgg,
      adTypeWiseAgg,
      revenueAgg,
      todayRevenueAgg,
      monthRevenueAgg,
      lastMonthRevenueAgg,
      todayCounts
    ] = await Promise.all([
      // 1. Basic total counts
      Promise.all([
        userModel.countDocuments(),
        internalCampiagnModel.countDocuments(),
        transtionModel.countDocuments({ type: "CREDIT" }),
        internalCampiagnModel.countDocuments({ planId: { $ne: null } }),
        businessModel.countDocuments({ disable: false }),
        leadModel.countDocuments()
      ]),

      // 2. Status wise ads count using aggregation
      internalCampiagnModel.aggregate([
        { $match: { status: { $in: statuses } } },
        { $group: { _id: "$status", count: { $sum: 1 } } }
      ]),

      // 3. Ad Type wise status count using aggregation
      internalCampiagnModel.aggregate([
        {
          $group: {
            _id: { addTypeId: "$addTypeId", status: "$status" },
            count: { $sum: 1 }
          }
        },
        {
          $group: {
            _id: "$_id.addTypeId",
            statuses: {
              $push: { k: "$_id.status", v: "$count" }
            },
            total: { $sum: "$count" }
          }
        }
      ]),

      // 4. Total Payment Received
      revenueQuery([
        { $match: { type: "CREDIT" } },
        { $group: { _id: null, total: { $sum: { $toDouble: "$amount" } } } }
      ]),

      // 5. Today's Revenue
      revenueQuery([
        { $match: { type: "CREDIT", createdAt: { $gte: today, $lt: tomorrow } } },
        { $group: { _id: null, total: { $sum: { $toDouble: "$amount" } } } }
      ]),

      // 6. This Month's Revenue
      revenueQuery([
        { $match: { type: "CREDIT", createdAt: { $gte: monthStart, $lt: monthEnd } } },
        { $group: { _id: null, total: { $sum: { $toDouble: "$amount" } } } }
      ]),

      // 7. Last Month's Revenue
      revenueQuery([
        { $match: { type: "CREDIT", createdAt: { $gte: lastMonthStart, $lt: lastMonthEnd } } },
        { $group: { _id: null, total: { $sum: { $toDouble: "$amount" } } } }
      ]),

      // 8. Today's counts
      Promise.all([
        transtionModel.countDocuments({ createdAt: { $gte: today, $lt: tomorrow } }),
        businessModel.countDocuments({ createdAt: { $gte: today, $lt: tomorrow } }),
        userModel.countDocuments({ createdAt: { $gte: today, $lt: tomorrow } }),
        internalCampiagnModel.countDocuments({ status: "ACTIVE", startDate: { $gte: today, $lt: tomorrow } }),
        internalCampiagnModel.countDocuments({ status: "COMPLETED", endDate: { $gte: today, $lt: tomorrow } })
      ])
    ]);

    // Process Status Wise Ads
    let statusWiseAds = {};
    statuses.forEach(s => statusWiseAds[s] = 0);
    statusWiseAdsAgg.forEach(item => statusWiseAds[item._id] = item.count);
    statusWiseAds["TOTAL"] = basicCounts[1];

    // Process Ad Type Wise Ads
    let adsTypeStatusWise = {};
    const adTypeIds = adTypeWiseAgg.map(a => a._id).filter(Boolean);
    const adTypeTitles = {};
    if (adTypeIds.length) {
      const addTypeDocs = await require("../models/advertisementModel").find({ _id: { $in: adTypeIds } }).select("title").lean();
      addTypeDocs.forEach(doc => adTypeTitles[doc._id.toString()] = doc.title);
    }

    adTypeWiseAgg.forEach(typeAgg => {
      if (!typeAgg._id) return;
      let typeObj = {};
      statuses.forEach(s => typeObj[s] = 0);
      typeAgg.statuses.forEach(s => typeObj[s.k] = s.v);
      typeObj["TOTAL"] = typeAgg.total;
      adsTypeStatusWise[adTypeTitles[typeAgg._id.toString()] || typeAgg._id] = typeObj;
    });

    const totalRevenue = revenueAgg[0]?.total || 0;

    return res.status(200).send({
      success: true,
      message: "dashboard data fetched",
      userCount: basicCounts[0],
      statusWiseAds: statusWiseAds,
      adsTypeStatusWise: adsTypeStatusWise,
      successfullTransactionCount: basicCounts[2],
      purchasedPackageCount: basicCounts[3],
      totalPaymentReceived: totalRevenue,
      operationalRevenue: totalRevenue,
      businessCount: basicCounts[4],
      leadGennerateCount: basicCounts[5],
      todayTransactionCount: todayCounts[0],
      todayRevenue: todayRevenueAgg[0]?.total || 0,
      todayBusinessCount: todayCounts[1],
      todayUserCount: todayCounts[2],
      totalRevenue: totalRevenue,
      thisMonthRevenue: monthRevenueAgg[0]?.total || 0,
      lastMonthRevenue: lastMonthRevenueAgg[0]?.total || 0,
      todayAdsRunCount: todayCounts[3],
      todayAdsCompleteCount: todayCounts[4],
      ...(showRevenue ? {} : { revenueHidden: true }),
    });
  } catch (error) {
    console.error("DashBoardApiAdmin Error:", error);
    return res.status(500).send({ success: false, message: error.message });
  }
};

exports.dashBoardGraphsAndCharts = async (req, res) => {
  try {
    // Months are Indian months: a sign-up at 00:30 IST on 1 March counts in March, not February,
    // and the year runs from 1 January 00:00 IST.
    const IST = "Asia/Kolkata";
    const istYearNow = new Date(Date.now() + 330 * 60 * 1000).getUTCFullYear();
    let year = Number(req.query.year);
    if (!Number.isInteger(year) || year < 1970 || year > 9998) year = istYearNow;

    const yearStart = new Date(`${year}-01-01T00:00:00+05:30`);
    const yearEnd = new Date(`${year + 1}-01-01T00:00:00+05:30`);
    const monthOfCreatedAt = { $month: { date: "$createdAt", timezone: IST } };

    // Same rule as DashBoardApiAdmin: the monthly revenue line is the TRANSACTION page's data, so
    // staff without it get revenueArr as twelve zeros and revenueHidden: true.
    const showRevenue = await hasPermission(req.authUser || req.user, "TRANSACTION");

    const months = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December"
    ];

    // Aggregation helper for counts grouped by month
    const getMonthlyCounts = (model, matchQuery = {}) => {
      return model.aggregate([
        { 
          $match: { 
            ...matchQuery, 
            createdAt: { $gte: yearStart, $lt: yearEnd } 
          } 
        },
        {
          $group: {
            _id: monthOfCreatedAt,
            count: { $sum: 1 }
          }
        }
      ]);
    };

    // Aggregation helper for sums grouped by month
    const getMonthlySums = (model, matchQuery = {}, sumField = "amount") => {
      return model.aggregate([
        { 
          $match: { 
            ...matchQuery, 
            createdAt: { $gte: yearStart, $lt: yearEnd } 
          } 
        },
        {
          $group: {
            _id: monthOfCreatedAt,
            total: { $sum: { $toDouble: `$${sumField}` } }
          }
        }
      ]);
    };

    // Run all aggregations in parallel
    const [
      adsMonthly,
      usersMonthly,
      businessesMonthly,
      leadsMonthly,
      transactionsMonthly,
      revenueMonthly,
      adTypeMonthly,
      adTypes
    ] = await Promise.all([
      getMonthlyCounts(internalCampiagnModel),
      getMonthlyCounts(userModel),
      getMonthlyCounts(businessModel),
      getMonthlyCounts(leadModel),
      getMonthlyCounts(transtionModel),
      showRevenue ? getMonthlySums(transtionModel, { type: "CREDIT" }) : [],
      internalCampiagnModel.aggregate([
        { $match: { createdAt: { $gte: yearStart, $lt: yearEnd } } },
        {
          $group: {
            _id: { month: monthOfCreatedAt, addTypeId: "$addTypeId" },
            count: { $sum: 1 }
          }
        }
      ]),
      require("../models/advertisementModel").find().select("_id title").lean()
    ]);

    // Formatters
    const formatMonthly = (data, isSum = false) => {
      const arr = Array(12).fill(0);
      data.forEach(item => {
        if (item._id >= 1 && item._id <= 12) {
          arr[item._id - 1] = isSum ? item.total : item.count;
        }
      });
      return arr;
    };

    const adsCountArr = formatMonthly(adsMonthly);
    const userCountArr = formatMonthly(usersMonthly);
    const businessCountArr = formatMonthly(businessesMonthly);
    const leadCountArr = formatMonthly(leadsMonthly);
    const transactionCountArr = formatMonthly(transactionsMonthly);
    const revenueArr = formatMonthly(revenueMonthly, true);

    // Process Ad Type Wise Monthly Data
    const adTypeTitles = {};
    adTypes.forEach(t => adTypeTitles[t._id.toString()] = t.title);

    const adsTypeWiseArr = {};
    adTypes.forEach(t => adsTypeWiseArr[t.title] = Array(12).fill(0));

    adTypeMonthly.forEach(item => {
      const typeTitle = adTypeTitles[item._id.addTypeId?.toString()];
      if (typeTitle && item._id.month >= 1 && item._id.month <= 12) {
        adsTypeWiseArr[typeTitle][item._id.month - 1] = item.count;
      }
    });

    return res.status(200).send({
      success: true,
      message: "All graph data fetched",
      months,
      adsCountArr,
      userCountArr,
      businessCountArr,
      leadCountArr,
      revenueArr,
      transactionCountArr,
      adsTypeWiseArr,
      ...(showRevenue ? {} : { revenueHidden: true }),
    });

  } catch (error) {
    console.error("dashBoardGraphsAndCharts Error:", error);
    return res.status(500).send({ success: false, message: error.message });
  }
};



exports.userListForAdmin = async (req, res) => {
  try {
    const { userType, search, sort, page = 1, limit = 20, disable } = req.query;
    let query = {};

    // Filter by userType if provided
    if (userType) {
      query.userType = userType;
    }
    if (disable) {
      query.disable = disable;
    }

    // Add search criteria
    if (search) {
      const isNumeric = !isNaN(search);
      query.$or = isNumeric
        ? [{ mobile: Number(search) }]
        : [{ email: new RegExp(search, "i") }];
    }

    // Pagination
    const skip = (page - 1) * limit;

    // Fetch the user list with pagination
    let userList = await userModel
      .find(query)
      .sort({ createdAt: -1 })
      .select("name mobile email disable")
      .skip(skip)
      .limit(Number(limit));

    // Only proceed with ad count calculation if sorting by ads is required
    if (sort === "byAds") {
      const userIds = userList.map((user) => user._id);

      // Fetch business data and ad counts for the users in one go
      const businessData = await businessModel
        .find({ userId: { $in: userIds } })
        .select("_id userId");

      // Count ads for each business
      const adCounts = await internalCampiagnModel.aggregate([
        {
          $match: {
            businessId: { $in: businessData.map((business) => business._id) },
          },
        },
        { $group: { _id: "$businessId", count: { $sum: 1 } } },
      ]);

      // Map businessId to ad count
      const adCountMap = adCounts.reduce((acc, item) => {
        acc[item._id] = item.count;
        return acc;
      }, {});

      // Map userId to total ad count
      const userAdCountMap = businessData.reduce((acc, business) => {
        const adCount = adCountMap[business._id] || 0;
        acc[business.userId] = (acc[business.userId] || 0) + adCount;
        return acc;
      }, {});

      // Attach totalAdCount to each user and sort by this count
      userList = userList
        .map((user) => ({
          ...user._doc,
          totalAdCount: userAdCountMap[user._id] || 0,
        }))
        .sort((a, b) => b.totalAdCount - a.totalAdCount);
    }

    const count = await userModel.countDocuments(query);
    const pageCount = Math.ceil(count / limit);

    return res.status(200).send({
      success: true,
      message: "User list fetched",
      data: userList,
      page: pageCount,
    });
  } catch (error) {
    return res.status(500).send({ success: false, message: error.message });
  }
};

exports.adListForAdmin = async (req, res) => {
  try {
    const { status, page = 1, limit = 20, search, addTypeId, sync, sortBy } = req.query;
    let query = {};

    if (status) query.status = status;
    if (addTypeId) query.addTypeId = addTypeId;
    if (search) query.title = new RegExp(require("../helpers/escapeRegex")(String(search).slice(0, 100)), "i");

    // Opt-in for small widgets such as "Top Performing Ads" (limit=5&sortBy=totalLeads&sync=0):
    // the best ads by leads, straight from the database, without a Meta call per ad.
    // Without these params the list behaves as it always has.
    const byLeads = sortBy === "totalLeads";
    const skipMetaSync = sync === "0" || sync === "false";

    const skip = (page - 1) * limit;

    // Pages are cut on fields this request never rewrites. Sorting on status here let the status
    // sync below move an ad between pages, so paging past the first page repeated or skipped ads.
    let data = await internalCampiagnModel
      .find(query)
      // Performance columns come from here — without them the admin Ads list
      // could only ever show 0 leads and 0 reach for every campaign.
      .select(
        // metaCreateError carries Meta's own words for why an ad never got
        // built. It was written on every failure and then selected nowhere, so
        // DELIVERY_ERROR reached the admin as a bare red badge.
        // metaErrorDetail is the structured Meta error behind metaCreateError.
        "approvalStatus deliveryJobState paymentStatus chargedAmount rejectionReason refundedAt status addTypeId businessId title pageName fromName caption destinationUrl targetArea image thambnail createdAt instaBudget facebookBudget totalBudget dailyBudget mainAdId spendAmount totalLeads totalFirstReplies totalReach totalImpression totalClicks metaCreateError metaStatusReason metaPrebuildState metaPrebuiltAt metaErrorDetail",
      )
      .populate("addTypeId", "title")
      .populate({
        path: "businessId",
        select: "businessName userId",
        populate: { path: "userId", select: "name email mobile phone" },
      })
      .sort(byLeads ? { totalLeads: -1, _id: -1 } : { createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(Number(limit));

    // Custom sort: ACTIVE first, then IN_PROGRESS/IN_REVIEW, then rest
    const statusPriority = {
      'ACTIVE': 0,
      'IN_PROGRESS': 1,
      'IN_REVIEW': 1,
      'PREPARING': 1,
      'PAUSED': 2,
      'COMPLETED': 3,
      // Rejected sorts with the other things needing attention, above completed.
      'REJECTED': 4,
      'DELIVERY_ERROR': 4,
    };

    // Ranked by leads, the page keeps the database order.
    if (!byLeads) {
      data = data.sort((a, b) => {
        const pA = statusPriority[a.status] ?? 5;
        const pB = statusPriority[b.status] ?? 5;
        if (pA !== pB) return pA - pB;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });
    }

    // One shared reading of Meta's truth — the same mapping the app's list uses,
    // so admin and advertiser never disagree about whether an ad is live.
    const statusResults = skipMetaSync ? new Map() : await syncCampaignStatuses(data);
    if (statusResults.size) {
      applyStatusToDocs(data, statusResults);
      if (!byLeads) data = data.sort((a, b) => {
        const pA = statusPriority[a._doc?.status || a.status] ?? 5;
        const pB = statusPriority[b._doc?.status || b.status] ?? 5;
        if (pA !== pB) return pA - pB;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });
    }

    const count = await internalCampiagnModel.countDocuments(query);
    const pageCount = Math.ceil(count / Number(limit));

    return res.status(200).send({
      success: true,
      message: "Ad list fetched",
      data: data,
      page: pageCount,
    });
  } catch (err) {
    return res.status(500).send({
      success: false,
      message: err.message,
    });
  }
};

/**
 * Fetch all Meta campaigns for the system ad account that are NOT yet
 * linked to any internal campaign. Used by the "Link Meta Ad" admin modal.
 */
exports.getUnlinkedMetaCampaigns = async (req, res) => {
  try {
    const token = process.env.systemUserAccessToken;
    const adAccountId = process.env.adAccountId || "1066150309285362";

    // 1. Find every Meta campaign and ad already tracked in our DB. Campaign ids live on
    // hand-linked campaigns (campaignId) and, for app campaigns, on the external campaign
    // (meta_CampaignId); ad ids live in mainAdId / metaAdId. Campaign ids and ad ids are kept
    // apart: comparing Meta campaign ids against ad ids let linked app campaigns show as unlinked.
    const tracked = () => ({ $nin: [null, ""] });
    const [linked, external] = await Promise.all([
      internalCampiagnModel
        .find({ $or: [{ campaignId: tracked() }, { mainAdId: tracked() }, { metaAdId: tracked() }] })
        .select("+campaignId mainAdId metaAdId")
        .lean(),
      ExternalCampaignsModel.find({ meta_CampaignId: tracked() }).select("meta_CampaignId").lean(),
    ]);
    const linkedCampaignIds = new Set(
      [...linked.map(c => c.campaignId), ...external.map(e => e.meta_CampaignId)].filter(Boolean).map(String),
    );
    const linkedAdIds = new Set(
      linked.flatMap(c => [c.mainAdId, c.metaAdId]).filter(Boolean).map(String),
    );

    // 2. Fetch all campaigns from Meta
    const cRes = await axios.get(`https://graph.facebook.com/v21.0/act_${adAccountId}/campaigns`, {
      params: {
        access_token: token,
        fields: "id,name,status,effective_status,objective,created_time,daily_budget,lifetime_budget",
        limit: 50,
      },
    });

    // 3. Fetch all ads (to get images)
    const adsRes = await axios.get(`https://graph.facebook.com/v21.0/act_${adAccountId}/ads`, {
      params: {
        access_token: token,
        fields: "id,name,campaign_id,status,effective_status,creative{image_url,thumbnail_url,title,body}",
        limit: 50,
      },
    });
    const adsByCampaign = {};
    (adsRes.data?.data || []).forEach(ad => {
      if (!adsByCampaign[ad.campaign_id]) adsByCampaign[ad.campaign_id] = [];
      adsByCampaign[ad.campaign_id].push(ad);
    });

    // 4. Filter out already-linked campaigns and attach ads. A campaign is linked when its own
    // id is tracked or any of its ads is (older rows may hold a campaign id in mainAdId).
    const unlinked = (cRes.data?.data || [])
      .filter(c => {
        const id = String(c.id);
        if (linkedCampaignIds.has(id) || linkedAdIds.has(id)) return false;
        return !(adsByCampaign[c.id] || []).some(ad => linkedAdIds.has(String(ad.id)));
      })
      .map(c => {
        const ads = adsByCampaign[c.id] || [];
        const primaryAd = ads[0];
        const budget = c.lifetime_budget
          ? parseInt(c.lifetime_budget) / 100
          : c.daily_budget ? parseInt(c.daily_budget) / 100 : 0;
        return {
          metaCampaignId: c.id,
          metaAdId: primaryAd?.id || null,
          name: c.name,
          status: c.effective_status || c.status,
          objective: c.objective,
          budget,
          createdAt: c.created_time,
          image: primaryAd?.creative?.image_url || primaryAd?.creative?.thumbnail_url || null,
          title: primaryAd?.creative?.title || c.name,
          body: primaryAd?.creative?.body || "",
        };
      });

    return res.status(200).json({ success: true, data: unlinked });
  } catch (err) {
    console.error("getUnlinkedMetaCampaigns error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: err.response?.data?.error?.message || err.message });
  }
};

// Statuses a link refresh leaves alone: the ad is finished, or an admin refused it here.
const LINK_KEEPS_STATUS = new Set(["COMPLETED", "DELETED", "ARCHIVED", "ADMIN_REJECTED"]);

const LINK_META_STATUS_MAP = {
  ACTIVE: "ACTIVE", PAUSED: "PAUSED", ADSET_PAUSED: "PAUSED",
  CAMPAIGN_PAUSED: "PAUSED", IN_PROCESS: "IN_REVIEW", PENDING_REVIEW: "IN_REVIEW",
  DISAPPROVED: "REJECTED", WITH_ISSUES: "DELIVERY_ERROR",
};

// Meta ids are digit strings. Returns null when absent and undefined when malformed, so an object,
// "me" or a Graph path never reaches a query filter or a Graph URL.
const readMetaId = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  return /^\d{1,30}$/.test(text) ? text : undefined;
};

const findLinkBusinesses = (filter) =>
  businessModel
    .find({ ...filter, disable: { $ne: true } })
    .select("_id businessName businessContact")
    .limit(10)
    .setOptions({ strictQuery: "throw" })
    .lean();

/**
 * Picks the business a hand-linked Meta campaign belongs to, and never guesses. A businessId wins;
 * then the phone (the business contact or WhatsApp number, else the businesses of the account with
 * that mobile); then the exact business name. Several matches, or none, go back to the admin.
 * Returns { business } (null when no business was named) or { status, message, candidates? }.
 */
const resolveLinkBusiness = async ({ businessId, businessPhone, businessName }) => {
  if (businessId !== undefined && businessId !== null && businessId !== "") {
    if (!mongoose.isValidObjectId(businessId)) return { status: 400, message: "businessId is not valid" };
    const [business] = await findLinkBusinesses({ _id: businessId });
    return business ? { business } : { status: 404, message: "Business not found" };
  }

  const phone = businessPhone === undefined || businessPhone === null ? "" : String(businessPhone).trim();
  const name = typeof businessName === "string" ? businessName.trim() : "";
  if (!phone && !name) return { business: null };

  let matches = [];
  if (phone) {
    const digits = phone.replace(/\D/g, "");
    const d10 = normalizeMobileNumber(digits) || (digits.length > 10 ? Number(digits.slice(-10)) : null);
    if (!d10) return { status: 400, message: "Enter a valid 10-digit business phone" };
    // businessContact and whatsappNumber are Numbers, stored with or without the 91 prefix.
    const numbers = [d10, Number(`91${d10}`)];
    matches = await findLinkBusinesses({
      $or: [{ businessContact: { $in: numbers } }, { whatsappNumber: { $in: numbers } }],
    });
    if (!matches.length) {
      const owners = await userModel.find({ mobile: d10 }).select("_id").limit(5).lean();
      if (owners.length) matches = await findLinkBusinesses({ userId: { $in: owners.map((u) => u._id) } });
    }
    // A name sent with the phone narrows several matches down.
    if (matches.length > 1 && name) {
      const named = matches.filter((b) => String(b.businessName || "").trim().toLowerCase() === name.toLowerCase());
      if (named.length) matches = named;
    }
  }
  if (!matches.length && name) {
    matches = await findLinkBusinesses({ businessName: { $regex: `^${escapeRegex(name, 200)}$`, $options: "i" } });
  }

  if (matches.length === 1) return { business: matches[0] };
  if (matches.length > 1) {
    return {
      status: 409,
      message: "More than one business matches. Send the businessId of the right one.",
      candidates: matches.map((b) => ({ _id: b._id, businessName: b.businessName, businessContact: b.businessContact })),
    };
  }
  return { status: 404, message: "Business not found" };
};

/**
 * Link a Meta Campaign / Ad ID to an internal campaign record.
 * Body: { metaCampaignId, metaAdId, businessId?, businessPhone?, businessName?, pageName? }
 */
exports.linkMetaAdToCampaign = async (req, res) => {
  try {
    const { businessName, pageName } = req.body;
    const metaCampaignId = readMetaId(req.body.metaCampaignId);
    const metaAdId = readMetaId(req.body.metaAdId);

    if (metaCampaignId === undefined || metaAdId === undefined) {
      return res.status(400).json({ success: false, message: "Meta campaign and ad IDs are numbers only" });
    }
    if (!metaCampaignId && !metaAdId) {
      return res.status(400).json({ success: false, message: "metaCampaignId or metaAdId is required" });
    }

    const token = process.env.systemUserAccessToken;

    // 1. Resolve the business (optional) before anything is fetched or written. A phone or name
    // that matches no business, or several, is answered here; it is never linked to a guess.
    const resolved = await resolveLinkBusiness(req.body);
    if (resolved.status) {
      return res.status(resolved.status).json({
        success: false,
        message: resolved.message,
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      });
    }
    const bizDoc = resolved.business;

    // 2. Fetch ad info
    let adInfo = {};
    try {
      if (metaAdId) {
        const aRes = await axios.get(`https://graph.facebook.com/v21.0/${metaAdId}`, {
          params: { access_token: token, fields: "name,status,effective_status,campaign_id,creative{image_url,thumbnail_url,title,body}" },
        });
        adInfo = aRes.data || {};
      }
    } catch (e) { /* keep default */ }

    // The ad names its campaign: a link by ad id alone still records the campaign, and a campaign
    // id that does not hold the ad is refused instead of being stored against it.
    const adCampaignId = adInfo?.campaign_id ? String(adInfo.campaign_id) : null;
    if (metaCampaignId && adCampaignId && adCampaignId !== metaCampaignId) {
      return res.status(400).json({ success: false, message: "This Meta ad is not in that Meta campaign" });
    }
    const linkCampaignId = metaCampaignId || adCampaignId;

    // 3. Fetch campaign info from Meta
    let campaignInfo = { name: businessName || "Linked Campaign", daily_budget: "0", lifetime_budget: "0" };
    try {
      if (linkCampaignId) {
        const cRes = await axios.get(`https://graph.facebook.com/v21.0/${linkCampaignId}`, {
          params: { access_token: token, fields: "name,status,effective_status,daily_budget,lifetime_budget,created_time,objective" },
        });
        campaignInfo = { ...campaignInfo, ...cRes.data };
      }
    } catch (e) { /* keep default */ }

    // 4. Fetch insights
    let insights = {};
    try {
      const insRes = await axios.get(
        `https://graph.facebook.com/v21.0/${metaCampaignId || metaAdId}/insights`,
        { params: { access_token: token, date_preset: "maximum", fields: "spend,impressions,reach,clicks,actions" } },
      );
      const row = insRes.data?.data?.[0];
      if (row) {
        const actions = row.actions || [];
        const leadAction = actions.find(a =>
          ["lead","leadgen","onsite_conversion.lead","lead_grouped","onsite_web_lead"].includes(a.action_type));
        insights = {
          spendAmount: Math.ceil(parseFloat(row.spend || 0) * 1.18),
          totalReach: parseInt(row.reach || 0, 10),
          totalImpression: parseInt(row.impressions || 0, 10),
          totalClicks: parseInt(row.clicks || 0, 10),
          totalLeads: parseInt(leadAction?.value || 0, 10),
          totalFirstReplies: parseInt(leadAction?.value || 0, 10),
        };
      }
    } catch (e) { /* keep default */ }

    // 5. Map status. metaStatus stays null when Meta told us nothing.
    const metaStatus =
      campaignInfo.effective_status || campaignInfo.status || adInfo?.effective_status || adInfo?.status || null;
    const status = LINK_META_STATUS_MAP[metaStatus] || "PAUSED";

    // 6. Find the campaign this Meta campaign or ad is already on. Only real schema paths go into
    // the filter, and strictQuery "throw" turns an unknown path into an error: a stripped path used
    // to leave {} and match (then overwrite) the oldest campaign in the database.
    const orConditions = [];
    if (linkCampaignId) {
      orConditions.push({ campaignId: linkCampaignId });
      const externals = await ExternalCampaignsModel.find({ meta_CampaignId: linkCampaignId })
        .select("_id")
        .setOptions({ strictQuery: "throw" })
        .lean();
      if (externals.length) orConditions.push({ externalCampiagnId: { $in: externals.map((e) => e._id) } });
    }
    if (metaAdId) orConditions.push({ mainAdId: metaAdId }, { metaAdId });
    if (!orConditions.length) {
      return res.status(400).json({ success: false, message: "metaCampaignId or metaAdId is required" });
    }

    const matches = await internalCampiagnModel
      .find({ $or: orConditions })
      .select("+campaignId title status approvalStatus externalCampiagnId addTypeId businessId mainAdId metaAdId pausedByAdmin")
      .limit(5)
      .setOptions({ strictQuery: "throw" })
      .lean();
    if (matches.length > 1) {
      return res.status(409).json({
        success: false,
        message: "This Meta campaign or ad is already on more than one campaign. Fix those campaigns before linking again.",
        matches: matches.map((c) => ({ _id: c._id, title: c.title, status: c.status })),
      });
    }

    const existing = matches[0];
    if (existing) {
      const isAppCampaign = Boolean(existing.approvalStatus || existing.externalCampiagnId || existing.addTypeId);
      if (isAppCampaign && bizDoc && String(existing.businessId || "") !== String(bizDoc._id)) {
        return res.status(409).json({ success: false, message: "This Meta ad already belongs to an app campaign" });
      }
      if (existing.approvalStatus) return res.status(409).json({ success: false, message: "Use the approval workflow for paid app campaigns" });

      // A refresh writes only what Meta owns: ids, status and metrics. The owner, destination,
      // targeting and ad type stay as they are, and nothing is ever cleared.
      const patch = { metaStatusSyncedAt: new Date(), ...insights };
      if (metaStatus) patch.metaEffectiveStatus = metaStatus;
      if (linkCampaignId) patch.campaignId = linkCampaignId;
      // An app campaign keeps the ad it built; a hand-linked one follows the ad sent here.
      if (metaAdId && (!isAppCampaign || !(existing.mainAdId || existing.metaAdId))) {
        patch.mainAdId = metaAdId;
        patch.metaAdId = metaAdId;
      }
      if (LINK_META_STATUS_MAP[metaStatus] && !existing.pausedByAdmin && !LINK_KEEPS_STATUS.has(existing.status)) {
        patch.status = LINK_META_STATUS_MAP[metaStatus];
      }
      // Linking a hand-linked campaign again with a business is how a wrong owner gets fixed.
      if (bizDoc && !isAppCampaign) patch.businessId = bizDoc._id;

      const refreshed = await internalCampiagnModel
        .findByIdAndUpdate(existing._id, { $set: patch }, { new: true })
        .select("+campaignId");
      return res.status(200).json({ success: true, message: "Campaign already linked – data refreshed", data: refreshed });
    }

    const budget = campaignInfo.lifetime_budget
      ? parseInt(campaignInfo.lifetime_budget) / 100
      : campaignInfo.daily_budget ? parseInt(campaignInfo.daily_budget) / 100 : 0;

    const imageUrl = adInfo?.creative?.image_url || adInfo?.creative?.thumbnail_url || null;

    const doc = {
      title: campaignInfo.name || businessName || "Linked Campaign",
      fromName: pageName || businessName || campaignInfo.name || "Advertiser",
      pageName: pageName || null,
      totalBudget: budget,
      dailyBudget: budget,
      status,
      mainAdId: metaAdId || null,
      ...(metaAdId ? { metaAdId } : {}),
      campaignId: linkCampaignId || null,
      image: imageUrl ? [imageUrl] : [],
      thambnail: imageUrl,
      caption: adInfo?.creative?.body || "",
      destinationUrl: "https://marketingkart.ai",
      targetArea: "Pan India",
      metaEffectiveStatus: metaStatus,
      metaStatusSyncedAt: new Date(),
      businessId: bizDoc?._id || null,
      createdAt: campaignInfo.created_time ? new Date(campaignInfo.created_time) : new Date(),
      ...insights,
    };

    const newCampaign = await internalCampiagnModel.create(doc);
    return res.status(201).json({ success: true, message: "Meta campaign linked successfully", data: newCampaign });
  } catch (err) {
    console.error("linkMetaAdToCampaign error:", err.response?.data || err.message);
    return res.status(500).json({ success: false, message: err.response?.data?.error?.message || err.message });
  }
};



exports.adbyIdForAdmin = async (req, res) => {
  try {
    const { addId } = req.query;
    const data = await internalCampiagnModel
      .findById(addId)
      .populate("addTypeId", "title")
      .populate("businessId", "businessName");

    if (!data) {
      return res.status(404).send({
        success: false,
        message: "Ad not found",
      });
    }

    // Initialize metrics
    let totalReach = 0;
    let totalSpendBudget = 0;
    let totalImpression = 0;
    let totalBudget = 0;
    let totalClicks = 0;
    let totalFirstReplies = 0;

    // Get leads count
    let totalLeads = await leadModel.countDocuments({
      internalCampiagnId: data._id,
    });

    // Fetch insights if mainAdId exists
    if (data.mainAdId && process.env.systemUserAccessToken) {
      const url = `https://graph.facebook.com/v22.0/${data.mainAdId}/insights?date_preset=maximum&access_token=${process.env.systemUserAccessToken}&fields=reach,impressions,clicks,spend,actions`;
      try {
        const { data: response } = await axios.get(url);
        const insight = response?.data?.[0];
        if (insight) {
          totalReach = parseInt(insight.reach || 0, 10);
          totalSpendBudget = Math.ceil(parseFloat(insight.spend || 0) * 1.18); // 18% GST
          totalImpression = parseInt(insight.impressions || 0, 10);
          totalClicks = parseInt(insight.clicks || 0, 10);

          const actions = insight.actions || [];
          const firstReplyAction = actions.find(
            (action) =>
              action.action_type === "onsite_conversion.messaging_first_reply" ||
              action.action_type === "click_to_call_call_confirm"
          );
          totalFirstReplies = parseInt(firstReplyAction?.value || 0, 10);
        }
      } catch (insightErr) {
        // Ignore insight errors, just don't attach insights
      }
    }

    // Parse AddAmountInsights if provided (expects JSON string)
    let addAmount = data?.AddAmountInsights;


    // Attach insights to response, adding AddAmountInsights values if present
    data._doc.insights = {
      totalReach: totalReach + (addAmount?.totalReach || 0),
      totalSpendBudget: totalSpendBudget + (addAmount?.totalSpendBudget || 0),
      totalImpression: totalImpression + (addAmount?.totalImpression || 0),
      totalBudget: (addAmount?.totalBudget || 0),
      totalClicks: totalClicks + (addAmount?.totalClicks || 0),
      totalLeads: Math.max(totalLeads, totalFirstReplies) + (addAmount?.totalLeads || 0),
      totalFirstReplies: Math.max(totalLeads, totalFirstReplies) + (addAmount?.totalFirstReplies || 0),
      totalLeadsFromMeta: totalFirstReplies,
      totalLeadsFromDB: totalLeads,
    };

    return res.status(200).send({
      success: true,
      message: "Ad Details Fetched",
      data,
    });
  } catch (err) {
    return res.status(500).send({
      success: false,
      message: err.message,
    });
  }
};
exports.getAdsWithErrors = async (req, res) => {
  try {
    const { page = 1, limit = 20, errorType, search } = req.query;
    let query = {};

    // Build query for AdErrorLog
    if (errorType) query.errorType = errorType;
    if (search) {
      query.$or = [
        { errorMessage: new RegExp(search, "i") },
        { metaCampaignId: new RegExp(search, "i") },
        { metaAdSetId: new RegExp(search, "i") },
      ];
    }

    // Calculate pagination
    const skip = (page - 1) * limit;

    // Find error logs and get distinct internalCampaignIds
    const errorLogs = await AdErrorLog.find(query)
      .select(
        "internalCampaignId errorType errorMessage errorDetails metaCampaignId metaAdSetId createdAt"
      )
      .populate("businessId", "businessName");

    // Extract unique internalCampaignIds from error logs
    const campaignIds = [
      ...new Set(
        errorLogs.map((log) => log.internalCampaignId).filter((id) => id)
      ),
    ];

    // Fetch full ad details only for campaigns with errors
    const ads = await internalCampiagnModel
      .find({ _id: { $in: campaignIds } })
      .populate("addTypeId", "title")
      .populate("businessId", "businessName")
      .populate("externalCampiagnId", "name")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));

    // Count total ads with errors for pagination
    const count = await internalCampiagnModel.countDocuments({
      _id: { $in: campaignIds },
    });
    const pageCount = Math.ceil(count / limit);

    // Format response data
    const formattedData = ads.map((ad) => {
      // Find all error logs for this campaign
      const campaignErrors = errorLogs
        .filter(
          (log) =>
            log.internalCampaignId &&
            log.internalCampaignId.toString() === ad._id.toString()
        )
        .map((log) => ({
          errorType: log.errorType,
          errorMessage: log.errorMessage,
          errorDetails: log.errorDetails,
          metaCampaignId: log.metaCampaignId,
          metaAdSetId: log.metaAdSetId,
          createdAt: log.createdAt,
        }));

      // Return full ad data with errors
      return {
        _id: ad._id,
        businessId: ad.businessId?._id,
        businessName: ad.businessId?.businessName,
        metaAdId: ad.metaAdId,
        title: ad.title,
        image: ad.image,
        isCallToActionEnabled: ad.isCallToActionEnabled,
        destinationUrl: ad.destinationUrl,
        audienceId: ad.audienceId,
        interest: ad.interest,
        location: ad.location,
        audienceGender: ad.audienceGender,
        ageRangeFrom: ad.ageRangeFrom,
        ageRangeTo: ad.ageRangeTo,
        days: ad.days,
        facebookBudget: ad.facebookBudget,
        instaBudget: ad.instaBudget,
        googleBudget: ad.googleBudget,
        paymentStatus: ad.paymentStatus,
        startDate: ad.startDate,
        endDate: ad.endDate,
        dayStartTime: ad.dayStartTime,
        dayEndTime: ad.dayEndTime,
        status: ad.status,
        isFacebookAdEnabled: ad.isFacebookAdEnabled,
        isInstaAdEnabled: ad.isInstaAdEnabled,
        isGoogleAdEnabled: ad.isGoogleAdEnabled,
        addType: ad.addTypeId?.title,
        creativeId: ad.creativeId,
        externalCampaignId: ad.externalCampiagnId?._id,
        externalCampaignName: ad.externalCampiagnId?.name,
        imageHashId: ad.imageHashId,
        facebookAdSetId: ad.facebookAdSetId,
        instaAdSetId: ad.instaAdSetId,
        transaction: ad.transactionId,
        createdAt: ad.createdAt,
        updatedAt: ad.updatedAt,
        errors: campaignErrors,
      };
    });

    return res.status(200).send({
      success: true,
      message: "Ads with errors fetched successfully",
      data: formattedData,
      page: pageCount,
      // total: count,
    });
  } catch (err) {
    return res.status(500).send({
      success: false,
      message: "An error occurred while fetching ads with errors",
      error: err.message,
    });
  }
};

exports.checkMetaTokenStatus = async (req, res) => {
  try {
    const token = process.env.admin_access_token;
    if (!token) {
      return res.status(200).send({
        success: true,
        tokenValid: false,
        message: "Meta Access Token is not configured",
      });
    }

    const response = await axios.get(
      `https://graph.facebook.com/v21.0/me?access_token=${token}`
    );

    return res.status(200).send({
      success: true,
      tokenValid: true,
      message: "Meta Access Token is active",
      data: { name: response.data?.name, id: response.data?.id },
    });
  } catch (error) {
    const metaError = error.response?.data?.error;
    const isExpired =
      metaError?.code === 190 ||
      metaError?.message?.includes("expired") ||
      metaError?.message?.includes("Session has expired") ||
      metaError?.error_subcode === 463;

    return res.status(200).send({
      success: true,
      tokenValid: false,
      message: isExpired
        ? "⚠️ Meta Access Token has expired! Please refresh it."
        : `Meta Token Error: ${metaError?.message || error.message}`,
    });
  }
};

exports.refreshMetaToken = async (req, res) => {
  try {
    const clientId = process.env.clientId;
    const clientSecret = process.env.clientSecret;
    const currentToken = process.env.admin_access_token;

    if (!clientId || !clientSecret || !currentToken) {
      return res.status(400).send({
        success: false,
        message: "Missing required env variables: clientId, clientSecret, or admin_access_token",
      });
    }

    const url = `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${clientId}&client_secret=${clientSecret}&fb_exchange_token=${currentToken}`;

    const response = await axios.get(url);
    const { access_token, expires_in } = response.data;

    if (!access_token) {
      return res.status(400).send({
        success: false,
        message: "Failed to get new token from Meta",
      });
    }

    // Update .env file
    const path = require("path");
    const fs = require("fs");
    const envPath = path.resolve(__dirname, "../../.env");
    let envContent = fs.readFileSync(envPath, "utf-8");

    // Replace admin_access_token value
    envContent = envContent.replace(
      /^(admin_access_token\s*=\s*).*$/m,
      `$1${access_token}`
    );

    fs.writeFileSync(envPath, envContent, "utf-8");

    // Update in-memory env
    process.env.admin_access_token = access_token;

    const expiryDays = Math.floor((expires_in || 0) / (3600 * 24));

    return res.status(200).send({
      success: true,
      message: `Meta token refreshed successfully! Expires in ${expiryDays} days`,
      data: {
        expiryDays,
        expires_in,
      },
    });
  } catch (error) {
    const metaError = error.response?.data?.error?.message || error.message;
    console.error("[META REFRESH ERROR]", error.response?.data || error);
    return res.status(500).send({
      success: false,
      message: `Token refresh failed: ${metaError}`,
    });
  }
};

exports.updateMetaToken = async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res.status(400).send({
        success: false,
        message: "Token is required",
      });
    }

    // 1. Validate the new token with Facebook
    const validationResponse = await axios.get(
      `https://graph.facebook.com/v21.0/me?access_token=${token}`
    );

    if (!validationResponse.data?.id) {
      return res.status(400).send({
        success: false,
        message: "Invalid Meta Token. Verification failed.",
      });
    }

    // 2. Exchange for a long-lived token (60 days)
    const clientId = process.env.clientId;
    const clientSecret = process.env.clientSecret;

    const exchangeUrl = `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${clientId}&client_secret=${clientSecret}&fb_exchange_token=${token}`;
    
    const exchangeResponse = await axios.get(exchangeUrl);
    const longLivedToken = exchangeResponse.data?.access_token;
    const expiresIn = exchangeResponse.data?.expires_in;

    if (!longLivedToken) {
      return res.status(400).send({
        success: false,
        message: "Failed to exchange for a long-lived token. Using the provided token instead.",
      });
    }

    // 3. Update .env — keep systemUserAccessToken + admin_access_token in sync
    const path = require("path");
    const fs = require("fs");
    const envPath = path.resolve(__dirname, "../../.env");
    let envContent = fs.readFileSync(envPath, "utf-8");

    const writeEnvKey = (key, value) => {
      const re = new RegExp(`^(${key}\\s*=\\s*).*$`, "m");
      if (re.test(envContent)) {
        envContent = envContent.replace(re, `$1${value}`);
      } else {
        envContent = `${envContent.trimEnd()}\n${key}=${value}\n`;
      }
    };
    writeEnvKey("admin_access_token", longLivedToken);
    writeEnvKey("systemUserAccessToken", longLivedToken);

    fs.writeFileSync(envPath, envContent, "utf-8");

    // 4. Update in-memory env
    process.env.admin_access_token = longLivedToken;
    process.env.systemUserAccessToken = longLivedToken;
    try {
      require("../helpers/metaAccessToken").invalidateMetaTokenCache();
    } catch (_) { /* helper optional during boot */ }

    const expiryDays = Math.floor((expiresIn || 0) / (3600 * 24));

    return res.status(200).send({
      success: true,
      message: `Meta Token updated and extended to 60 days for ${validationResponse.data.name}!`,
      data: { 
        name: validationResponse.data.name, 
        id: validationResponse.data.id,
        expiryDays
      },
    });
  } catch (error) {
    const metaError = error.response?.data?.error?.message || error.message;
    console.error("[META UPDATE ERROR]", error.response?.data || error);
    return res.status(400).send({
      success: false,
      message: `Token update failed: ${metaError}`,
    });
  }
};

// ─── Live Ads Status (Real-time from Meta) ──────────────────────────────────
// Ads Live Ads never asks Meta about: the ad is over, refused, or held on our side for money.
const LIVE_ADS_NO_META = new Set(["COMPLETED", "REJECTED", "ADMIN_REJECTED", "DELETED", "ARCHIVED", "WAITING_FOR_FUNDS"]);
const LIVE_ADS_CHUNK = 5;
const LIVE_ADS_META_TIMEOUT_MS = 8000;
// The panel polls every 30 s; past this no new chunk starts and the remaining rows show their
// stored status for this poll.
const LIVE_ADS_META_BUDGET_MS = 15000;

const readTodayMetrics = async (adId, token) => {
  try {
    const { data } = await axios.get(`https://graph.facebook.com/v22.0/${adId}/insights`, {
      params: { date_preset: "today", fields: "reach,impressions,clicks,spend,actions", access_token: token },
      timeout: LIVE_ADS_META_TIMEOUT_MS,
    });
    const insight = data?.data?.[0] || {};
    const actions = insight.actions || [];
    const leadsAction = actions.find(
      (a) =>
        a.action_type === "onsite_conversion.messaging_first_reply" ||
        a.action_type === "offsite_conversion.fb_pixel_lead" ||
        a.action_type === "click_to_call_call_confirm" ||
        a.action_type === "lead"
    );
    return {
      reach: parseInt(insight.reach || 0, 10),
      impressions: parseInt(insight.impressions || 0, 10),
      clicks: parseInt(insight.clicks || 0, 10),
      spend: parseFloat(insight.spend || 0),
      leads: parseInt(leadsAction?.value || 0, 10),
    };
  } catch (err) {
    // Individual ad fetch failed — skip
    return null;
  }
};

exports.liveAdsStatus = async (req, res) => {
  try {
    const token = process.env.systemUserAccessToken;

    // Fetch all ads from DB (with Meta-linked ones prioritized)
    const allAds = await internalCampiagnModel
      .find({})
      .select(
        "approvalStatus deliveryJobState paymentStatus chargedAmount rejectionReason refundedAt status addTypeId businessId title pageName image thambnail createdAt " +
        "instaBudget facebookBudget totalBudget mainAdId metaAdId spendAmount startDate endDate dailyBudget"
      )
      .populate("addTypeId", "title")
      .populate("businessId", "businessName userId")
      .sort({ createdAt: -1 })
      .lean();

    // Meta is read only for ads that can still change: not finished, refused or waiting for money,
    // and not still in the approval queue (those are built paused and have nothing to report).
    // Five at a time, each call with a timeout, so a poll never fans out over every ad ever made.
    // Statuses go through the shared syncCampaignStatuses, the same mapping as the Ads list and the
    // app; it leaves completed and in-approval ads alone and writes only what moved, so an admin's
    // "Complete" is never undone here.
    const liveTargets = token
      ? allAds.filter(
          (ad) =>
            (ad.mainAdId || ad.metaAdId) &&
            !LIVE_ADS_NO_META.has(ad.status) &&
            (!ad.approvalStatus || (ad.approvalStatus === "APPROVED" && ad.deliveryJobState === "DONE"))
        )
      : [];
    // Running ads first, so they are the ones read if the time budget runs out (sort is stable,
    // newest first within each group).
    liveTargets.sort((a, b) => (a.status === "ACTIVE" ? 0 : 1) - (b.status === "ACTIVE" ? 0 : 1));
    const metaResults = {};
    const deadline = Date.now() + LIVE_ADS_META_BUDGET_MS;

    for (let i = 0; i < liveTargets.length && Date.now() < deadline; i += LIVE_ADS_CHUNK) {
      const chunk = liveTargets.slice(i, i + LIVE_ADS_CHUNK);
      const [statuses, metrics] = await Promise.all([
        syncCampaignStatuses(chunk).catch(() => new Map()),
        Promise.all(chunk.map((ad) => readTodayMetrics(ad.mainAdId || ad.metaAdId, token))),
      ]);
      chunk.forEach((ad, index) => {
        const synced = statuses.get(String(ad._id));
        const todayMetrics = metrics[index];
        if (!synced && !todayMetrics) return;
        metaResults[ad._id.toString()] = {
          metaStatus: synced?.metaEffectiveStatus || null,
          mappedStatus: synced?.status || null,
          todayMetrics,
          lastSyncedAt: new Date().toISOString(),
        };
      });
    }

    // Build enriched ads list
    const enrichedAds = allAds.map((ad) => {
      const meta = metaResults[ad._id.toString()] || null;
      const liveStatus = meta?.mappedStatus || ad.status;

      return {
        _id: ad._id,
        title: ad.title,
        businessName: ad.businessId?.businessName || "-",
        userId: ad.businessId?.userId || null,
        pageName: ad.pageName || "-",
        adType: ad.addTypeId?.title || "-",
        totalBudget: ad.totalBudget || 0,
        dailyBudget: ad.dailyBudget || 0,
        spendAmount: ad.spendAmount || 0,
        image: ad.thambnail || (ad.image && ad.image[0]) || null,
        startDate: ad.startDate,
        endDate: ad.endDate,
        createdAt: ad.createdAt,
        dbStatus: ad.status,
        liveStatus: liveStatus,
        metaStatus: meta?.metaStatus || null,
        hasMetaId: !!(ad.mainAdId || ad.metaAdId),
        todayMetrics: meta?.todayMetrics || {
          reach: 0,
          impressions: 0,
          clicks: 0,
          spend: 0,
          leads: 0,
        },
        lastSyncedAt: meta?.lastSyncedAt || null,
      };
    });

    // Sort: ACTIVE first, then IN_PROGRESS/IN_REVIEW, then rest
    const statusPriority = {
      ACTIVE: 0,
      PREPARING: 1,
      IN_PROGRESS: 1,
      IN_REVIEW: 1,
      PENDING_APPROVAL: 1,
      SCHEDULED: 2,
      WAITING_FOR_FUNDS: 2,
      PAUSED: 3,
      COMPLETED: 4,
      DELIVERY_ERROR: 5,
      REJECTED: 5,
      ADMIN_REJECTED: 5,
    };

    enrichedAds.sort((a, b) => {
      const pA = statusPriority[a.liveStatus] ?? 6;
      const pB = statusPriority[b.liveStatus] ?? 6;
      if (pA !== pB) return pA - pB;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    // Build summary
    const summary = {
      ACTIVE: 0,
      PREPARING: 0,
      IN_PROGRESS: 0,
      IN_REVIEW: 0,
      PAUSED: 0,
      COMPLETED: 0,
      SCHEDULED: 0,
      DELIVERY_ERROR: 0,
      REJECTED: 0,
      WAITING_FOR_FUNDS: 0,
      PENDING_APPROVAL: 0,
      ADMIN_REJECTED: 0,
      TOTAL: enrichedAds.length,
    };

    enrichedAds.forEach((ad) => {
      if (summary.hasOwnProperty(ad.liveStatus)) {
        summary[ad.liveStatus]++;
      }
    });

    // Today's aggregate metrics for active ads
    const todayTotals = enrichedAds
      .filter((ad) => ad.liveStatus === "ACTIVE")
      .reduce(
        (acc, ad) => {
          acc.reach += ad.todayMetrics.reach;
          acc.impressions += ad.todayMetrics.impressions;
          acc.clicks += ad.todayMetrics.clicks;
          acc.spend += ad.todayMetrics.spend;
          acc.leads += ad.todayMetrics.leads;
          return acc;
        },
        { reach: 0, impressions: 0, clicks: 0, spend: 0, leads: 0 }
      );

    return res.status(200).send({
      success: true,
      message: "Live ads status fetched",
      summary,
      todayTotals,
      ads: enrichedAds,
      syncedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[liveAdsStatus] Error:", err);
    return res.status(500).send({
      success: false,
      message: err.message,
    });
  }
};

exports.getAdsWithErrorsByid = async (req, res) => {
  try {
    const { adsId } = req.query;

    // Find error logs and get distinct internalCampaignIds
    const errorLogs = await AdErrorLog.find({ internalCampaignId: adsId })
      .select(
        "internalCampaignId errorType errorMessage errorDetails metaCampaignId metaAdSetId createdAt"
      )
      .populate("businessId", "businessName");

    // Extract unique internalCampaignIds from error logs
    const campaignIds = [
      ...new Set(
        errorLogs.map((log) => log.internalCampaignId).filter((id) => id)
      ),
    ];

    // Fetch full ad details only for campaigns with errors
    const ads = await internalCampiagnModel
      .find({ _id: { $in: campaignIds } })
      .populate("addTypeId", "title")
      .populate("businessId", "businessName")
      .populate("externalCampiagnId", "name");

    // Format response data
    const formattedData = ads.map((ad) => {
      // Find all error logs for this campaign
      const campaignErrors = errorLogs
        .filter(
          (log) =>
            log.internalCampaignId &&
            log.internalCampaignId.toString() === ad._id.toString()
        )
        .map((log) => ({
          errorType: log.errorType,
          errorMessage: log.errorMessage,
          errorDetails: log.errorDetails,
          metaCampaignId: log.metaCampaignId,
          metaAdSetId: log.metaAdSetId,
          createdAt: log.createdAt,
        }));

      // Return full ad data with errors
      return {
        _id: ad._id,
        businessId: ad.businessId?._id,
        businessName: ad.businessId?.businessName,
        metaAdId: ad.metaAdId,
        title: ad.title,
        image: ad.image,
        isCallToActionEnabled: ad.isCallToActionEnabled,
        destinationUrl: ad.destinationUrl,
        audienceId: ad.audienceId,
        interest: ad.interest,
        location: ad.location,
        audienceGender: ad.audienceGender,
        ageRangeFrom: ad.ageRangeFrom,
        ageRangeTo: ad.ageRangeTo,
        days: ad.days,
        facebookBudget: ad.facebookBudget,
        instaBudget: ad.instaBudget,
        googleBudget: ad.googleBudget,
        paymentStatus: ad.paymentStatus,
        startDate: ad.startDate,
        endDate: ad.endDate,
        dayStartTime: ad.dayStartTime,
        dayEndTime: ad.dayEndTime,
        status: ad.status,
        isFacebookAdEnabled: ad.isFacebookAdEnabled,
        isInstaAdEnabled: ad.isInstaAdEnabled,
        isGoogleAdEnabled: ad.isGoogleAdEnabled,
        addType: ad.addTypeId?.title,
        creativeId: ad.creativeId,
        externalCampaignId: ad.externalCampiagnId?._id,
        externalCampaignName: ad.externalCampiagnId?.name,
        imageHashId: ad.imageHashId,
        facebookAdSetId: ad.facebookAdSetId,
        instaAdSetId: ad.instaAdSetId,
        transaction: ad.transactionId,
        createdAt: ad.createdAt,
        updatedAt: ad.updatedAt,
        errors: campaignErrors,
      };
    });

    return res.status(200).send({
      success: true,
      message: "Ads with errors fetched successfully",
      data: formattedData[0],

      // total: count,
    });
  } catch (err) {
    return res.status(500).send({
      success: false,
      message: err.message,
    });
  }
};
