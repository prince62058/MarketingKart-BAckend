const express = require("express");
const router = express.Router();
const videoController = require("../controllers/VideoYoutubeController");

// Read-only. Creating, editing and deleting tutorial videos is served by videoRoute (mounted first on
// the same paths) behind the TUTORIAL_VIDEO permission; no second set of write routes lives here, so a
// change in mount order cannot open them without that permission.
router.get("/getVideos", videoController.getVideos);           // Read All
router.get("/getVideoById", videoController.getVideoById);     // Read One

module.exports = router;
