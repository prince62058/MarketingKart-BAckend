const express = require("express");
const controller = require("../controllers/faqController");
const router = express.Router();
const { faqMid } = require("../middlewares/faqMidd");
const { authUser, adminOnly } = require("../middlewares/authMidd");
const { requirePermission } = require("../middlewares/adminPermission");
const asyncHandler = require("../utils/asyncHandler");

router.post(
  "/faq/createFaq",
  ...adminOnly,
  requirePermission("FAQ"),
  asyncHandler(controller.createFaq)
);
router.get(
  "/faq/getAllfaq",
  asyncHandler(authUser),
  asyncHandler(controller.getAllFaqs)
);
router.get(
  "/faq/getDetailsFaq/:faqId",
  asyncHandler(authUser),
  asyncHandler(faqMid),
  asyncHandler(controller.getDetailsFaq)
);
router.put(
  "/faq/disableFaq/:faqId",
  ...adminOnly,
  requirePermission("FAQ"),
  asyncHandler(faqMid),
  asyncHandler(controller.disableFaqs)
);
router.put(
  "/faq/updatefaq/:faqId",
  ...adminOnly,
  requirePermission("FAQ"),
  asyncHandler(faqMid),
  asyncHandler(controller.updateFaqs)
);
router.delete(
  "/faq/deleteFaq/:faqId",
  ...adminOnly,
  requirePermission("FAQ"),
  asyncHandler(faqMid),
  asyncHandler(controller.deleteFaq)
);
module.exports = router;
