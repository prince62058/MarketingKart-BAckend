const mongoose = require('mongoose');
const Campaign = require('../models/internalCampiagnModel');
const Business = require('../models/businessModel');
const User = require('../models/userModel');
const Transaction = require('../models/transtionModel');
const External = require('../models/ExternalCampaignsModel');
const axios = require('axios');
const { assertGeoMatches } = require('../helpers/metaGeoTargeting');
const { syncCampaignStatuses } = require('../helpers/metaStatusHelper');
const { metaErrorDetail } = require('../helpers/metaError');

const fundingIssue = message => /insufficient.*(fund|balance)|payment|billing|spending limit|account.*balance/i.test(message || '');
const SPEND_CAP_MIN_RUPEES = 10000;
const MAX_DELIVERY_ATTEMPTS = 6;
const MAX_PREBUILD_ATTEMPTS = 4;
const LEASE_MS = 15 * 60000;
const metaAuth = () => ({ headers: { Authorization: `Bearer ${process.env.systemUserAccessToken}` }, timeout: 20000 });
// The readable line stays as it was: Meta's message on a raw Meta reply, else the Error's own
// message, which for the ad builders' re-thrown Error is already the builder's readable text
// (it prefers Meta's user title over the raw message). The structured error is metaErrorDetail.
const metaMessage = error => {
  const detail = error?.response?.data?.error;
  return explainMetaRefusal(detail?.error_user_msg || detail?.message || error?.message || 'Meta request failed');
};
// Meta's refusals that the owner or the customer has to fix outside this app, in words that say
// what to do. Anything else keeps Meta's own message.
function explainMetaRefusal(message) {
  const text = String(message || '');
  if (/whatsapp/i.test(text) && /not linked|not connected/i.test(text)) {
    return 'The WhatsApp number in this ad is not connected to its Facebook Page. Connect that number to the Page in Meta Business Suite (Settings > WhatsApp accounts), then press Build again or Approve.';
  }
  if (/Missing Page permission|Advertiser role|required_permission.*Ads/i.test(text)) {
    return 'This Facebook Page has not given MarketingKart Advertiser access, so Meta will not build ads for it. The customer must re-link the Page in the app (or a Page admin must accept the access request), then press Build again or Approve.';
  }
  return text;
}
const retryableIssue = error => fundingIssue(error.message) || error.response?.data?.error?.is_transient || /timeout|ECONNRESET|ETIMEDOUT|temporar/i.test(error.message || '');
const shiftedSchedule = (payload, now = Date.now()) => {
  const start = Number(payload.startDate), end = Number(payload.endDate);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('Invalid campaign dates');
  const nextStart = Math.max(start, Math.ceil(now / 1000) + 120);
  return { ...payload, startDate: nextStart, endDate: nextStart + end - start };
};

// Removes a request's Meta campaign (and everything under it). Only used while nothing of it
// can be spending: a half-built request about to be rebuilt, or a request that is rejected or
// refunded. Returns true when Meta confirmed the delete.
async function deleteMetaCampaign(campaign, deps = {}) {
  const ExternalModel = deps.models?.External || External;
  const api = deps.api || axios;
  if (!campaign?.externalCampiagnId) return false;
  const external = await ExternalModel.findById(campaign.externalCampiagnId);
  if (!external?.meta_CampaignId) return false;
  await api.post(`https://graph.facebook.com/v22.0/${external.meta_CampaignId}`, { status: 'DELETED' }, metaAuth());
  return true;
}

// Builds every Meta object for a request, paused. A request whose earlier build stopped half way
// (campaign made, ad missing) has its paused leftover deleted first, so a retry never leaves an
// empty copy behind in Ads Manager.
async function buildOnMeta(campaign, payload, deps = {}) {
  if (campaign.externalCampiagnId) {
    try {
      if (await deleteMetaCampaign(campaign, deps)) {
        const CampaignModel = deps.models?.Campaign || Campaign;
        await CampaignModel.updateOne({ _id: campaign._id }, { $unset: { externalCampiagnId: 1, facebookAdSetId: 1, instaAdSetId: 1, creativeId: 1 } });
      }
    } catch (error) {
      console.warn('[adApproval] leftover Meta campaign not deleted:', metaMessage(error));
    }
  }
  const build = deps.build || require('../controllers/adsDetailsController').buildApprovedCampaign;
  await build(campaign._id, payload);
}

