const RcsPlan = require("../models/rcsPlanModel");
const rcsSettings = require("../services/rcsSettingsService");

const isAdminUser = (user) =>
  user?.userType === "ADMIN" || user?.role === "ADMIN" || user?.userType === "STAFF";

exports.createPlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can create plans" });
    }
    const plan = await RcsPlan.create(req.body);
    return res.status(201).json({ success: true, data: plan });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// A short reason for a plan edit the schema refused, instead of the raw Mongoose text.
const planInputMessage = (error) => {
  if (error?.name === "CastError") {
    return error.path === "_id" ? "That plan id is not valid." : `Check the ${error.path || "plan"} value and try again.`;
  }
  const fields = Object.keys(error?.errors || {});
  return fields.length ? `Check these fields and try again: ${fields.join(", ")}.` : "Check the plan details and try again.";
};

exports.getPlans = async (req, res) => {
  try {
    // Disabled and free (hidden) plans are only listed for the admin panel.
    const filter =
      req.query.all === "true" && isAdminUser(req.authUser || req.user)
        ? {}
        : { disable: false, monthlyPrice: { $gt: 0 } };
    const plans = await RcsPlan.find(filter).sort({ sortOrder: 1, monthlyPrice: 1 });
    return res.status(200).json({ success: true, data: plans });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.updatePlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can update plans" });
    }
    const plan = await RcsPlan.findByIdAndUpdate(req.params.planId, req.body, { new: true, runValidators: true });
    if (!plan) return res.status(404).json({ success: false, message: "Plan not found" });
    return res.status(200).json({ success: true, data: plan });
  } catch (error) {
    if (error?.name === "ValidationError" || error?.name === "CastError") {
      return res.status(400).json({ success: false, message: planInputMessage(error) });
    }
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.togglePlan = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can toggle plans" });
    }
    const plan = await RcsPlan.findById(req.params.planId);
    if (!plan) return res.status(404).json({ success: false, message: "Plan not found" });
    plan.disable = !plan.disable;
    await plan.save();
    return res.status(200).json({ success: true, data: plan });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getSettings = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can view RCS settings" });
    }
    const data = await rcsSettings.get({ fresh: true });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
};

exports.updateSettings = async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ success: false, message: "Only admins can update RCS settings" });
    }
    const data = await rcsSettings.update(req.body, req.user);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
};

exports.getCatalog = async (req, res) => {
  try {
    const data = await rcsSettings.getCatalog();
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
