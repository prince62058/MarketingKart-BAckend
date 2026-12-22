const path = require("path");
const reelSampleModel = require("../models/reelSampleModel");
const { deleteFileFromObjectStorage } = require("../middlewares/multer");
const spacesClient = require("../utils/spacesClient");
const { queuePhoneCopy } = require("../services/reelPhoneCopyService");

const SLOTS = [1, 2, 3];
const KINDS = ["ugc", "ai"];
const MEDIA = ["video", "thumbnail", "phoneVideo"];

let indexesReady = false;
async function ensureIndexes() {
  if (indexesReady) return;
  try {
    await reelSampleModel.collection.dropIndex("slot_1");
  } catch (_) {
    // The first version indexed slot alone. UGC and AI each need slots 1–3.
  }
  await reelSampleModel.syncIndexes();
  indexesReady = true;
}

const present = (kind, slot, row) => ({
  kind,
  slot,
  title: (row && row.title) || `Sample ${slot}`,
  // The original until its phone copy is ready.
  video: (row && (row.phoneVideo || row.video)) || "",
  thumbnail: (row && row.thumbnail) || "",
});

const target = (req) => {
  const kind = String(req.params.kind || "").toLowerCase();
  const slot = Number(req.params.slot);
  return { kind, slot, valid: KINDS.includes(kind) && SLOTS.includes(slot) };
};

// Once the new reel or cover is saved, the one it replaced is not shown anywhere: remove it from Spaces.
const dropReplacedMedia = (previous, saved) => {
  for (const field of MEDIA) {
    const old = previous && previous[field];
    if (old && old !== ((saved && saved[field]) || "")) {
      deleteFileFromObjectStorage(old).catch(() => {});
    }
  }
};

exports.listReelSamples = async (req, res) => {
  await ensureIndexes();
  const rows = await reelSampleModel.find({ kind: { $in: KINDS }, slot: { $in: SLOTS } }).lean();
  const data = [];
  for (const kind of KINDS) {
    for (const slot of SLOTS) {
      const row = rows.find((item) => item.kind === kind && item.slot === slot);
      data.push(present(kind, slot, row));
    }
  }
  res.json({ success: true, message: "Reel samples fetched", data });
};

// Saves a new reel, cover and/or title on one sample and removes the media it replaced.
async function storeSample(kind, slot, { video, thumbnail, title }) {
  const update = {};
  if (video) Object.assign(update, { video, phoneVideo: "", phoneTries: 0 });
  if (thumbnail) update.thumbnail = thumbnail;
  if (title) update.title = title;
  const previous = video || thumbnail ? await reelSampleModel.findOne({ kind, slot }).lean() : null;

  // A path may appear in $set or $setOnInsert, never both: MongoDB refuses the whole update.
  const onInsert = { kind, slot };
  if (!title) onInsert.title = `Sample ${slot}`;
  const saved = await reelSampleModel.findOneAndUpdate(
    { kind, slot },
    { $set: update, $setOnInsert: onInsert },
    { new: true, upsert: true }
  );
  dropReplacedMedia(previous, saved);
  if (video) queuePhoneCopy(kind, slot);
  return saved;
}

exports.saveReelSample = async (req, res) => {
  await ensureIndexes();
  const { kind, slot, valid } = target(req);
  if (!valid) {
    return res.status(400).json({ success: false, message: "Choose UGC or AI, and sample 1, 2, or 3." });
  }

  const video = req.files?.video?.[0]?.location;
  const thumbnail = req.files?.thumbnail?.[0]?.location;
  const title = typeof req.body.title === "string" ? req.body.title.trim().slice(0, 60) : "";

  if (!video && !thumbnail && !title) {
    return res.status(400).json({ success: false, message: "Add a title or upload a vertical reel." });
  }

  const saved = await storeSample(kind, slot, { video, thumbnail, title });
  res.json({
    success: true,
    message: "Sample saved. It shows on that reel in the app now.",
    data: present(kind, slot, saved),
  });
};

/* ---------- Uploads of any size, sent in parts straight to object storage ---------- */

const MIB = 1024 * 1024;
const MIN_PART = 8 * MIB;
const MAX_PART = 64 * MIB;
const MAX_PARTS = 10000;
exports.MAX_PART_BYTES = MAX_PART;
const UPLOAD_TYPES = {
  video: { "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm" },
  thumbnail: { "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png", "image/webp": ".webp" },
};

// Parts grow with the file so a very large reel still fits in S3's 10,000 parts.
const partSizeFor = (size) => Math.min(MAX_PART, Math.max(MIN_PART, Math.ceil(size / (MAX_PARTS - 1) / MIB) * MIB));

// Every upload key names the sample it was started for, so parts and the finished file can only
// land on that sample and only inside the reels folder.
const keyFor = (key, kind, slot) =>
  typeof key === "string" && new RegExp(`(^|/)REELS/${kind}${slot}_[A-Za-z0-9_.-]+$`).test(key) ? key : null;
const uploadIdOf = (req) => {
  const id = String(req.params.uploadId || "");
  return id && id.length <= 1024 && !/[\s/]/.test(id) ? id : null;
};

const safeBase = (fileName) =>
  path
    .basename(String(fileName || "reel"), path.extname(String(fileName || "")))
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_.]+|[_.]+$/g, "")
    .slice(0, 60) || "reel";

