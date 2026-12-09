const express = require("express");
const {
  createAdvertisement,
  disableAdvertisement,
  getAllAdvertisements,
  getSingleAdvertisement,
  updateAdvertisement,
  getEstimates,
} = require("../controllers/advertisementController");
const { authUser, adminOnly } = require("../middlewares/authMidd");
const { requirePermission } = require("../middlewares/adminPermission");
const { advertisementMid } = require("../middlewares/advertisementMidd");
const { upload } = require("../middlewares/multer");
const asyncHandler = require("../utils/asyncHandler");

const router = express.Router();

// Ad objectives decide what every campaign and package is built on, so only the admin panel's
// Advertisement page (staff with ADVERTISEMENT) may create, change or remove them. The checks run
// before multer so a refused request never uploads a file.
const manageAds = [...adminOnly, requirePermission("ADVERTISEMENT")];

router.get(
  "/advertisement/getSingleAdvertisment/:advertisementId",
  asyncHandler(authUser),
  asyncHandler(advertisementMid),
  asyncHandler(getSingleAdvertisement)
);
router.get(
  "/advertisement/getAllAdvertisment",

  asyncHandler(getAllAdvertisements)
);
router.post(
  "/advertisement/createAdvertisment",
  ...manageAds,
  upload.single("image"),
  asyncHandler(createAdvertisement)
);
router.put(
  "/advertisement/updateAdvertisment/:advertisementId",
  ...manageAds,
  asyncHandler(advertisementMid),
  upload.single("image"),
  asyncHandler(updateAdvertisement)
);
router.put(
  "/advertisement/disableAdvertisment/:advertisementId",
  ...manageAds,
  asyncHandler(advertisementMid),
  asyncHandler(disableAdvertisement)
);
router.get(
  "/advertisement/getEstimates/:advertisementId",
  asyncHandler(authUser),
  asyncHandler(advertisementMid),
  asyncHandler(getEstimates)
);

router.delete(
  "/advertisement/deleteAdvertisment/:advertisementId",
  ...manageAds,
  asyncHandler(advertisementMid),
  asyncHandler(require("../controllers/advertisementController").deleteAdvertisement)
);

module.exports = router;
