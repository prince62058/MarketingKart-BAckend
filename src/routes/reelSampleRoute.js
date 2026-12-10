const express = require("express");
const asyncHandler = require("../utils/asyncHandler");
const { adminOnly } = require("../middlewares/authMidd");
const { requirePermission } = require("../middlewares/adminPermission");
const { uploadReelMedia } = require("../middlewares/multer");
const {
  listReelSamples,
  saveReelSample,
  clearReelSample,
  startReelUpload,
  putReelUploadPart,
  completeReelUpload,
  abortReelUpload,
  MAX_PART_BYTES,
} = require("../controllers/reelSampleController");

const router = express.Router();

router.get("/reel-samples", asyncHandler(listReelSamples));
router.put(
  "/reel-samples/:kind/:slot",
  ...adminOnly,
  requirePermission("REELS"),
  uploadReelMedia.fields([{ name: "video", maxCount: 1 }, { name: "thumbnail", maxCount: 1 }]),
  asyncHandler(saveReelSample)
);
router.delete("/reel-samples/:kind/:slot", ...adminOnly, requirePermission("REELS"), asyncHandler(clearReelSample));

// Reels of any size: the admin panel sends the file in parts (8 MB and up), each stored straight
// in object storage, then finishes the upload, which saves it on the sample.
const admin = [...adminOnly, requirePermission("REELS")];
const onePart = express.raw({ type: () => true, limit: MAX_PART_BYTES + 1024 * 1024 });
router.post("/reel-samples/:kind/:slot/uploads", ...admin, asyncHandler(startReelUpload));
router.put("/reel-samples/:kind/:slot/uploads/:uploadId/parts/:partNumber", ...admin, onePart, asyncHandler(putReelUploadPart));
router.post("/reel-samples/:kind/:slot/uploads/:uploadId/complete", ...admin, asyncHandler(completeReelUpload));
router.delete("/reel-samples/:kind/:slot/uploads/:uploadId", ...admin, asyncHandler(abortReelUpload));

module.exports = router;
