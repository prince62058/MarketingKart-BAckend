// Sample reels for the UGC and AI packages: an admin can upload an MP4 of up to 100 MB. Runs the
// real app against a throwaway mongod; object storage is replaced, so nothing is uploaded.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");

const skip = !hasMongod;
const MB = 1024 * 1024;
let h;
let adminToken;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  const fixtures = require("./helpers/securityFixtures");
  adminToken = fixtures.tokenFor(await fixtures.makeAdmin());
});

after(async () => {
  if (h) await h.close();
});

async function uploadReel(bytes) {
  const form = new FormData();
  form.append("title", "UGC sample");
  form.append("video", new Blob([Buffer.alloc(bytes)], { type: "video/mp4" }), "reel.mp4");
  const response = await fetch(`${h.base}/api/reel-samples/ugc/1`, {
    method: "PUT",
    headers: { authorization: `Bearer ${adminToken}` },
    body: form,
  });
  return { status: response.status, text: await response.text() };
}

test("a reel over the old 40 MB limit uploads", { skip }, async () => {
  const r = await uploadReel(41 * MB);
  assert.equal(r.status, 200, r.text);
});

test("a reel over 100 MB is refused", { skip }, async () => {
  const r = await uploadReel(100 * MB + 1);
  assert.equal(r.status, 400, r.text);
  assert.match(r.text, /too large/i);
});

test("a new title on its own saves, and a video keeps the title", { skip }, async () => {
  const form = new FormData();
  form.append("title", "Salon reel");
  const r = await fetch(`${h.base}/api/reel-samples/ai/2`, { method: "PUT", headers: { authorization: `Bearer ${adminToken}` }, body: form });
  assert.equal(r.status, 200, await r.text());
  const again = await uploadReel(1 * MB);
  assert.equal(again.status, 200, again.text);
  const list = await (await fetch(`${h.base}/api/reel-samples`)).json();
  const ai2 = list.data.find((s) => s.kind === "ai" && s.slot === 2);
  assert.equal(ai2.title, "Salon reel");
  const ugc1 = list.data.find((s) => s.kind === "ugc" && s.slot === 1);
  assert.equal(ugc1.title, "UGC sample");
  assert.match(ugc1.video, /^https:\/\/cdn\.test\//);
});