// Rejected or refunded: nothing of the request may stay on Meta. The money is already back with
// the customer, so a Meta hiccup here is logged and kept on the record rather than undoing that.
async function removeFromMeta(campaign) {
  try {
    await deleteMetaCampaign(campaign);
  } catch (error) {
    const message = metaMessage(error);
    console.warn('[adApproval] rejected ad still on Meta (paused):', message);
    await Campaign.updateOne({ _id: campaign._id }, { $set: { metaStatusReason: `Still on Meta, paused: ${message}` } }).catch(() => {});
  }
}

async function approveCampaign(id, adminId) {
  const campaign = await Campaign.findById(id).select('+submissionPayload');
  if (!campaign) throw new Error('Campaign not found');
  if (campaign.approvalStatus !== 'PENDING' || campaign.paymentStatus !== 'APPROVED' || campaign.refundedAt) throw new Error('Only paid, pending campaigns can be approved');
  const payload = shiftedSchedule(campaign.submissionPayload || {});
  const saved = await Campaign.findOneAndUpdate(
    { _id: id, approvalStatus: 'PENDING', paymentStatus: 'APPROVED', refundedAt: null },
    { $set: { approvalStatus: 'APPROVED', approvedBy: adminId, approvedAt: new Date(), status: 'PREPARING',
      submissionPayload: payload, startDate: new Date(payload.startDate * 1000).toUTCString(), endDate: new Date(payload.endDate * 1000).toUTCString(),
      deliveryJobState: 'QUEUED', nextDeliveryAttemptAt: new Date(), metaCreateError: null, metaErrorDetail: null } }, { new: true },
  );
  if (!saved) throw new Error('This request has already been reviewed');
  return saved;
}

async function rejectCampaign(id, adminId, reason) {
  if (!String(reason || '').trim()) throw new Error('A rejection reason is required');
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const campaign = await Campaign.findOneAndUpdate(
        { _id: id, approvalStatus: 'PENDING', paymentStatus: 'APPROVED', refundedAt: null },
        { $set: { approvalStatus: 'REJECTED', status: 'ADMIN_REJECTED', rejectionReason: String(reason).trim(),
          approvedBy: adminId, refundedAt: new Date() } }, { new: true, session },
      );
      if (!campaign) throw new Error('Only paid, pending requests can be rejected; this request may already have been reviewed');
      if (!(campaign.chargedAmount > 0) || !campaign.chargedUserId) throw new Error('Original debit details are missing; refund was not applied');
      const refund = await User.updateOne({ _id: campaign.chargedUserId }, { $inc: { wallet: campaign.chargedAmount } }, { session });
      if (!refund.matchedCount) throw new Error('Wallet owner not found');
      await Transaction.create([{ type: 'CREDIT', walletType: 'MAIN', userId: campaign.chargedUserId,
        businessId: campaign.businessId, adsId: campaign._id, amount: campaign.chargedAmount,
        transactionId: `admin_rejection_${campaign._id}`, description: 'Full wallet refund — ad rejected by admin' }], { session });
      result = campaign;
    });
  } finally { await session.endSession(); }
  await removeFromMeta(result);
  return result;
}

// An approved, paid ad that Meta would not build (wrong Page, rejected media, a setting Meta
// refuses...) used to keep the customer's money for good: REJECT only works before approval.
// Its Meta objects are all still paused (the parent is enabled last), so nothing was spent.
async function refundFailedDelivery(id, adminId, reason) {
  if (!String(reason || '').trim()) throw new Error('A refund reason is required');
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const campaign = await Campaign.findOneAndUpdate(
        { _id: id, approvalStatus: 'APPROVED', paymentStatus: 'APPROVED', refundedAt: null, deliveryJobState: 'FAILED' },
        { $set: { status: 'DELIVERY_ERROR', rejectionReason: String(reason).trim(), refundedAt: new Date(), refundedBy: adminId },
          $unset: { nextDeliveryAttemptAt: 1, deliveryJobLease: 1 } }, { new: true, session },
      );
      if (!campaign) throw new Error('Only an approved ad whose Meta submission failed can be refunded');
      if (!(campaign.chargedAmount > 0) || !campaign.chargedUserId) throw new Error('Original debit details are missing; refund was not applied');
      const refund = await User.updateOne({ _id: campaign.chargedUserId }, { $inc: { wallet: campaign.chargedAmount } }, { session });
      if (!refund.matchedCount) throw new Error('Wallet owner not found');
      await Transaction.create([{ type: 'CREDIT', walletType: 'MAIN', userId: campaign.chargedUserId,
        businessId: campaign.businessId, adsId: campaign._id, amount: campaign.chargedAmount,
        transactionId: `delivery_refund_${campaign._id}`, description: 'Full wallet refund — ad could not be created on Meta' }], { session });
      result = campaign;
    });
  } finally { await session.endSession(); }
  await removeFromMeta(result);
  return result;
}

