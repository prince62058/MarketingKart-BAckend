const videoModel = require("../models/videoModel");
const commpanyModel = require("../models/commpanyModel");
const {deleteFileFromObjectStorage} = require('../middlewares/multer')
const { keyFromUrl, objectKey } = require("../utils/spacesClient");

// Tutorial entries mostly hold links an admin pastes in: YouTube, other sites, or files that belong to
// other features in our own bucket. Removing an entry deletes a stored file only when its URL is on our
// own Spaces CDN or bucket host and inside the tutorial-video upload folder; anything else is left alone.
const TUTORIAL_UPLOAD_FOLDER = "TUTORIAL_VIDEO";

const hostOf = (base) => {
  try {
    return base ? new URL(/^[a-z]+:\/\//i.test(base) ? base : `https://${base}`).host.toLowerCase() : null;
  } catch (_) {
    return null;
  }
};

const ownTutorialFileKey = (url) => {
  if (!url || typeof url !== "string") return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return null; // a bare key or any other text is not a link to our bucket
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const host = parsed.host.toLowerCase();
  const bucket = process.env.DO_SPACES_BUCKET;
  const onCdn = host === hostOf(process.env.DO_SPACES_CDN_URL);
  const onBucket = Boolean(bucket) && host === hostOf(process.env.DO_SPACES_ENDPOINT) && parsed.pathname.startsWith(`/${bucket}/`);
  if (!onCdn && !onBucket) return null;

  let key;
  try {
    key = keyFromUrl(url);
  } catch (_) {
    return null; // a malformed %-escape in a pasted link
  }
  // The key an upload into the tutorial folder gets, minus the placeholder file name.
  const prefix = objectKey(TUTORIAL_UPLOAD_FOLDER, "x").slice(0, -1);
  if (!key || !key.startsWith(prefix)) return null;
  if (key.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return key;
};

exports.createVideo = async (req, res) => {
  try {
    const title = req.body?.title || null;
    const videoUrl = req.files?.videoUrl?.[0]?.key || req.body?.url || null;
    const thumbnail = req.files?.thumbnail?.[0]?.key || req.body?.thumbnail || null;
    let data = await videoModel.create({
      title,
      videoUrl,
      thumbnail,
    });
    return res
      .status(200)
      .send({
        success: true,
        message: "video created successfully",
        data: data,
      });
  } catch (error) {
    return res.status(500).send({ success: false, message: error.message });
  }
};

exports.getAllVideos = async (req, res) => {
  try {
    const data = await videoModel.find().sort({ createdAt: -1 });
    return res
      .status(200)
      .send({ success: true, message: "videos fetched successfully", data });
  } catch (error) {
    return res.status(500).send({ success: false, message: error.message });
  }
};

exports.updateVideo = async (req, res) => {
  try {
    const { videoId } = req.query;
    if (!videoId) {
      return res.status(400).send({ success: false, message: "please provide valid videoId" });
    }
    const update = {};
    if (req.body?.title !== undefined) update.title = req.body.title;
    if (req.body?.url !== undefined) update.videoUrl = req.body.url;
    if (req.body?.thumbnail !== undefined) update.thumbnail = req.body.thumbnail;

    const data = await videoModel.findByIdAndUpdate(videoId, update, { new: true });
    if (!data) {
      return res.status(400).send({ success: false, message: "please provide valid videoId" });
    }
    return res
      .status(200)
      .send({ success: true, message: "video updated successfully", data });
  } catch (error) {
    return res.status(500).send({ success: false, message: error.message });
  }
};

exports.deleteVideo = async (req, res) => {
  try {
    const { videoId } = req.query;
    let data = await videoModel.findOneAndDelete({ _id: videoId });
    if(!data){
        return res.status(400).send({success:false,message:"please provide valid videoId"})
    }
    if(data){
      for (const url of [data?.videoUrl, data?.thumbnail]) {
        if (ownTutorialFileKey(url)) await deleteFileFromObjectStorage(url)
      }
    }

    let companyData = await commpanyModel.findOne().select("guideVideo");
    if(companyData){
    let guideVideo = companyData?.guideVideo;
    if(guideVideo?.length>0){
    const index = guideVideo.indexOf(videoId);
    if (index > -1) {
      // only splice guideVideo when item is found
      guideVideo.splice(index, 1); // 2nd parameter means remove one item only
    }
}
    await commpanyModel.findOneAndUpdate(
        {_id:companyData._id},
        {
            $set:{
                guideVideo:guideVideo
            }
        }
    )
    }

    return res
      .status(200)
      .send({ success: true, message: "video deleted successfully",data:data });
  } catch (error) {
    return res.status(500).send({ success: false, message: error.message });
  }
};
