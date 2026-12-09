const planService = require("../services/planService");
const planModel = require("../models/planModel");
const {
  apiResponseStatusCode,
  defaultResponseMessage,
  statusCodes,
} = require("../Message/defaultMessage");
const responseBuilder = require("../utils/responseBuilder");
const offeringsModel = require("../models/offeringsModel");
const advertisementModel = require("../models/advertisementModel");
const mongoose = require("mongoose");

const refuse = (res, message) =>
  res.status(statusCodes["Bad Request"]).json(responseBuilder(apiResponseStatusCode[400], message));

const STATUS_PROBLEM = "Package status must be on or off.";

// The on/off state the admin asked for. `disable` wins over `on`; both accept a boolean,
// "true"/"false" or 1/0. Resolves to true (off), false (on), undefined when neither was
// sent, or null when a value was sent that is not a yes/no.
function requestedDisable(body) {
  const readFlag = value => {
    if (value === undefined || value === null || value === "") return undefined;
    if (value === true || value === 1) return true;
    if (value === false || value === 0) return false;
    const text = String(value).trim().toLowerCase();
    if (text === "true" || text === "1") return true;
    if (text === "false" || text === "0") return false;
    return null;
  };
  const disable = readFlag(body?.disable);
  if (disable !== undefined) return disable;
  const on = readFlag(body?.on);
  if (on === undefined || on === null) return on;
  return !on;
}

// Checks what the admin form sent. With `partial` only the fields present are checked (an edit).
// Resolves to an error message, or null when the input is fine.
async function resolveAdvertisementTypeId(body) {
  const raw = String(body.advertisementTypeId || body.adTypeId || "").trim();
  if (/^[0-9a-f]{24}$/i.test(raw) && (await advertisementModel.exists({ _id: raw }))) return raw;
  const title = String(body.advertisementTitle || body.ad || "").trim();
  if (!title) return "";
  const match = await advertisementModel.findOne({ title }).select("_id");
  return match ? String(match._id) : "";
}