async function retryCampaign(id) {
  const result = await Campaign.findOneAndUpdate(
    { _id: id, approvalStatus: 'APPROVED', paymentStatus: 'APPROVED', refundedAt: null, deliveryJobState: 'FAILED' },
    { $set: { deliveryJobState: 'QUEUED', nextDeliveryAttemptAt: new Date(), status: 'PREPARING', deliveryAttempts: 0 } }, { new: true },
  );
  if (!result) throw new Error('Only an approved delivery failure can be retried');
  return result;
}

// After the customer or owner fixes what Meta objected to, build the paused copy again without
// approving anything.
async function retryPrebuild(id) {
  const result = await Campaign.findOneAndUpdate(
    { _id: id, approvalStatus: 'PENDING', paymentStatus: 'APPROVED', refundedAt: null, metaPrebuildState: { $ne: 'RUNNING' }, mainAdId: { $in: [null, ''] } },
    { $set: { metaPrebuildState: 'QUEUED', nextMetaPrebuildAt: new Date(), metaPrebuildAttempts: 0 } }, { new: true },
  );
  if (!result) throw new Error('Only a waiting request that is not on Meta yet can be built again');
  return result;
}

async function deliverCampaign(campaign, deps = {}) {
  const models = deps.models || { Campaign, Business, External };
  const api = deps.api || axios;
  if (campaign.approvalStatus !== 'APPROVED' || campaign.paymentStatus !== 'APPROVED' || campaign.refundedAt) throw new Error('Admin approval and payment are required');
  const business = await models.Business.findById(campaign.businessId).lean();
  if (!business || business.pageId !== campaign.submissionPageId) throw new Error('Linked Facebook Page changed. Admin must review a new ad request for the new Page.');
  if (campaign.deliveryJobState === 'DONE') return;
  const refreshedPayload = campaign.submissionPayload ? shiftedSchedule(campaign.submissionPayload) : null;
  if (!campaign.mainAdId || !campaign.facebookAdSetId) {
    if (refreshedPayload) {
      campaign.submissionPayload = refreshedPayload;
      await models.Campaign.updateOne({ _id: campaign._id }, { $set: {
        submissionPayload: refreshedPayload, startDate: new Date(refreshedPayload.startDate * 1000).toUTCString(),
        endDate: new Date(refreshedPayload.endDate * 1000).toUTCString(),
      } });
    }
    await buildOnMeta(campaign, campaign.submissionPayload, deps);
    campaign = await models.Campaign.findById(campaign._id);
  }
  const external = await models.External.findById(campaign.externalCampiagnId);
  if (!campaign.mainAdId || !campaign.facebookAdSetId || !external?.meta_CampaignId) throw new Error('Meta delivery objects are incomplete');
  const requestOptions = { headers: { Authorization: `Bearer ${process.env.systemUserAccessToken}` }, timeout: 20000 };
  // Verify the saved ad-set targeting before any ACTIVE write. Never spend on a widened area.
  if (!campaign.location) throw new Error('Saved location targeting is missing; delivery blocked');
  {
    const { data: savedAdSet } = await api.get(`https://graph.facebook.com/v22.0/${campaign.facebookAdSetId}`, {
      ...requestOptions, params: { fields: 'targeting' },
    });
    const expected = campaign.location;
    assertGeoMatches(expected, savedAdSet.targeting?.geo_locations);
    if (savedAdSet.targeting?.excluded_geo_locations && Object.values(savedAdSet.targeting.excluded_geo_locations).some(v => Array.isArray(v) && v.length)) throw new Error('Meta returned unexpected location exclusions');
    await models.Campaign.updateOne({ _id: campaign._id }, { $set: { metaGeoVerifiedAt: new Date() } });
  }
  // Retry after a billing delay only moves dates while the parent remains paused.
  // A response lost after activation must not extend an already running ad.
  if (refreshedPayload) {
    const { data: parent } = await api.get(`https://graph.facebook.com/v22.0/${external.meta_CampaignId}`, {
      ...requestOptions, params: { fields: 'status' },
    });
    if (parent.status === 'PAUSED') {
      await api.post(`https://graph.facebook.com/v22.0/${campaign.facebookAdSetId}`, {
        start_time: new Date(refreshedPayload.startDate * 1000).toISOString(),
        end_time: new Date(refreshedPayload.endDate * 1000).toISOString(),
      }, requestOptions);
      await models.Campaign.updateOne({ _id: campaign._id }, { $set: {
        submissionPayload: refreshedPayload, startDate: new Date(refreshedPayload.startDate * 1000).toUTCString(),
        endDate: new Date(refreshedPayload.endDate * 1000).toUTCString(),
      } });
    }
  }
  // A daily budget may fluctuate at Meta; the campaign cap bounds total delivery. Meta refuses a
  // spend_cap under about US$100, so a smaller ad relies on its budget and end date instead, and a
  // refused cap never stops an otherwise finished ad.
  if (campaign.totalBudget >= SPEND_CAP_MIN_RUPEES) {
    try {
      await api.post(`https://graph.facebook.com/v22.0/${external.meta_CampaignId}`,
        { spend_cap: Math.floor(campaign.totalBudget * 100) }, requestOptions);
    } catch (error) {
      console.warn('[adApproval] spend cap not set:', error.response?.data?.error?.message || error.message);
    }
  }
  // Enable the parent last. A partially built ad must never spend.
  for (const id of [campaign.mainAdId, campaign.facebookAdSetId, external.meta_CampaignId]) {
    await api.post(`https://graph.facebook.com/v22.0/${id}`, { status: 'ACTIVE' }, {
      headers: { Authorization: `Bearer ${process.env.systemUserAccessToken}` }, timeout: 20000,
    });
  }
  await models.Campaign.updateOne({ _id: campaign._id, approvalStatus: 'APPROVED' }, {
    $set: { deliveryJobState: 'DONE', status: 'PREPARING', metaCreateError: null, metaErrorDetail: null, metaStatusReason: null },
    $unset: { deliveryJobLease: 1, nextDeliveryAttemptAt: 1 },
  });
  if (!deps.models) await syncCampaignStatuses([await Campaign.findById(campaign._id)]);
}

