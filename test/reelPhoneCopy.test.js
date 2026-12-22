// A sample reel arrives as a 4K 60 fps master; the app must be given a copy a phone can stream.
// Runs the real app and the real ffmpeg against a throwaway mongod and in-memory storage.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
const ffprobe = require("@ffprobe-installer/ffprobe").path;
let h;
let dir;
let service;
let model;
let spaces;
let deleted;

const makeClip = (name, size, rate, { audio = true } = {}) => {
  const file = path.join(dir, name);
  execFileSync(ffmpeg, [
    "-y", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}:duration=1`,
    ...(audio ? ["-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac"] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-pix_fmt", "yuv420p", file,
  ]);
  return file;
};
const probe = (file) =>
  JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]).toString());
const store = (key, file) => {
  globalThis.__fakeSpaces.stored.set(key, fs.readFileSync(file));
  return `https://cdn.test/${key}`;
};
const listed = async (kind, slot) =>
  (await (await fetch(`${h.base}/api/reel-samples`)).json()).data.find((s) => s.kind === kind && s.slot === slot);

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reel-test-"));
  if (skip) return;
  h = await bootSecurityHarness();
  service = require("../src/services/reelPhoneCopyService");
  model = require("../src/models/reelSampleModel");
  spaces = require("../src/utils/spacesClient");
  deleted = globalThis.__fakeSpaces.deleted;
});

after(async () => {
  if (h) await h.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a 4K 60 fps vertical reel becomes 720p at 30 fps that starts before it is fully loaded", async () => {
  const { makePhoneCopy } = require("../src/services/reelPhoneCopyService");
  const out = path.join(dir, "out.mp4");
  await makePhoneCopy(makeClip("4k.mp4", "2160x3840", 60), out);
  const info = probe(out);
  const video = info.streams.find((s) => s.codec_type === "video");
  assert.deepEqual([video.codec_name, video.width, video.height, video.avg_frame_rate, video.pix_fmt], ["h264", 720, 1280, "30/1", "yuv420p"]);
  assert.ok(video.level <= 40, `level ${video.level}`);
  assert.ok(info.streams.some((s) => s.codec_name === "aac"));
  const bytes = fs.readFileSync(out);
  assert.ok(bytes.indexOf("moov") < bytes.indexOf("mdat"), "the index comes before the video data");
});

test("landscape, small and silent reels keep their shape and are never enlarged", async () => {
  const { makePhoneCopy } = require("../src/services/reelPhoneCopyService");
  const out = path.join(dir, "out2.mp4");
  await makePhoneCopy(makeClip("wide.mp4", "1920x1080", 24), out);
  let video = probe(out).streams[0];
  assert.deepEqual([video.width, video.height, video.avg_frame_rate], [1280, 720, "24/1"]);
  await makePhoneCopy(makeClip("small.mov", "360x640", 30, { audio: false }), out);
  const info = probe(out);
  assert.equal(info.streams.length, 1);
  assert.deepEqual([info.streams[0].width, info.streams[0].height], [360, 640]);
});

test("the app gets the original first, then the phone copy; a new reel starts over", { skip }, async () => {
  const video = store("MarketingKart/REELS/ugc1_1_a.mp4", makeClip("a.mp4", "1080x1920", 60));
  await model.create({ kind: "ugc", slot: 1, title: "Sample 1", video });
  assert.equal((await listed("ugc", 1)).video, video);

  assert.equal(await service.queueMissingPhoneCopies(), 1);
  await service.queuePhoneCopy("ugc", 1);
  const copy = (await listed("ugc", 1)).video;
  assert.match(copy, /REELS\/ugc1_\d+_phone\.mp4$/);
  assert.equal((await model.findOne({ kind: "ugc", slot: 1 }).lean()).video, video, "the original is kept");
  assert.equal(await service.queueMissingPhoneCopies(), 0);

  const fixtures = require("./helpers/securityFixtures");
  const authorization = `Bearer ${fixtures.tokenFor(await fixtures.makeAdmin())}`;
  const gone = await fetch(`${h.base}/api/reel-samples/ugc/1`, { method: "DELETE", headers: { authorization } });
  assert.equal(gone.status, 200);
  assert.equal((await listed("ugc", 1)).video, "");
  assert.ok(deleted.includes(copy) && deleted.includes(video), "both files leave storage");
});

test("a reel replaced while its copy is being made does not get the old copy", { skip }, async () => {
  const video = store("MarketingKart/REELS/ugc2_1_old.mp4", makeClip("old.mp4", "720x1280", 30));
  await model.create({ kind: "ugc", slot: 2, video });
  const upload = spaces.uploadBuffer;
  spaces.uploadBuffer = async (...args) => {
    await model.updateOne({ kind: "ugc", slot: 2 }, { $set: { video: "https://cdn.test/new.mp4" } });
    return upload(...args);
  };
  try {
    assert.equal(await service.queuePhoneCopy("ugc", 2), null);
  } finally {
    spaces.uploadBuffer = upload;
  }
  assert.equal((await listed("ugc", 2)).video, "https://cdn.test/new.mp4");
  assert.match(deleted.at(-1), /ugc2_\d+_phone\.mp4$/);
});

test("a reel that cannot be converted keeps its original and is tried three times at most", { skip }, async () => {
  const video = "https://cdn.test/MarketingKart/REELS/ugc3_1_bad.mp4";
  globalThis.__fakeSpaces.stored.set("MarketingKart/REELS/ugc3_1_bad.mp4", Buffer.from("not a video"));
  await model.create({ kind: "ugc", slot: 3, video });
  for (let i = 0; i < 5; i += 1) await service.queuePhoneCopy("ugc", 3);
  assert.equal((await model.findOne({ kind: "ugc", slot: 3 }).lean()).phoneTries, 3);
  assert.equal((await listed("ugc", 3)).video, video);
});
