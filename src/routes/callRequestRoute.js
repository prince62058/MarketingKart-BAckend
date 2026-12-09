const {
  createCall,
  listCallRequest,
  updateCallRequestStatus,
  assignCallRequest,
  deleteFollowUp,
  deleteCallRequest,
  pushFollowUp,
  autoAssignAll
} = require("../controllers/callRequestController");
const express = require("express");
const { userMid } = require("../middlewares/userMidd");
const { authUser, adminOnly } = require("../middlewares/authMidd");
const { requirePermission } = require("../middlewares/adminPermission");
const router = express.Router();

const asyncHandler = require("../utils/asyncHandler");

// The admin panel's Call Request page: staff need the CALL_REQUEST permission.
const manageCallRequests = [...adminOnly, requirePermission("CALL_REQUEST")];

router.post("/createCall/:userId", asyncHandler(authUser), asyncHandler(userMid), createCall);
router.get("/listCallRequest", manageCallRequests, listCallRequest);
router.put("/updateCallRequestStatus", manageCallRequests, updateCallRequestStatus);
router.put("/pushFollowUp", manageCallRequests, asyncHandler(pushFollowUp));
router.put("/assignCallRequest", manageCallRequests, assignCallRequest);
router.delete("/deleteFollowUp", manageCallRequests, deleteFollowUp);
router.delete("/deleteCallRequest", manageCallRequests, deleteCallRequest);
router.put("/autoAssignAllCallRequests", manageCallRequests, autoAssignAll);

module.exports = router;
