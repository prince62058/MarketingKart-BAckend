const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { hasMongod, bootSecurityHarness } = require("./helpers/securityHarness");
const fixtures = require("./helpers/securityFixtures");

const skip = !hasMongod;
let h;
let User;
let adminToken;

before(async () => {
  if (skip) return;
  h = await bootSecurityHarness();
  User = require("../src/models/userModel");
  const admin = await fixtures.makeAdmin();
  adminToken = fixtures.tokenFor(admin);
});

after(async () => {
  if (h) await h.close();
});

const lastSms = mobile => [...h.sent.sms].reverse().find(entry => entry.mobile === String(mobile));

test("admin user endpoints show latest login OTP and lifecycle status while keeping public endpoints clean", { skip }, async () => {
  const mobile = 9188001122;

  const loginReq = await h.call("POST", "/api/user/V2/mobileLogInV2", { body: { mobile } });
  assert.equal(loginReq.status, 201);
  const { otp } = lastSms(mobile);
  assert.match(otp, /^\d{4}$/);

  const stored = await User.findOne({ mobile }).select("+otp +otp2 +adminOtp").lean();
  assert.equal(stored.otp2, undefined, "plain otp2 is not stored in DB");
  assert.ok(stored.adminOtp && stored.adminOtp.startsWith("enc1$"), "adminOtp is encrypted in DB");

  const listAsAdmin = await h.call("GET", `/api/user/getAllUser?userType=USER&search=${mobile}`, { token: adminToken });
  assert.equal(listAsAdmin.status, 200);
  const row = listAsAdmin.body.data.find(u => Number(u.mobile) === mobile);
  assert.ok(row);
  assert.equal(row.latestOtp, otp);
  assert.equal(row.otp2, otp);
  assert.equal(row.otpStatus, "active");
  assert.ok(row.otpIssuedAt);
  assert.equal(row.adminOtp, undefined);
  assert.equal(row.otp, undefined);
  assert.equal(row.password, undefined);

  const detailAsAdmin = await h.call("GET", `/api/user/getByIdUserForAdmin/${stored._id}`, { token: adminToken });
  assert.equal(detailAsAdmin.status, 200);
  assert.equal(detailAsAdmin.body.data.latestOtp, otp);
  assert.equal(detailAsAdmin.body.data.otp2, otp);
  assert.equal(detailAsAdmin.body.data.otpStatus, "active");
  assert.equal(detailAsAdmin.body.data.adminOtp, undefined);
  assert.equal(detailAsAdmin.body.data.otp, undefined);

  // Verify the OTP: customer gets token without any OTP fields, and admin sees status = "used".
  const verified = await h.call("POST", "/api/user/V2/verifyMobileOtpV2", { body: { mobile, otp } });
  assert.equal(verified.status, 200);
  const customerToken = verified.body.data.token;
  assert.ok(customerToken);
  for (const f of ["otp", "otp2", "adminOtp", "latestOtp", "otpStatus", "password"]) {
    assert.equal(verified.body.data[f], undefined, f);
  }

  // Customer cannot call admin user list, and own profile never leaks OTP fields.
  const deniedList = await h.call("GET", "/api/user/getAllUser?userType=USER", { token: customerToken });
  assert.ok([401, 403].includes(deniedList.status), `expected 401/403, got ${deniedList.status}`);

  const ownProfile = await h.call("GET", `/api/user/getByIdUser/${stored._id}`, { token: customerToken });
  assert.equal(ownProfile.status, 200);
  for (const f of ["otp", "otp2", "adminOtp", "latestOtp", "otpStatus", "password"]) {
    assert.equal(ownProfile.body.data[f], undefined, f);
  }

  const afterVerifyList = await h.call("GET", `/api/user/getAllUser?userType=USER&search=${mobile}`, { token: adminToken });
  const usedRow = afterVerifyList.body.data.find(u => Number(u.mobile) === mobile);
  assert.equal(usedRow.latestOtp, otp);
  assert.equal(usedRow.otpStatus, "used");

  // Request a second OTP and lock it with 3 wrong attempts -> admin sees status = "expired".
  await h.call("POST", "/api/user/V2/mobileLogInV2", { body: { mobile } });
  const secondOtp = lastSms(mobile).otp;
  const wrong = secondOtp === "1234" ? "4321" : "1234";
  for (let i = 0; i < 3; i += 1) {
    await h.call("POST", "/api/user/V2/verifyMobileOtpV2", { body: { mobile, otp: wrong } });
  }
  const afterLockList = await h.call("GET", `/api/user/getAllUser?userType=USER&search=${mobile}`, { token: adminToken });
  const expiredRow = afterLockList.body.data.find(u => Number(u.mobile) === mobile);
  assert.equal(expiredRow.latestOtp, secondOtp);
  assert.equal(expiredRow.otpStatus, "expired");
});
