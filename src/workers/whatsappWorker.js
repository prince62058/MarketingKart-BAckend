const { Worker } = require("bullmq");
const { createRedisConnection } = require("../config/redisConfig");
const whatsappCloudApiService = require("../services/whatsappCloudApiService");
const whatsappMessageModel = require("../models/whatsappMessageModel");
const whatsappCampaignModel = require("../models/whatsappCampaignModel");
const whatsappAccountModel = require("../models/whatsappAccountModel");
const whatsappBilling = require("../services/whatsappBillingService");

let worker = null;
// A claim older than this belongs to a worker that died mid-send; the message may be tried again.
const CLAIM_MS = 10 * 60 * 1000;

// A campaign with nothing left queued is finished. A paused one too, once none of its messages is
// still waiting: a Pause pressed while its last messages were going out would otherwise leave it
// paused for good, and a Resume with nothing to send would leave it queued for good.
const completeIfDone = async (campaignId) => {
  const current = await whatsappCampaignModel.findById(campaignId, "stats status");
  if (!current || !(current.stats?.queued <= 0)) return;
  if (current.status === "PAUSED" && (await whatsappMessageModel.exists({ campaignId, status: "QUEUED" }))) return;
  await whatsappCampaignModel.findByIdAndUpdate(campaignId, { status: "COMPLETED" });
};

