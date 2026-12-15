// Public landing page content (marketingkart.in) and its admin editor.
//   GET  /api/landing                 public: content + company contact + FAQs (cached a minute)
//   GET  /api/landing/media?src=      public: an uploaded landing image with CORS, for the WebGL carousel
//   GET  /api/admin/landing           admin: content, defaults
//   PUT  /api/admin/landing           admin: save ({ content } or { reset: true })
//   POST /api/admin/landing/upload    admin: upload one image (JPEG/PNG), returns its URL
// Admin routes need an ADMIN account; staff need the COMPANY permission.
const express = require("express");
const axios = require("axios");
const { adminOnly } = require("../middlewares/authMidd");
const { requirePermission } = require("../middlewares/adminPermission");
const multer = require("multer");
const { uploadBuffer } = require("../utils/spacesClient");
const service = require("../services/landingPageService");

const router = express.Router();
const admin = [...adminOnly, requirePermission("COMPANY")];

// Landing media only: JPEG, PNG or WebP images and MP4 or WebM films (the hero video), checked by
// their first bytes as well as the declared type.
const IMAGE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);
const VIDEO_TYPES = new Set(["video/mp4", "video/webm"]);
const MAX_IMAGE = 12 * 1024 * 1024;
const MAX_VIDEO = 40 * 1024 * 1024;
const MEDIA_HELP = "Choose a JPG, PNG or WebP image, or an MP4 or WebM video.";
const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO, files: 1 },
  fileFilter: (_req, file, cb) => {
    const type = String(file.mimetype || "").toLowerCase();
    if (IMAGE_TYPES.has(type) || VIDEO_TYPES.has(type)) return cb(null, true);
    const error = new Error(MEDIA_HELP);
    error.status = 400;
    return cb(error, false);
  },
});
function mediaKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (buf.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
  if (buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "video/webm";
  return null;
}

const fail = (res, error) => {
  const status = error.status || 500;
  if (status >= 500) console.error("[landing]", error);
  res.status(status).json({ success: false, message: status >= 500 ? "Something went wrong" : error.message });
};

router.get("/landing", async (req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=60");
    res.json({ success: true, data: await service.publicContent() });
  } catch (error) {
    fail(res, error);
  }
});

// Only our own storage, so this never fetches an arbitrary address for a caller.
function allowedMediaHosts() {
  const hosts = new Set();
  for (const value of [process.env.DO_SPACES_CDN_URL, process.env.DO_SPACES_ENDPOINT]) {
    try {
      if (value) hosts.add(new URL(value).host);
    } catch {}
  }
  try {
    if (process.env.DO_SPACES_ENDPOINT && process.env.DO_SPACES_BUCKET) {
      hosts.add(`${process.env.DO_SPACES_BUCKET}.${new URL(process.env.DO_SPACES_ENDPOINT).host}`);
    }
  } catch {}
  return hosts;
}

router.get("/landing/media", async (req, res) => {
  let url;
  try {
    url = new URL(String(req.query.src || ""));
  } catch {
    return res.status(400).json({ success: false, message: "Invalid image address" });
  }
  if (url.protocol !== "https:" || !allowedMediaHosts().has(url.host)) {
    return res.status(400).json({ success: false, message: "This image cannot be loaded here" });
  }
  try {
    const upstream = await axios.get(url.href, { responseType: "stream", timeout: 15000, maxContentLength: 15 * 1024 * 1024, maxRedirects: 0 });
    const type = String(upstream.headers["content-type"] || "");
    if (!/^image\/(jpeg|png|webp|gif)/.test(type)) {
      upstream.data.destroy();
      return res.status(415).json({ success: false, message: "Not an image" });
    }
    res.set({ "Content-Type": type, "Cache-Control": "public, max-age=86400", "Cross-Origin-Resource-Policy": "cross-origin" });
    upstream.data.pipe(res);
  } catch (error) {
    res.status(502).json({ success: false, message: "Could not load the image" });
  }
});

router.get("/admin/landing", admin, async (req, res) => {
  try {
    res.json({ success: true, data: await service.adminContent() });
  } catch (error) {
    fail(res, error);
  }
});

router.put("/admin/landing", admin, async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.reset && (body.content === null || typeof body.content !== "object" || Array.isArray(body.content))) {
      return res.status(400).json({ success: false, message: "Send the page content to save." });
    }
    const caller = req.authUser || req.user;
    res.json({ success: true, data: await service.save(body.reset ? null : body.content, caller?._id) });
  } catch (error) {
    fail(res, error);
  }
});

router.post("/admin/landing/upload", admin, (req, res) => {
  mediaUpload.single("image")(req, res, async (error) => {
    if (error) {
      const message = error.code === "LIMIT_FILE_SIZE" ? "This file is larger than 40 MB." : error.message || "Upload failed";
      return res.status(error.status || 400).json({ success: false, message });
    }
    // The bytes decide the type; the declared type only has to agree on image vs video.
    const type = req.file && mediaKind(req.file.buffer);
    const declared = String(req.file?.mimetype || "").toLowerCase();
    if (!type || type.split("/")[0] !== declared.split("/")[0]) {
      return res.status(400).json({ success: false, message: MEDIA_HELP });
    }
    if (type.startsWith("image/") && req.file.size > MAX_IMAGE) {
      return res.status(400).json({ success: false, message: "This image is larger than 12 MB." });
    }
    try {
      const result = await uploadBuffer(req.file.buffer, { folder: "MARKETINGKART/LANDING", mimetype: type, publicId: `${Date.now()}_landing` });
      res.status(201).json({ success: true, data: { url: result.secure_url } });
    } catch (e) {
      fail(res, e);
    }
  });
});

module.exports = router;