// A paid request is built on Meta, all paused, before the admin looks at it: it shows in Ads
// Manager right away, Meta's own problems with it (media, Page, form) surface before approval,
// and approving only verifies the saved targeting and switches it on.
async function prebuildCampaign(campaign, deps = {}) {
  const models = { Campaign, Business, External, ...(deps.models || {}) };
  if (campaign.approvalStatus !== 'PENDING' || campaign.paymentStatus !== 'APPROVED' || campaign.refundedAt) return 'SKIPPED';
  if (campaign.mainAdId && campaign.facebookAdSetId) return 'DONE';
  const business = await models.Business.findById(campaign.businessId).lean();
  if (!business || business.pageId !== campaign.submissionPageId) throw new Error('Linked Facebook Page changed after payment. Reject and refund this request; the customer can book again for the new Page.');
  const payload = shiftedSchedule(campaign.submissionPayload || {});
  await models.Campaign.updateOne({ _id: campaign._id }, { $set: {
    submissionPayload: payload, startDate: new Date(payload.startDate * 1000).toUTCString(),
    endDate: new Date(payload.endDate * 1000).toUTCString(),
  } });
  campaign.submissionPayload = payload;
  await buildOnMeta(campaign, payload, deps);
  const built = await models.Campaign.findById(campaign._id);
  if (!built?.mainAdId || !built?.facebookAdSetId) throw new Error('Meta delivery objects are incomplete');
  return 'DONE';
}

async function runPrebuild(campaign, deps = {}) {
  const heartbeat = setInterval(() => Campaign.updateOne({ _id: campaign._id, metaPrebuildState: 'RUNNING' },
    { $set: { metaPrebuildLease: new Date(Date.now() + LEASE_MS) } }).catch(() => {}), 30000);
  try {
    await prebuildCampaign(campaign, deps);
    const after = await Campaign.findOneAndUpdate({ _id: campaign._id, metaPrebuildState: 'RUNNING' },
      { $set: { metaPrebuildState: 'DONE', metaPrebuiltAt: new Date(), metaCreateError: null, metaErrorDetail: null },
        $unset: { metaPrebuildLease: 1, nextMetaPrebuildAt: 1 } }, { new: true });
    // Rejected while it was being built: nothing of it may stay on Meta.
    const latest = after || await Campaign.findById(campaign._id);
    if (latest && (latest.approvalStatus === 'REJECTED' || latest.refundedAt)) await removeFromMeta(latest);
  } catch (error) {
    // metaCreateError keeps the readable reason; metaErrorDetail keeps Meta's own error whole.
    const detail = metaErrorDetail(error);
    const message = metaMessage(error);
    const attempts = (campaign.metaPrebuildAttempts || 0) + 1;
    const retry = retryableIssue({ ...error, message }) && attempts < MAX_PREBUILD_ATTEMPTS;
    // Still waiting for the admin: the error is shown to them, and approving tries the build again.
    await Campaign.updateOne({ _id: campaign._id, metaPrebuildState: 'RUNNING' }, {
      $set: { metaPrebuildState: retry ? 'QUEUED' : 'FAILED', metaPrebuildAttempts: attempts, metaCreateError: message,
        metaErrorDetail: detail, nextMetaPrebuildAt: new Date(Date.now() + 5 * 60000) },
      $unset: { metaPrebuildLease: 1 },
    });
    console.warn('[adApproval] Meta prebuild failed:', message);
    const now = await Campaign.findById(campaign._id).catch(() => null);
    if (now && (now.approvalStatus === 'REJECTED' || now.refundedAt)) await removeFromMeta(now);
  } finally { clearInterval(heartbeat); }
}

