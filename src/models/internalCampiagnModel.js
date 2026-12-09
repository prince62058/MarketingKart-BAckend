const mongoose = require("mongoose");
const ObjectId = mongoose.Schema.Types.ObjectId;
const internalCampiagnModel = new mongoose.Schema(
  {
    metaGeoVerifiedAt: Date,
    approvalStatus: { type: String, enum: ["PENDING", "APPROVED", "REJECTED"] },
    approvedBy: { type: ObjectId, ref: "userModel" },
    approvedAt: Date,
    rejectionReason: String,
    chargedAmount: Number,
    chargedUserId: { type: ObjectId, ref: "userModel" },
    refundedAt: Date,
    refundedBy: { type: ObjectId, ref: "userModel" },
    submissionKey: { type: String },
    submissionPayload: { type: mongoose.Schema.Types.Mixed, select: false },
    submissionPageId: String,
    deliveryJobState: { type: String, enum: ["QUEUED", "RUNNING", "DONE", "FAILED"] },
    deliveryJobLease: Date,
    nextDeliveryAttemptAt: Date,
    // Build attempts at Meta; after MAX the job stops retrying so an admin can retry or refund it.
    deliveryAttempts: { type: Number, default: 0 },
    // A paid request is built on Meta straight away, every object paused, so it shows in Ads
    // Manager while it waits for the admin. Approval then only verifies it and switches it on.
    metaPrebuildState: { type: String, enum: ["QUEUED", "RUNNING", "DONE", "FAILED"] },
    metaPrebuildLease: Date,
    nextMetaPrebuildAt: Date,
    metaPrebuildAttempts: { type: Number, default: 0 },
    metaPrebuiltAt: Date,
    creativeId: String,
    businessId: {
      type: ObjectId,
      ref: "business",
    },
    externalCampiagnId: {
      type: ObjectId,
      ref: "ExternalCampaignsModel",
    },
    title: String,
    imageId: {
      type: ObjectId,
      ref: "imageModel",
    },
    dailyBudget:{
      type: Number,
      default: 0,
    },
    imageHashId: [String],
    videoId: String,
    image: [String],
    thambnail: String,
    caption: String,
    isCallToActionEnabled: {
      type: Boolean,
      default: false,
    },
	totalBudget: {
      type: Number,
      default: 0,
    },
    callToActionId: String,
    destinationUrl: String,
    audienceId: [],
    interest: [],
    location: {},
    targetArea: String,
    audienceGender: [],
    ageRangeFrom: Number,
    fromName: String,
    ageRangeTo: Number,
    days: [
      {
        type: Number,
      },
    ],
    planId: {
      type: ObjectId,
      ref: "planModel",
    },
    facebookBudget: {
      type: Number,
      default: 0,
    },
    instaBudget: {
      type: Number,
      default: 0,
    },
    googleBudget: {
      type: Number,
      default: 0,
    },
    facebookBalance: Number,
    instaBalance: Number,
    googleBalance: Number,
    transactionId: String,
    paymentStatus: {
      type: String,
      enum: ["PENDING", "APPROVED", "REJECT"],
      default: "PENDING",
    },
    metaAdId: String,
    googleAdId: String,
    balanceAmount: Number,
    startDate: String,
    endDate: String,
    dayStartTime: {
      type: String,
      default: "00:00",
    },
    dayEndTime: {
      type: String,
      default: "23:59",
    },
    status: {
      type: String,
      enum: [
        "PENDING_APPROVAL",
        "ADMIN_REJECTED",
        "WAITING_FOR_FUNDS",
        "ACTIVE",
        "PAUSED",
        "DELETED",
        "ARCHIVED",
        "IN_REVIEW",
        "IN_PROGRESS",
        "PREPARING",
        "COMPLETED",
        "SCHEDULED",
        "DELIVERY_ERROR",
        // Meta reviewed the ad and turned it down. Distinct from DELIVERY_ERROR,
        // which is our own failure to build the ad — the two need different
        // wording and different next steps for the advertiser.
        "REJECTED",
      ],
      default: "IN_REVIEW",
    },
    isFacebookAdEnabled: {
      type: Boolean,
      default: false,
    },
    isInstaAdEnabled: {
      type: Boolean,
      default: false,
    },
    isGoogleAdEnabled: {
      type: Boolean,
      default: false,
    },
    facebookAdSetId: String,
    instaAdSetId: String,
    googleAdSetId: String,
    addTypeId: {
      type: ObjectId,
      ref: "advertisementModel",
      default: null,
    },
    startNotificationSent: {
      type: Boolean,
      default: false,
    },
    mainAdId: String,
    // Meta campaign id of a campaign linked by hand from the admin panel ("Link Meta Ad"). App
    // campaigns keep theirs on externalCampiagnId (ExternalCampaignsModel.meta_CampaignId).
    // select: false keeps it out of plain finds: the old budget cron in controllers/AdsChecking.js
    // pauses any ACTIVE campaign whose doc carries a campaignId, and it must not start doing that
    // to hand-linked campaigns now that the id is stored. Read it with .select("+campaignId").
    campaignId: { type: String, default: null, select: false },
    headline: String,
    primaryText: String,
    adtype: {
      type: String,
      enum: ["WHATSAPP", "OTHER", "CALL"],
      default: "OTHER",
    },
    mobileNumber: String,
	pageName: {
      type: String,
      default: null,
    },
    byAdmin:{
      type: Boolean,
      default: false,
    },
    // An ad an admin paused stays paused until an admin starts it again.
    pausedByAdmin: { type: Boolean, default: false },
    metaCreateError: {
      type: String,
      default: null,
    },
    // Meta's structured error behind metaCreateError (code, subcode, user title/message, trace id),
    // so the admin can see exactly what Meta refused instead of one flattened line.
    metaErrorDetail: {
      type: Object,
      default: null,
    },
    // Meta's own view of this ad, refreshed on every list/detail read.
    // `metaEffectiveStatus` is the raw Graph value (PENDING_REVIEW,
    // DISAPPROVED, ADSET_PAUSED, ...) kept for support and debugging;
    // `metaStatusReason` is the human-readable line Meta gives with it.
    metaEffectiveStatus: {
      type: String,
      default: null,
    },
    metaStatusReason: {
      type: String,
      default: null,
    },
    metaStatusSyncedAt: {
      type: Date,
      default: null,
    },
	oldInsights: {
      totalReach: { type: Number, default: 0 },
      totalSpendBudget: { type: Number, default: 0 },
      totalImpression: { type: Number, default: 0 },
      totalBudget: { type: Number, default: 0 },
      totalClicks: { type: Number, default: 0 },
      totalLeads: { type: Number, default: 0 },
      totalFirstReplies: { type: Number, default: 0 },
    },
    AddAmountInsights: {
      totalReach: { type: Number, default: 0 },
      totalSpendBudget: { type: Number, default: 0 },
      totalImpression: { type: Number, default: 0 },
      totalBudget: { type: Number, default: 0 },
      totalClicks: { type: Number, default: 0 },
      totalLeads: { type: Number, default: 0 },
      totalFirstReplies: { type: Number, default: 0 },
    },
	spendAmount: {
      type: Number,
      default: 0,
    },
    // Live Meta metrics (GST-inclusive spend lives in spendAmount / totalSpendBudget)
    totalSpendBudget: {
      type: Number,
      default: 0,
    },
    totalReach: {
      type: Number,
      default: 0,
    },
    totalImpression: {
      type: Number,
      default: 0,
    },
    totalClicks: {
      type: Number,
      default: 0,
    },
    totalLeads: {
      type: Number,
      default: 0,
    },
    totalFirstReplies: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

internalCampiagnModel.index({ submissionKey: 1 }, { unique: true, sparse: true });
internalCampiagnModel.index({ deliveryJobState: 1, nextDeliveryAttemptAt: 1 });
internalCampiagnModel.index({ approvalStatus: 1, metaPrebuildState: 1, nextMetaPrebuildAt: 1 });
internalCampiagnModel.index({ createdAt: -1 });
internalCampiagnModel.index({ status: 1 });
internalCampiagnModel.index({ addTypeId: 1 });
internalCampiagnModel.index({ businessId: 1 });
internalCampiagnModel.index({ campaignId: 1 }, { sparse: true });
internalCampiagnModel.index({ startDate: 1 });
internalCampiagnModel.index({ endDate: 1 });

module.exports = mongoose.model("internalCampiagnModel", internalCampiagnModel);
