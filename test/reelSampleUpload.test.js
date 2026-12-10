// Sample reels for the UGC and AI packages: one request takes up to 100 MB, and the parts upload
// takes a reel of any size. Runs the real app against a throwaway mongod; object storage is
// replaced, so nothing is uploaded.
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

/* ---------- Parts upload: no size limit ---------- */

const auth = () => ({ authorization: `Bearer ${adminToken}` });
async function call(method, url, { json, body, headers = {} } = {}) {
  const init = { method, headers: { ...auth(), ...headers } };
  if (json !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(json);
  } else if (body !== undefined) {
    init.headers["content-type"] = "application/octet-stream";
    init.body = body;
  }
  const r = await fetch(`${h.base}${url}`, init);
  const text = await r.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (_) {}
  return { status: r.status, text, body: parsed };
}

async function sendInParts(kind, slot, field, buffer, mimetype) {
  const start = await call("POST", `/api/reel-samples/${kind}/${slot}/uploads`, { json: { field, fileName: "big reel.mp4", mimetype, size: buffer.length } });
  assert.equal(start.status, 200, start.text);
  const { uploadId, key, partSize, parts } = start.body.data;
  const done = [];
  for (let n = 1; n <= parts; n += 1) {
    const chunk = buffer.subarray((n - 1) * partSize, n * partSize);
    const r = await call("PUT", `/api/reel-samples/${kind}/${slot}/uploads/${encodeURIComponent(uploadId)}/parts/${n}?key=${encodeURIComponent(key)}`, { body: chunk });
    assert.equal(r.status, 200, r.text);
    done.push({ partNumber: n, etag: r.body.data.etag });
  }
  return { uploadId, key, partSize, parts: done };
}

test("a reel far over 100 MB uploads in parts and is saved on the sample", { skip }, async () => {
  const size = 150 * MB + 12345;
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4096) buffer[i] = (i / 4096) % 251;
  const up = await sendInParts("ugc", 3, "video", buffer, "video/mp4");
  assert.equal(up.partSize, 8 * MB);
  assert.equal(up.parts.length, Math.ceil(size / (8 * MB)));
  const fin = await call("POST", `/api/reel-samples/ugc/3/uploads/${encodeURIComponent(up.uploadId)}/complete`, { json: { key: up.key, field: "video", parts: up.parts } });
  assert.equal(fin.status, 200, fin.text);
  assert.match(fin.body.data.video, /^https:\/\/cdn\.test\/MarketingKart\/REELS\/ugc3_\d+_big_reel\.mp4$/);
  const key = fin.body.data.video.replace("https://cdn.test/", "");
  assert.ok(globalThis.__fakeSpaces.stored.get(key).equals(buffer), "the stored file is byte-for-byte the upload");
  const list = await (await fetch(`${h.base}/api/reel-samples`)).json();
  assert.equal(list.data.find((s) => s.kind === "ugc" && s.slot === 3).video, fin.body.data.video);
});

test("parts grow for a huge file so it stays within 10,000 parts", { skip }, async () => {
  const start = await call("POST", "/api/reel-samples/ai/1/uploads", { json: { field: "video", fileName: "x.mp4", mimetype: "video/mp4", size: 200 * 1024 * MB } });
  assert.equal(start.status, 200, start.text);
  assert.ok(start.body.data.parts <= 10000);
  assert.ok(start.body.data.partSize >= 8 * MB && start.body.data.partSize <= 64 * MB);
  await call("DELETE", `/api/reel-samples/ai/1/uploads/${encodeURIComponent(start.body.data.uploadId)}?key=${encodeURIComponent(start.body.data.key)}`);
});

test("a part or finish for another sample, or outside the reels folder, is refused", { skip }, async () => {
  const up = await sendInParts("ai", 2, "thumbnail", Buffer.alloc(3 * MB, 7), "image/png");
  const wrongSlot = await call("POST", `/api/reel-samples/ai/3/uploads/${encodeURIComponent(up.uploadId)}/complete`, { json: { key: up.key, field: "thumbnail", parts: up.parts } });
  assert.equal(wrongSlot.status, 400, wrongSlot.text);
  const outside = await call("PUT", `/api/reel-samples/ai/2/uploads/${encodeURIComponent(up.uploadId)}/parts/1?key=${encodeURIComponent("MarketingKart/IMAGE/ai2_1_x.png")}`, { body: Buffer.alloc(10) });
  assert.equal(outside.status, 400, outside.text);
  const missing = await call("POST", `/api/reel-samples/ai/2/uploads/${encodeURIComponent(up.uploadId)}/complete`, { json: { key: up.key, field: "thumbnail", parts: [] } });
  assert.equal(missing.status, 400, missing.text);
  const ok = await call("POST", `/api/reel-samples/ai/2/uploads/${encodeURIComponent(up.uploadId)}/complete`, { json: { key: up.key, field: "thumbnail", parts: up.parts } });
  assert.equal(ok.status, 200, ok.text);
  assert.match(ok.body.data.thumbnail, /REELS\/ai2_/);
});

test("wrong file types, empty files and customers are refused", { skip }, async () => {
  const exe = await call("POST", "/api/reel-samples/ugc/1/uploads", { json: { field: "video", fileName: "a.exe", mimetype: "application/x-msdownload", size: 10 } });
  assert.equal(exe.status, 400, exe.text);
  const empty = await call("POST", "/api/reel-samples/ugc/1/uploads", { json: { field: "video", fileName: "a.mp4", mimetype: "video/mp4", size: 0 } });
  assert.equal(empty.status, 400, empty.text);
  const fixtures = require("./helpers/securityFixtures");
  const customer = fixtures.tokenFor(await fixtures.makeUser());
  const r = await fetch(`${h.base}/api/reel-samples/ugc/1/uploads`, {
    method: "POST",
    headers: { authorization: `Bearer ${customer}`, "content-type": "application/json" },
    body: JSON.stringify({ field: "video", fileName: "a.mp4", mimetype: "video/mp4", size: 10 }),
  });
  assert.ok(r.status === 401 || r.status === 403, `customer got ${r.status}`);
});

test("a cancelled upload is gone, and its parts are refused afterwards", { skip }, async () => {
  const start = await call("POST", "/api/reel-samples/ugc/2/uploads", { json: { field: "video", fileName: "c.mp4", mimetype: "video/mp4", size: 9 * MB } });
  const { uploadId, key } = start.body.data;
  const cancel = await call("DELETE", `/api/reel-samples/ugc/2/uploads/${encodeURIComponent(uploadId)}?key=${encodeURIComponent(key)}`);
  assert.equal(cancel.status, 200, cancel.text);
  const late = await call("PUT", `/api/reel-samples/ugc/2/uploads/${encodeURIComponent(uploadId)}/parts/1?key=${encodeURIComponent(key)}`, { body: Buffer.alloc(100) });
  assert.equal(late.status, 410, late.text);
});