const processJob = async (job) => {
  const {
    messageId,
    campaignId,
    to,
    templateName,
    languageCode,
    components,
  } = job.data;

  let sentToMeta = false;
  // The number this message goes out from. Stamped on the message when it is sent, or when WhatsApp
  // refuses it, so per-number usage, limits and logs include campaign messages, which are queued
  // without it.
  let phoneNumberId = null;
  try {
    const campaign = await whatsappCampaignModel.findById(campaignId, "createdBy status businessId");
    if (!campaign) throw new Error("Campaign not found");

    if (campaign.status === "PAUSED") {
      console.log(`[WhatsApp Worker] Campaign ${campaignId} is paused. Preserving queued message ${messageId}.`);
      return;
    }

    // Claim the message. A second job for it (a resumed campaign, a retry) finds it already sent or
    // being sent and does nothing, so no customer ever gets the same campaign message twice.
    const claimed = await whatsappMessageModel.findOneAndUpdate(
      {
        _id: messageId,
        status: "QUEUED",
        metaMessageId: null,
        $or: [{ sendingAt: null }, { sendingAt: { $lt: new Date(Date.now() - CLAIM_MS) } }],
      },
      { $set: { sendingAt: new Date() } },
      { new: true, projection: { _id: 1 } }
    );
    if (!claimed) {
      console.log(`[WhatsApp Worker] Message ${messageId} is already sent or being sent; skipping.`);
      return;
    }

    const account = await whatsappAccountModel.findOne({ userId: campaign.createdBy, status: "CONNECTED" });
    if (!account) throw new Error("WhatsApp Account not connected for this user");
    phoneNumberId = account.phoneNumberId;

    const systemToken = process.env.systemUserAccessToken || process.env.SYSTEM_USER_ACCESS_TOKEN;
    let accessToken = account.accessToken;
    // Prefer system token when the stored user token is missing/expired (common after Meta reconnect lag).
    if (!accessToken && systemToken) accessToken = systemToken;

    let result;
    try {
      result = await whatsappCloudApiService.sendTemplateMessage(
        to,
        templateName,
        languageCode,
        components,
        { accessToken, phoneNumberId }
      );
    } catch (sendErr) {
      const code = Number(sendErr?.code || sendErr?.response?.data?.error?.code);
      // OAuth expired → one retry with system token on the same phone number id.
      if (systemToken && accessToken !== systemToken && (code === 190 || /expired|validating access token/i.test(String(sendErr?.message || "")))) {
        result = await whatsappCloudApiService.sendTemplateMessage(
          to,
          templateName,
          languageCode,
          components,
          { accessToken: systemToken, phoneNumberId }
        );
      } else {
        throw sendErr;
      }
    }

    const wamid = result?.messages?.[0]?.id;
    sentToMeta = true;

    // Record the send straight away, before the chat bookkeeping below, which may fail.
    const marked = await whatsappMessageModel.updateOne(
      { _id: messageId, status: "QUEUED" },
      { $set: { status: "SENT", metaMessageId: wamid || null, sentAt: new Date(), sendingAt: null, ...(phoneNumberId ? { phoneNumberId } : {}) } }
    );
    if (marked.modifiedCount) {
      await whatsappCampaignModel.updateOne({ _id: campaignId }, {
        $inc: { "stats.sent": 1, "stats.queued": -1 },
      });
      // Only a campaign that is still going becomes RUNNING: a Pause made while this message was
      // going out, or a campaign that already finished, stays as it is.
      await whatsappCampaignModel.updateOne(
        { _id: campaignId, status: { $nin: ["PAUSED", "COMPLETED", "FAILED"] } },
        { $set: { status: "RUNNING" } }
      );
    }

    const whatsappConversationModel = require("../models/whatsappConversationModel");
    const businessModel = require("../models/businessModel");

    // Resolve businessId — fallback to user's first business if campaign doesn't have one
    let resolvedBusinessId = campaign.businessId;
    if (!resolvedBusinessId) {
      const userBusiness = await businessModel.findOne({ userId: campaign.createdBy }).select("_id");
      resolvedBusinessId = userBusiness?._id || null;
      if (resolvedBusinessId) {
        // Save it back to the campaign so future messages don't need this lookup
        await whatsappCampaignModel.findByIdAndUpdate(campaignId, { businessId: resolvedBusinessId });
      }
    }

    let conversation = await whatsappConversationModel.findOne({
      phoneNumberId: account.phoneNumberId,
      customerPhone: to
    });

    // Get the stored message textBody and contactName
    const queuedMsg = await whatsappMessageModel.findById(messageId, "textBody contactName");
    const displayText = queuedMsg?.textBody || `Template: ${templateName}`;
    const previewText = displayText.substring(0, 50);
    const resolvedContactName = queuedMsg?.contactName && queuedMsg.contactName !== "Unknown" ? queuedMsg.contactName : null;

    if (!conversation) {
      conversation = await whatsappConversationModel.create({
        businessId: resolvedBusinessId,
        wabaId: account.wabaId,
        phoneNumberId: account.phoneNumberId,
        customerPhone: to,
        customerName: resolvedContactName || "Customer",
        lastMessage: previewText,
        lastMessageAt: new Date(),
        unreadCount: 0,
        status: "OPEN"
      });
    } else {
      conversation.businessId = resolvedBusinessId; // Transfer to current sender
      conversation.lastMessage = previewText;
      conversation.lastMessageAt = new Date();
      if (resolvedContactName && (!conversation.customerName || conversation.customerName === "Unknown")) {
        conversation.customerName = resolvedContactName;
      }
      await conversation.save();
    }

    const updatedMessage = await whatsappMessageModel.findByIdAndUpdate(
      messageId,
      { $set: { conversationId: conversation._id } },
      { new: true }
    );

    if (!updatedMessage) {
      return;
    }

    // Check if campaign is now fully processed (queued count = 0)
    await completeIfDone(campaignId);

    // Emit real-time update via Socket.IO
    if (global.io) {
      global.io
        .to(`campaign:${campaignId}`)
        .emit("campaignStatsUpdate", { campaignId });

      const convObj = {
        _id: String(conversation._id),
        businessId: resolvedBusinessId,
        customerPhone: to,
        customerName: conversation.customerName || resolvedContactName || "Customer",
        contactPhone: to,
        contactName: conversation.customerName || resolvedContactName || "Customer",
        lastMessage: previewText,
        lastMessageAt: conversation.lastMessageAt,
        unreadCount: conversation.unreadCount || 0,
        status: conversation.status || "OPEN",
        isBotActive: conversation.isBotActive ?? true,
      };

      const messagePayload = {
        conversationId: String(conversation._id),
        customerPhone: to,
        customerName: convObj.customerName,
        textBody: displayText,
        content: displayText,
        direction: "OUTBOUND",
        type: updatedMessage.type || "TEMPLATE",
        messageType: updatedMessage.type || "TEMPLATE",
        status: updatedMessage.status || "SENT",
        createdAt: updatedMessage.createdAt || new Date(),
        sentAt: updatedMessage.sentAt || new Date(),
        _id: String(updatedMessage._id),
        message: updatedMessage,
        conversation: convObj,
      };

      // 1. Emit to business room
      if (resolvedBusinessId) {
        global.io.to(`business:${resolvedBusinessId}`).emit("newWhatsAppMessage", messagePayload);
        global.io.to(`business:${resolvedBusinessId}`).emit("conversationUpdated", convObj);
      }

      // 2. Emit to user room (so user receives it even if connected only with userId)
      if (campaign.createdBy) {
        global.io.to(`user:${campaign.createdBy}`).emit("newWhatsAppMessage", messagePayload);
        global.io.to(`user:${campaign.createdBy}`).emit("conversationUpdated", convObj);
      }

      // 3. Emit to conversation room (so active chat updates instantly)
      global.io.to(`conversation:${conversation._id}`).emit("newWhatsAppMessage", messagePayload);
      global.io.to(`conversation:${conversation._id}`).emit("chatMessage", messagePayload);
    }
  } catch (error) {
    if (sentToMeta) {
      // Meta has the message; only the chat bookkeeping failed. Retrying would send it again.
      console.error(`[WhatsApp Worker] Message ${messageId} sent, but saving the chat failed:`, error.message);
      return;
    }
    // Give the claim back so the retry can send it.
    await whatsappMessageModel.updateOne({ _id: messageId, status: "QUEUED" }, { $set: { sendingAt: null } }).catch(() => {});
    const errData = error?.response?.data?.error || {};
    const maxAttempts = job?.opts?.attempts || 1;
    const isFinalAttempt = (job.attemptsMade + 1) >= maxAttempts;

    // Only mark the message failed when retries are exhausted.
    const currentMsg = await whatsappMessageModel.findById(
      messageId,
      "status campaignId billingState billSource billCategory billPaise"
    );
    const shouldMarkFailed =
      isFinalAttempt &&
      currentMsg &&
      (currentMsg.status === "QUEUED" || currentMsg.status === "SENT");

    if (shouldMarkFailed) {
      const rawCode = error?.code || errData?.code || "UNKNOWN";
      const rawMessage = error?.message || errData?.message || "Send failed";
      const details = errData?.error_data?.details || "";
      let friendlyMessage = rawMessage;
      if (Number(rawCode) === 131030 || /not in allowed list/i.test(String(rawMessage))) {
        friendlyMessage =
          "(#131030) Recipient not in Meta Test Number allowlist. Add this number in Meta Developer Console → WhatsApp → API Setup → Manage phone number list (max 5), or reconnect a real business WhatsApp number.";
      } else if (details) {
        friendlyMessage = `${rawMessage} — ${details}`;
      }

      // Only a message WhatsApp itself refused is put on the number. One stopped before it left (a
      // message limit, a blocked number, an expired sign-in) never used the number, and counting it
      // would eat into that number's daily and monthly message limits.
      const refusedByMeta = Boolean(error?.response);
      await whatsappMessageModel.findByIdAndUpdate(messageId, {
        status: "FAILED",
        errorCode: String(rawCode),
        errorMessage: friendlyMessage,
        failedAt: new Date(),
        ...(phoneNumberId && refusedByMeta ? { phoneNumberId } : {}),
      });

      await whatsappCampaignModel.findByIdAndUpdate(campaignId, {
        $inc: { "stats.failed": 1, "stats.queued": -1 },
      });

      // Meta never accepted this message, so the reserved credit or wallet money goes back.
      if (!sentToMeta && currentMsg?.billingState === "reserved") {
        await whatsappBilling.settleMessage(currentMsg, "FAILED").catch((err) => {
          console.error("[WhatsApp Worker] billing release failed:", err.message);
        });
      }

      // Check if campaign is fully processed even after failure
      await completeIfDone(campaignId);
    }

    // Emit real-time update
    if (global.io) {
      global.io
        .to(`campaign:${campaignId}`)
        .emit("campaignStatsUpdate", { campaignId });
    }

    throw error; // Re-throw so BullMQ handles retries
  }
};

const startWhatsAppWorker = () => {
  worker = new Worker("whatsapp-messages", processJob, {
    connection: createRedisConnection(),
    concurrency: 5, // Process 5 messages in parallel — stays well within Meta's rate limits
  });

  worker.on("completed", (job) => {
    console.log(`[WhatsApp Worker] Job ${job.id} completed — to: ${job.data.to}`);
  });

  worker.on("failed", (job, err) => {
    console.error(
      `[WhatsApp Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}): ${err.message}`
    );
  });

  worker.on("error", (err) => {
    console.error("[WhatsApp Worker] Worker error:", err.message);
  });

  console.log("[WhatsApp Worker] Started — concurrency: 5");
  return worker;
};

const stopWhatsAppWorker = async () => {
  if (worker) {
    await worker.close();
    console.log("[WhatsApp Worker] Stopped");
  }
};

module.exports = { startWhatsAppWorker, stopWhatsAppWorker, processJob };
