const callRequestModel = require("../models/callRequestModel");
const userModel = require("../models/userModel");
const businessModel = require("../models/businessModel");
const cron = require("node-cron");
const { assignCallToStaff, distributeUnassignedCalls } = require("../services/autoAssignService");

// The panel's date filter sends plain YYYY-MM-DD days, meant as Indian calendar days: a start date
// counts from that midnight and an end date through its last millisecond. Other values are read as
// given; one that is not a date is ignored rather than turned into a filter that matches nothing.
const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const IST_OFFSET_MS = 330 * 60 * 1000;
const parseDateBound = (value, endOfDay) => {
  if (!value) return null;
  const text = String(value).trim();
  if (BARE_DATE.test(text)) {
    const date = new Date(`${text}T${endOfDay ? "23:59:59.999" : "00:00:00"}+05:30`);
    // Date rolls a day such as 2026-02-31 over into March; only a real calendar day counts.
    if (Number.isNaN(date.getTime())) return null;
    return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10) === text ? date : null;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
};

exports.createCall = async (req, res) => {
  const { userId } = req.params;
  const { businessId } = req.body || {};
  try {
    const user = await userModel.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found !",
      });
    }
    if (user.callRequest == true) {
      return res.status(429).json({
        success: false,
        message: "You have already used it today. Try again after 12 AM.",
      });
    }

    // The caller (checked by userMid) may only attach a business they can act on.
    if (businessId && !(await require("../helpers/businessAccess").canAccessBusiness(req.authUser || user, businessId))) {
      return res.status(403).json({ success: false, message: "You do not have access to this business" });
    }
    let resolvedBusinessId = businessId;
    if (!resolvedBusinessId) {
      const biz = await businessModel.findOne({ userId, disable: false }).sort({ createdAt: -1 });
      if (biz) resolvedBusinessId = biz._id;
    }

    const data = await callRequestModel.create({
      userId,
      ...(resolvedBusinessId && { businessId: resolvedBusinessId }),
    });
    
    // Auto assignment
    await assignCallToStaff(data._id);

    await userModel.findByIdAndUpdate(
      userId,
      { callRequest: true },
      { new: true },
    );
    
    // Fetch updated data with assignedStaff & business populated
    const updatedData = await callRequestModel
      .findById(data._id)
      .populate("userId", "name email mobile")
      .populate("businessId", "businessName businessContact businessEmail")
      .populate("assignedStaff", "name email mobile");

    res.status(201).json({
      success: true,
      message: "Create Call is successfuly",
      data: updatedData,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
exports.listCallRequest = async (req, res) => {
  const { page = 1, limit = 20, userId, sort = -1, staffId, startDate, endDate, status, search } = req.query;
  const skip = (page - 1) * limit;
  // Either end of the range may be set on its own.
  const fromDate = parseDateBound(startDate, false);
  const toDate = parseDateBound(endDate, true);
  const filter = {
    ...(userId && { userId }),
    ...(staffId && { assignedStaff: staffId }),
    ...(status && { status }),
    ...((fromDate || toDate) && {
      createdAt: {
        ...(fromDate && { $gte: fromDate }),
        ...(toDate && { $lte: toDate }),
      },
    }),
  };
  try {
    const rawData = await callRequestModel
      .find(filter)
      .populate("userId", "-otp -otp2 -password")
      .populate("businessId", "-metaAccessToken -pageAccessToken")
      .populate({ path: "assignedStaff", populate: { path: "userId", select: "name email mobile" } })
      .populate("statusUpdatedBy", "name image mobile")
      .sort({ createdAt: parseInt(sort) })
      .skip(skip)
      .limit(limit)
      .lean();

    // Enrich missing business data so customer name, email, phone are properly resolved
    const data = await Promise.all(
      rawData.map(async (call) => {
        let business = call.businessId;
        if (!business && call.userId?._id) {
          business = await businessModel
            .findOne({ userId: call.userId._id, disable: false })
            .select("businessName businessEmail businessContact businessImage")
            .sort({ createdAt: -1 })
            .lean();
        }
        return {
          ...call,
          businessId: business || null,
        };
      })
    );

    const total = await callRequestModel.countDocuments(filter);
    res.status(200).json({
      success: true,
      message: "Call Request List is fetched",
      data: data,
      currentPage: page,
      page: Math.ceil(total / limit),
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
exports.updateCallRequestStatus = async (req, res) => {
  const { callRequestId } = req.query;
  const { status } = req.body;
  try {
    const call = await callRequestModel.findById(callRequestId);
    if (!call) {
      return res.status(404).json({
        success: false,
        message: "callRequestId not found",
      });
    }

    const data = await callRequestModel.findByIdAndUpdate(
      { _id: callRequestId },
      { 
        status: status,
        ...(status && {
          statusUpdatedAt: new Date(),
          statusUpdatedBy: req.user?._id || req.body?.userId // Use req.user if available, fallback for safety
        })
      },
      { new: true },
    );
    res.status(201).json({
      success: true,
      message: "Status Update Successfully",
      data: data,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.pushFollowUp = async (req, res) => {
  const { callId } = req.query;
  const { scheduledTime, notes } = req.body;

  if (!scheduledTime) {
    return res.status(400).json({ message: "scheduledTime is required." });
  }

  try {
    const updatedCallRequest = await callRequestModel.findByIdAndUpdate(
      callId,
      {
        $push: {
          followUps: {
            scheduledTime,
            notes,
          },
        },
      },
      { new: true, runValidators: true },
    );

    if (!updatedCallRequest) {
      return res.status(404).json({ message: "Call Request not found." });
    }

    res.status(200).json({
      success: true,
      message: "Follow-up added successfully.",
      data: updatedCallRequest,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.assignCallRequest = async (req, res) => {
  const { callId } = req.query;
  const { staffId } = req.body;

  try {
    const updatedCallRequest = await callRequestModel.findByIdAndUpdate(
      callId,
      {
        assignedStaff: staffId,
        isAssigned: true,
      },
      { new: true },
    );

    if (!updatedCallRequest) {
      return res.status(404).json({
        success: false,
        message: "Call Request not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Staff assigned successfully",
      data: updatedCallRequest,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.autoAssignAll = async (req, res) => {
  try {
    const assignedCount = await distributeUnassignedCalls();
    res.status(200).json({
      success: true,
      message: `${assignedCount} call requests assigned successfully`,
      assignedCount
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.deleteFollowUp = async (req, res) => {
  const { callId, noteId } = req.query;

  try {
    const updatedCallRequest = await callRequestModel.findByIdAndUpdate(
      callId,
      {
        $pull: {
          followUps: { _id: noteId },
        },
      },
      { new: true },
    );

    if (!updatedCallRequest) {
      return res.status(404).json({
        success: false,
        message: "Call Request not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Note deleted successfully",
      data: updatedCallRequest,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.deleteCallRequest = async (req, res) => {
  const { callId } = req.query;

  try {
    const data = await callRequestModel.findByIdAndDelete(callId);

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Call Request not found",
      });
    }

    res.status(200).json({
      success: true,
      message: "Call Request deleted successfully",
      data: data,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

const resetCallRequests = async () => {
  try {
    await userModel.updateMany({}, { $set: { callRequest: false } });
    console.log("Successfully reset callRequest for all users");
  } catch (error) {
    console.error("Error resetting callRequest:", error);
  }
};

// Schedule the function to run every day at 12:00 AM
cron.schedule(
  "0 0 * * *",
  () => {
    console.log("Running resetCallRequests at 12:00 AM IST");
    resetCallRequests();
  },
  {
    timezone: "Asia/Kolkata",
  },
);
