const express = require("express");
const controller = require("../controllers/businessCategoryController");
const router = express.Router();
const { categoryMid } = require("../middlewares/businessCategoryMid");
const { upload } = require("../middlewares/multer");
const { authUser, adminOnly } = require("../middlewares/authMidd");
const asyncHandler = require("../utils/asyncHandler");
const { requirePermission } = require("../middlewares/adminPermission");

router.post(
  "/category/createCategory",
  ...adminOnly,
  requirePermission("CATEGORY"),
  upload.single("icon"),
  asyncHandler(controller.createCategory)
);
router.get(
  "/category/getAllCategory",
  asyncHandler(controller.getAllCategory)
);

router.get(
  "/category/getAllPCategory",
  asyncHandler(controller.getAllPCategory)
);

router.get(
  "/category/getCategoryById/:categoryId",
  asyncHandler(categoryMid),
  asyncHandler(controller.getCategoryById)
);
router.put(
  "/category/updateCategory/:categoryId",
  ...adminOnly,
  requirePermission("CATEGORY"),
  asyncHandler(categoryMid),
  upload.single("icon"),
  asyncHandler(controller.updateCategory)
);
router.put(
  "/category/disbaleCategory/:categoryId",
  ...adminOnly,
  requirePermission("CATEGORY"),
  asyncHandler(categoryMid),
  asyncHandler(controller.disableCategory)
);

module.exports = router;
