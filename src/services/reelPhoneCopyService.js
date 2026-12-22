// Reels are uploaded as camera or editor masters: 4K at 60 fps and up to 150 Mbps. Phones cannot
// stream that, and most cannot decode it at all. So each sample reel gets a phone copy (720p,
// 30 fps, about 3 Mbps, H.264), made in the background, and the app is given that copy.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const reelSampleModel = require("../models/reelSampleModel");
const spacesClient = require("../utils/spacesClient");

const MAX_TRIES = 3;
const MAX_FPS = 30;
const CONVERT_TIMEOUT = 45 * 60 * 1000;

function run(binary, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    try {
      os.setPriority(child.pid, 15); // API requests come before a conversion
    } catch (_) {
      // Not every host allows it; the conversion still runs.
    }
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out = (out + d).slice(-20000); });
    child.stderr.on("data", (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(binary)} stopped (${signal || code}): ${err.trim()}`));
    });
  });
}

async function framesPerSecond(file) {
  const ffprobe = require("@ffprobe-installer/ffprobe").path;
  const out = await run(
    ffprobe,
    ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate", "-of", "csv=p=0", file],
    60 * 1000
  );
  const [top, bottom] = out.trim().split("/").map(Number);
  return top > 0 && bottom > 0 ? top / bottom : 0;
}

// Shrinks a video to a file any phone can stream. The short side becomes 720 px at most, so
// vertical and landscape reels both keep their shape.
async function makePhoneCopy(input, output) {
  const ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
  const fps = await framesPerSecond(input);
  const filters = ["scale=w='if(gt(iw,ih),-2,2*trunc(min(720,iw)/2))':h='if(gt(iw,ih),2*trunc(min(720,ih)/2),-2)'"];
  if (!fps || fps > MAX_FPS + 0.5) filters.unshift(`fps=${MAX_FPS}`);
  await run(
    ffmpeg,
    [
      "-nostdin", "-y", "-loglevel", "error", "-threads", "2", "-i", input,
      "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-sn", "-dn",
      "-vf", filters.join(","),
      "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-crf", "22", "-maxrate", "3M", "-bufsize", "6M",
      "-pix_fmt", "yuv420p", "-profile:v", "high", "-level", "4.0", "-g", "60",
      "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "44100",
      "-movflags", "+faststart", output,
    ],
    CONVERT_TIMEOUT
  );
}

async function convertSample(kind, slot) {
  const waiting = { kind, slot, video: { $nin: ["", null] }, phoneVideo: { $in: ["", null] } };
  // The try is counted before the work, so a video that brings the server down is not retried forever.
  const row = await reelSampleModel
    .findOneAndUpdate(
      { ...waiting, $or: [{ phoneTries: { $exists: false } }, { phoneTries: { $lt: MAX_TRIES } }] },
      { $inc: { phoneTries: 1 } },
      { new: true }
    )
    .lean();
  if (!row) return null;

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reel-"));
  try {
    const master = path.join(dir, "master");
    const copy = path.join(dir, "phone.mp4");
    await spacesClient.downloadToFile(row.video, master);
    await makePhoneCopy(master, copy);
    const stored = await spacesClient.uploadBuffer(await fs.promises.readFile(copy), {
      folder: "MARKETINGKART/REELS",
      publicId: `${kind}${slot}_${Date.now()}_phone.mp4`,
      mimetype: "video/mp4",
    });
    // Only if the sample still shows the reel this copy was made from.
    const saved = await reelSampleModel.updateOne({ kind, slot, video: row.video }, { $set: { phoneVideo: stored.secure_url } });
    if (!saved.matchedCount) {
      await spacesClient.deleteByUrl(stored.secure_url);
      return null;
    }
    console.log(`[REELS] ${kind} sample ${slot}: phone copy ready (${(stored.bytes / 1048576).toFixed(1)} MB)`);
    return stored.secure_url;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// One at a time: a 4K conversion is heavy, and the API shares this machine.
let queue = Promise.resolve();
function queuePhoneCopy(kind, slot) {
  queue = queue.then(() =>
    convertSample(kind, slot).catch((error) => {
      console.error(`[REELS] ${kind} sample ${slot}: no phone copy, the app keeps the original: ${error.message}`);
      return null;
    })
  );
  return queue;
}

// Reels saved before phone copies existed, or whose conversion was cut off by a restart.
async function queueMissingPhoneCopies() {
  const rows = await reelSampleModel
    .find({ video: { $nin: ["", null] }, phoneVideo: { $in: ["", null] } })
    .select("kind slot")
    .lean();
  for (const row of rows) queuePhoneCopy(row.kind, row.slot);
  return rows.length;
}

module.exports = { makePhoneCopy, queuePhoneCopy, queueMissingPhoneCopies };