const storageError = (res, error, fallback) => {
  const code = error && (error.code || error.name);
  if (code === "NoSuchUpload") {
    return res.status(410).json({ success: false, message: "This upload expired or was cancelled. Choose the file again." });
  }
  if (code === "InvalidPart" || code === "InvalidPartOrder" || code === "EntityTooSmall") {
    return res.status(400).json({ success: false, message: "Some parts of the file did not arrive. Upload it again." });
  }
  console.error(`[REELS] ${fallback}: ${error && error.message}`);
  return res.status(502).json({ success: false, message: `${fallback}. Try again.` });
};

exports.startReelUpload = async (req, res) => {
  const { kind, slot, valid } = target(req);
  if (!valid) return res.status(400).json({ success: false, message: "Choose UGC or AI, and sample 1, 2, or 3." });
  const field = String(req.body?.field || "");
  const types = UPLOAD_TYPES[field];
  if (!types) return res.status(400).json({ success: false, message: "Upload a video or a cover." });
  const mimetype = String(req.body?.mimetype || "").toLowerCase();
  const ext = types[mimetype];
  if (!ext) {
    return res.status(400).json({
      success: false,
      message: field === "video" ? "Use an MP4, MOV or WEBM video." : "Use a JPG, PNG or WEBP image.",
    });
  }
  const size = Number(req.body?.size);
  if (!Number.isSafeInteger(size) || size <= 0) {
    return res.status(400).json({ success: false, message: "This file is empty." });
  }
  if (size > MAX_PART * MAX_PARTS) {
    return res.status(400).json({ success: false, message: "This file is too large to store." });
  }

  const publicId = `${kind}${slot}_${Date.now()}_${safeBase(req.body?.fileName)}${ext}`;
  try {
    const { uploadId, key } = await spacesClient.startMultipart({ folder: "MARKETINGKART/REELS", publicId, mimetype });
    const partSize = partSizeFor(size);
    return res.json({
      success: true,
      message: "Upload started",
      data: { uploadId, key, partSize, parts: Math.ceil(size / partSize) },
    });
  } catch (error) {
    return storageError(res, error, "Storage did not accept the upload");
  }
};

exports.putReelUploadPart = async (req, res) => {
  const { kind, slot, valid } = target(req);
  const key = valid ? keyFor(req.query.key, kind, slot) : null;
  const uploadId = uploadIdOf(req);
  const partNumber = Number(req.params.partNumber);
  if (!key || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
    return res.status(400).json({ success: false, message: "This part does not belong to an upload on this sample." });
  }
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ success: false, message: "This part arrived empty." });
  }
  try {
    const etag = await spacesClient.uploadPart({ key, uploadId, partNumber, body: req.body });
    return res.json({ success: true, message: "Part stored", data: { partNumber, etag } });
  } catch (error) {
    return storageError(res, error, "Storage did not take this part");
  }
};

exports.completeReelUpload = async (req, res) => {
  await ensureIndexes();
  const { kind, slot, valid } = target(req);
  const key = valid ? keyFor(req.body?.key, kind, slot) : null;
  const uploadId = uploadIdOf(req);
  const field = String(req.body?.field || "");
  const parts = Array.isArray(req.body?.parts) ? req.body.parts : [];
  const clean = parts
    .map((p) => ({ partNumber: Number(p && p.partNumber), etag: String((p && p.etag) || "") }))
    .filter((p) => Number.isInteger(p.partNumber) && p.partNumber >= 1 && p.partNumber <= MAX_PARTS && p.etag && p.etag.length <= 200)
    .sort((a, b) => a.partNumber - b.partNumber);
  if (!key || !uploadId || !UPLOAD_TYPES[field] || !clean.length || clean.length !== parts.length || clean.some((p, i) => p.partNumber !== i + 1)) {
    return res.status(400).json({ success: false, message: "This upload is incomplete. Upload the file again." });
  }

  let url;
  try {
    url = await spacesClient.completeMultipart({ key, uploadId, parts: clean });
  } catch (error) {
    return storageError(res, error, "Storage could not finish the file");
  }
  const saved = await storeSample(kind, slot, { [field]: url });
  return res.json({
    success: true,
    message: field === "video" ? "Reel saved. It shows on that sample in the app now." : "Cover saved.",
    data: present(kind, slot, saved),
  });
};

exports.abortReelUpload = async (req, res) => {
  const { kind, slot, valid } = target(req);
  const key = valid ? keyFor(req.query.key, kind, slot) : null;
  const uploadId = uploadIdOf(req);
  if (!key || !uploadId) return res.status(400).json({ success: false, message: "Nothing to cancel." });
  try {
    await spacesClient.abortMultipart({ key, uploadId });
  } catch (_) {
    // Already finished or already gone: either way nothing is left to cancel.
  }
  return res.json({ success: true, message: "Upload cancelled" });
};

exports.clearReelSample = async (req, res) => {
  await ensureIndexes();
  const { kind, slot, valid } = target(req);
  if (!valid) {
    return res.status(400).json({ success: false, message: "Choose UGC or AI, and sample 1, 2, or 3." });
  }

  const previous = await reelSampleModel.findOne({ kind, slot }).lean();
  const saved = previous
    ? await reelSampleModel.findOneAndUpdate({ kind, slot }, { $set: { video: "", thumbnail: "", phoneVideo: "", phoneTries: 0 } }, { new: true })
    : null;
  dropReplacedMedia(previous, saved);

  res.json({
    success: true,
    message: "Sample removed. The app shows the sample photo on that reel until you upload a new one.",
    data: present(kind, slot, saved),
  });
};
