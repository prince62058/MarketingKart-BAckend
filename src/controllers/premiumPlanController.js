const PremiumPlan = require("../models/premiumPlanModel");
const responseBuilder = require("../utils/responseBuilder");
const { statusCodes, apiResponseStatusCode, defaultResponseMessage } = require("../Message/defaultMessage");


// Create new Premium Plan
exports.createCategory = async (req, res) => {
  try {
    const { name, icon, value, color, darkColor, lightBg, accentBg, disclaimer, plans } = req.body;
    
    // Check if plan exists
    const existing = await PremiumPlan.findOne({ value });
    if (existing) {
      return res.status(statusCodes["Bad Request"]).json(responseBuilder(apiResponseStatusCode[400], "Premium Plan with this value already exists"));
    }

    const plan = new PremiumPlan({
      name,
      icon,
      value,
      color,
      darkColor,
      lightBg,
      accentBg,
      disclaimer,
      plans: plans || []
    });

    await plan.save();
    if (global.io) {
      global.io.emit("premiumPlansUpdated", { action: "create", plan });
    }
    return res.status(statusCodes.Created).json(responseBuilder(apiResponseStatusCode[201], "Premium Plan created successfully", plan));
  } catch (error) {
    return res.status(statusCodes["Internal Server Error"]).json(responseBuilder(apiResponseStatusCode[500], error.message));
  }
};


// Get all Premium Plans (Admin should see all)
exports.getAllCategories = async (req, res) => {
  try {
    const categories = await PremiumPlan.find({});
    return res.status(statusCodes.OK).json(responseBuilder(apiResponseStatusCode[200], "Premium Plans fetched successfully", categories));
  } catch (error) {
    return res.status(statusCodes["Internal Server Error"]).json(responseBuilder(apiResponseStatusCode[500], error.message));
  }
};


const DUPLICATE_VALUE = "Premium Plan with this value already exists";

const badRequest = (res, message) =>
  res.status(statusCodes["Bad Request"]).json(responseBuilder(apiResponseStatusCode[400], message));

// responseBuilder only marks the codes it knows as failures, so a 409 sets success itself.
const conflict = (res, message) =>
  res.status(409).json({ ...responseBuilder("Conflict", message), success: false });

// A field sent on purpose but left empty (a key that is absent is simply not changed).
const sentBlank = (field) => field !== undefined && (field === null || String(field).trim() === "");

// Turns a Mongoose ValidationError into a short line the admin can act on.
const fieldLabel = (path) => {
  const tier = /^plans\.(\d+)\.(\w+)$/.exec(path);
  if (tier) return `tier ${Number(tier[1]) + 1} ${tier[2]}`;
  if (path === "plans") return "tiers";
  if (path === "value") return "identifier (slug)";
  return path;
};
const validationMessage = (error) => {
  const fields = Object.keys(error.errors || {}).map(fieldLabel);
  return fields.length
    ? `Check these fields and try again: ${[...new Set(fields)].join(", ")}.`
    : "Check the plan details and try again.";
};

// Update Premium Plan (including plans)
exports.updateCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, icon, value, status, color, darkColor, lightBg, accentBg, disclaimer, plans } = req.body;

    if (sentBlank(name)) return badRequest(res, "Give the plan a name.");
    if (sentBlank(value)) return badRequest(res, "Give the plan an identifier (slug).");
    if (value !== undefined && typeof value !== "string") {
      return badRequest(res, "The identifier (slug) must be text.");
    }
    const nextName = typeof name === "string" ? name.trim() : name;
    const nextValue = typeof value === "string" ? value.trim() : value;

    if (nextValue !== undefined) {
      const taken = await PremiumPlan.findOne({ value: nextValue, _id: { $ne: id } }).select("_id");
      if (taken) return conflict(res, DUPLICATE_VALUE);
    }

    const plan = await PremiumPlan.findByIdAndUpdate(
      id,
      { name: nextName, icon, value: nextValue, status, color, darkColor, lightBg, accentBg, disclaimer, plans },
      { new: true, runValidators: true }
    );

    if (!plan) {
      return res.status(statusCodes["Not Found"]).json(responseBuilder(apiResponseStatusCode[404], "Premium Plan not found"));
    }

    if (global.io) {
      global.io.emit("premiumPlansUpdated", { action: "update", plan });
    }

    return res.status(statusCodes.OK).json(responseBuilder(apiResponseStatusCode[200], "Premium Plan updated successfully", plan));
  } catch (error) {
    if (error?.code === 11000) return conflict(res, DUPLICATE_VALUE);
    if (error?.name === "ValidationError") return badRequest(res, validationMessage(error));
    if (error?.name === "CastError") {
      if (error.path === "_id") return badRequest(res, "That Premium Plan id is not valid.");
      return badRequest(
        res,
        error.path ? `Check this field and try again: ${fieldLabel(error.path)}.` : "Check the plan details and try again."
      );
    }
    return res.status(statusCodes["Internal Server Error"]).json(responseBuilder(apiResponseStatusCode[500], error.message));
  }
};


// Delete Premium Plan
exports.deleteCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const plan = await PremiumPlan.findByIdAndDelete(id);
    
    if (!plan) {
      return res.status(statusCodes["Not Found"]).json(responseBuilder(apiResponseStatusCode[404], "Premium Plan not found"));
    }

    if (global.io) {
      global.io.emit("premiumPlansUpdated", { action: "delete", id });
    }

    return res.status(statusCodes.OK).json(responseBuilder(apiResponseStatusCode[200], "Premium Plan deleted successfully"));
  } catch (error) {
    return res.status(statusCodes["Internal Server Error"]).json(responseBuilder(apiResponseStatusCode[500], error.message));
  }
};