async function planInputProblem(body, { partial }) {
  const resolvedTypeId = await resolveAdvertisementTypeId(body);
  if (resolvedTypeId) body.advertisementTypeId = resolvedTypeId;
  const has = key => body[key] !== undefined && body[key] !== null && body[key] !== "";
  if (!partial || has("title")) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return "Give the package a name.";
    if (title.length > 80) return "The package name can be up to 80 characters.";
  }
  if (!partial || has("price")) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0 || price > 10000000) return "Enter the total price in rupees (more than 0).";
  }
  if (!partial || has("duretion")) {
    const days = Math.round(Number(body.duretion));
    if (!Number.isFinite(days) || days < 1 || days > 365) return "Duration must be a whole number of days from 1 to 365.";
    body.duretion = days;
  }
  if (has("aiImageCount")) {
    const count = Math.round(Number(body.aiImageCount));
    if (!Number.isFinite(count) || count < 0 || count > 100) return "AI images must be a whole number from 0 to 100.";
    body.aiImageCount = count;
  }
  if (!partial || has("advertisementTypeId")) {
    const id = String(body.advertisementTypeId || "");
    if (!/^[0-9a-f]{24}$/i.test(id) || !mongoose.isValidObjectId(id)) return "Choose which ad objective this package is for.";
    if (!(await advertisementModel.exists({ _id: id }))) return "That ad objective does not exist.";
  }
  if (requestedDisable(body) === null) return STATUS_PROBLEM;
  return null;
}
//  Create
exports.getAdvertisementTypeIdByPlan = async (req, res) => {
    // Step 1: Find all plans based on advertisementTypeId
    const plans = await planService.getAllPlan({
      advertisementTypeId: req.query.advertisementTypeId,
    })

    // const findAllWithKeys = plans.map((eml) => ({
    //   ...eml._doc,
    //   views: null,
    //   reach: null,
    //   leads: null,
    // }));
    // consol
    // Step 2: Iterate through each plan to find offerings associated with it

    // const plansWithOfferings = await Promise.all(
    //   plans.map(async (plan) => {
    //     const offerings = await offeringsModel.find({ planId: plan._id });
    //     let totalLeads = 0
    //     let totalReach = 0
    //     if (plan?.advertisementTypeId?.advertisementType == "OUTCOME_LEADS") {
    //       let reach = Number(plan?.instaBudget) * 6.5 + Number(plan?.facebookBudget) * 8;
    //       let leads = Number(plan?.instaBudget) * 0.0135 + Number(plan?.facebookBudget) * 0.014;
    //       totalLeads = Math.ceil(leads)
    //       totalReach = Math.ceil(reach)

    //     }
    //     else if (plan?.advertisementTypeId?.advertisementType == "OUTCOME_TRAFFIC") {
    //       let reach = Number(plan?.instaBudget) * 8 + Number(plan?.facebookBudget) * 8;
    //       let leads = Number(plan?.instaBudget) * 0.0185 + Number(plan?.facebookBudget) * 0.0215;
    //       totalLeads = Math.ceil(leads)
    //       totalReach = Math.ceil(reach)
    //     }
    //     else if (plan?.advertisementTypeId?.advertisementType == "OUTCOME_SALES") {
    //       let reach = Number(plan?.instaBudget) * 9 + Number(plan?.facebookBudget) * 9;
    //       let leads = Number(plan?.instaBudget) * 0.0225 + Number(plan?.facebookBudget) * 0.0315;
    //       totalLeads = Math.ceil(leads)
    //       totalReach = Math.ceil(reach)
    //     }
    //     else if (plan?.advertisementTypeId?.advertisementType == "OUTCOME_AWARENESS") {
    //       let reach = Number(plan?.instaBudget) * 13 + Number(plan?.facebookBudget) * 12.9;
    //       let leads = Number(plan?.instaBudget) * 0.775 + Number(plan?.facebookBudget) * 0.865;
    //       totalLeads = Math.ceil(leads)
    //       totalReach = Math.ceil(reach)
    //     }
    //     else if (plan?.advertisementTypeId?.advertisementType == "OUTCOME_ENGAGEMENT") {
    //       let reach = Number(plan?.instaBudget) * 7.7 + Number(plan?.facebookBudget) * 8.4;
    //       let leads = Number(plan?.instaBudget) * 0.029 + Number(plan?.facebookBudget) * 0.04;
    //       totalLeads = Math.ceil(leads)
    //       totalReach = Math.ceil(reach)
    //     }
    //     else if (plan?.advertisementTypeId?.advertisementType == "APP_INSTALLS") {
    //       let reach = Number(plan?.instaBudget) * 7.7 + Number(plan?.facebookBudget) * 8.4;
    //       let leads = Number(plan?.instaBudget) * 0.029 + Number(plan?.facebookBudget) * 0.04;
    //       totalLeads = Math.ceil(leads)
    //       totalReach = Math.ceil(reach)
    //     }
    //     return {
    //       ...plan._doc,
    //       views: null,
    //       reach: totalReach,
    //       leads: totalLeads,
    //       offerings: offerings,
    //     };
    //   })
    // );

    // Step 3: Return the response
    return res.status(statusCodes.OK).json({
      statusCode: apiResponseStatusCode[200],
      message: defaultResponseMessage.FETCHED,
      data: plans,
    });

};

exports.createPlan = async (req, res) => {
  const problem = await planInputProblem(req.body || {}, { partial: false });
  if (problem) return refuse(res, problem);
  const {
    advertisementTypeId,
    title,
    price,
    duretion,
    dailySpendBudget,
    aiImageCount,
    instaBudget,
    googleBudget,
    facebookBudget,
    views,
    reach,
    leads,
  } = req.body;

  const numPrice = Number(price) || 0;
  const numDuration = Number(duretion) || 1;
  // All-inclusive price → net Meta ad spend after 35% (platform + GST + gateway)
  const netAdSpend = Math.round(numPrice * 0.65);
  const computedDaily =
    dailySpendBudget ||
    Math.round(numDuration > 0 ? netAdSpend / numDuration : netAdSpend);
  const computedInsta = instaBudget !== undefined && instaBudget !== null ? Number(instaBudget) : Math.round(computedDaily / 2);
  const computedFb = facebookBudget !== undefined && facebookBudget !== null ? Number(facebookBudget) : Math.round(computedDaily / 2);

  const createData = await planService.createPlan({
    advertisementTypeId,
    title,
    price: numPrice,
    duretion: numDuration,
    dailySpendBudget: computedDaily,
    aiImageCount: aiImageCount !== undefined ? Number(aiImageCount) : 5,
    instaBudget: computedInsta,
    googleBudget: googleBudget || null,
    facebookBudget: computedFb,
    views: views ? String(views) : "N/A",
    reach: reach ? String(reach) : "N/A",
    leads: leads ? String(leads) : "N/A",
    disable: requestedDisable(req.body) === true,
  });
  const saved = await planModel.findById(createData._id).populate("advertisementTypeId");
  res
    .status(statusCodes.Created)
    .json(
      responseBuilder(
        apiResponseStatusCode[201],
        defaultResponseMessage.CREATED,
        saved || createData
      )
    );
};

//  update