let tickRunning = false;
// One pass of the worker: deliver one approved request, or else build one paid request on Meta.
// deps is for tests only.
async function workerTick(deps = {}) {
  if (tickRunning) return;
  tickRunning = true;
  try {
    const now = new Date();
    // The lease recovers jobs after a process restart; the heartbeat protects long media uploads.
    await Campaign.updateMany({ deliveryJobState: 'RUNNING', deliveryJobLease: { $lt: now } }, {
      $set: { deliveryJobState: 'QUEUED', nextDeliveryAttemptAt: now },
    });
    await Campaign.updateMany({ metaPrebuildState: 'RUNNING', metaPrebuildLease: { $lt: now } }, {
      $set: { metaPrebuildState: 'QUEUED', nextMetaPrebuildAt: now },
    });
    // Never deliver a request whose paused build is still running: it would be built twice.
    const campaign = await Campaign.findOneAndUpdate({ approvalStatus: 'APPROVED', paymentStatus: 'APPROVED',
      refundedAt: null, deliveryJobState: 'QUEUED', nextDeliveryAttemptAt: { $lte: now }, metaPrebuildState: { $ne: 'RUNNING' } },
      { $set: { deliveryJobState: 'RUNNING', deliveryJobLease: new Date(Date.now() + LEASE_MS) } },
      { new: true }).select('+submissionPayload');
    if (!campaign) {
      // Nothing to deliver: build the oldest paid request that is not on Meta yet.
      const pending = await Campaign.findOneAndUpdate({
        approvalStatus: 'PENDING', paymentStatus: 'APPROVED', refundedAt: null, mainAdId: { $in: [null, ''] },
        $or: [{ metaPrebuildState: null }, { metaPrebuildState: 'QUEUED', nextMetaPrebuildAt: { $lte: now } }],
      }, { $set: { metaPrebuildState: 'RUNNING', metaPrebuildLease: new Date(Date.now() + LEASE_MS) } },
      { new: true, sort: { createdAt: 1 } }).select('+submissionPayload');
      if (pending) await runPrebuild(pending, deps);
      return;
    }
    const heartbeat = setInterval(() => Campaign.updateOne({ _id: campaign._id, deliveryJobState: 'RUNNING' },
      { $set: { deliveryJobLease: new Date(Date.now() + 15 * 60000) } }).catch(() => {}), 30000);
    try { await deliverCampaign(campaign, deps); }
    catch (error) {
      const detail = metaErrorDetail(error);
      const message = metaMessage(error);
      // Waiting for funds may take days; any other retryable error gets MAX_DELIVERY_ATTEMPTS tries.
      const attempts = (campaign.deliveryAttempts || 0) + 1;
      const retry = retryableIssue({ ...error, message }) && (fundingIssue(message) || attempts < MAX_DELIVERY_ATTEMPTS);
      await Campaign.updateOne({ _id: campaign._id }, { $set: {
        status: fundingIssue(message) ? 'WAITING_FOR_FUNDS' : 'DELIVERY_ERROR',
        metaCreateError: message, metaErrorDetail: detail, metaStatusReason: message, deliveryAttempts: attempts,
        deliveryJobState: retry ? 'QUEUED' : 'FAILED', nextDeliveryAttemptAt: new Date(Date.now() + 5 * 60000),
      }, $unset: { deliveryJobLease: 1 } });
    } finally { clearInterval(heartbeat); }
  } catch (error) { console.error('[adApproval] worker:', error.message); }
  finally { tickRunning = false; }
}

let workerStarted = false;
function startAdApprovalWorker() {
  if (workerStarted) return;
  workerStarted = true;
  const timer = setInterval(() => workerTick(), 30000);
  timer.unref?.();
  workerTick();
}
module.exports = { approveCampaign, rejectCampaign, refundFailedDelivery, retryCampaign, deliverCampaign, prebuildCampaign, retryPrebuild, explainMetaRefusal, deleteMetaCampaign, workerTick, startAdApprovalWorker, shiftedSchedule, fundingIssue };