exports.updatePlan = async (req, res) => {
  const problem = await planInputProblem(req.body || {}, { partial: true });
  if (problem) return refuse(res, problem);
  const planData = req.plan;
  const {
    advertisementTypeId,
    title,
    price,
    duretion,
    dailySpendBudget,
    aiImageCount,
    instaBudget,
    googleBudget,
    facebookBudget,
    views,
    reach,
    leads,
  } = req.body;
  const nextPrice = price !== undefined ? Number(price) : Number(planData?.price) || 0;
  const nextDuration = duretion !== undefined ? Number(duretion) : Number(planData?.duretion) || 1;
  const netAdSpend = Math.round(nextPrice * 0.65);
  const nextDaily =
    dailySpendBudget !== undefined && dailySpendBudget !== null && dailySpendBudget !== ""
      ? Number(dailySpendBudget)
      : Math.round(nextDuration > 0 ? netAdSpend / nextDuration : netAdSpend);
  const nextInsta =
    instaBudget !== undefined && instaBudget !== null
      ? Number(instaBudget)
      : Math.round(nextDaily / 2);
  const nextFb =
    facebookBudget !== undefined && facebookBudget !== null
      ? Number(facebookBudget)
      : Math.round(nextDaily / 2);

  const changes = {
    advertisementTypeId,
    title,
    price,
    duretion,
    dailySpendBudget: nextDaily,
    aiImageCount,
    instaBudget: nextInsta,
    googleBudget,
    facebookBudget: nextFb,
    views,
    reach,
    leads,
  };
  // The Edit modal sends its Status toggle as `on` (older callers may send `disable`).
  const disable = requestedDisable(req.body);
  if (typeof disable === "boolean") changes.disable = disable;

  const updateData = await planService.updatePlan(planData?._id, changes);
  res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage.UPDATED,
        updateData
      )
    );
};

//  getAll

exports.getAllPlan = async (req, res) => {
  const { search, disable } = req.query;
  // page omitted (mobile / legacy) → return a large first page.
  // page present (admin pagination) → honor limit (default 10).
  const pageSpecified = req.query.page !== undefined && req.query.page !== "";
  const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
  const defaultLimit = pageSpecified ? 10 : 200;
  const limit = Math.min(
    500,
    Math.max(1, parseInt(String(req.query.limit ?? defaultLimit), 10) || defaultLimit)
  );
  const skip = (page - 1) * limit;
  let query = {};
  if (search) {
    const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    query.title = new RegExp(escaped, "i");
  }
  const adTitle = String(req.query.ad || "").trim();
  if (adTitle) {
    const adDoc = await advertisementModel.findOne({ title: adTitle }).select("_id");
    query.advertisementTypeId = adDoc?._id || new mongoose.Types.ObjectId();
  }
  if (disable !== undefined && disable !== "") {
    query.disable = disable === "true" || disable === true || disable === "1";
  }
  const findAll = await planService.getAllPlan(query, skip, limit);
  const totalCount = await planModel.countDocuments(query);
  const pageCount = Math.max(1, Math.ceil(totalCount / limit) || 1);
  // responseBuilder(status, message, data, page, pageCount) maps to
  // { page: <totalPages>, currentPage: <page> } — keep that contract.
  const payload = responseBuilder(
    apiResponseStatusCode[200],
    defaultResponseMessage.FETCHED,
    findAll,
    pageCount,
    page
  );
  payload.total = totalCount;
  payload.limit = limit;
  res.status(statusCodes.OK).json(payload);
};

//  getSingle

exports.getSinglePlan = async (req, res) => {
  let offering = await offeringsModel.find({ planId: req.plan?._id });
  req.plan._doc.offering = offering;
  req.plan._doc.views = null;
  req.plan._doc.reach = null;
  req.plan._doc.leads = null;
  res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage.FETCHED,
        req.plan
      )
    );
};
//  disable

exports.disablePlan = async (req, res) => {
  // Set the state the admin asked for; with neither `disable` nor `on` sent, flip it (old callers).
  const disable = requestedDisable(req.body);
  if (disable === null) return refuse(res, STATUS_PROBLEM);
  const updateDisable = await planService.disablePlan(req.plan, disable);
  res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        updateDisable.disable
          ? defaultResponseMessage.DISABLED
          : defaultResponseMessage.ENABLED,
        updateDisable
      )
    );
};

exports.deletePlan = async (req, res) => {
  const planId = req.plan?._id || req.params.planId;
  const deleted = await planService.deletePlan(planId);
  res
    .status(statusCodes.OK)
    .json(
      responseBuilder(
        apiResponseStatusCode[200],
        defaultResponseMessage.DELETED,
        deleted
      )
    );
};
