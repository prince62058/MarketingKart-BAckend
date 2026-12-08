// Starting one template campaign for a parsed contact list, with every check the Campaigns screen
// makes: connected number (not Meta's test number), your own approved template, plan limits,
// super-admin caps and message limits, the wallet hold, then the queue.
// Used by POST /whatsapp/campaigns and by scheduled Reminders, so both behave and bill the same.
const whatsappCampaignService = require("./whatsappCampaignService");
const whatsappBilling = require("./whatsappBillingService");
const whatsappTemplateService = require("./whatsappTemplateService");
const whatsappCampaignModel = require("../models/whatsappCampaignModel");
const whatsappAccountModel = require("../models/whatsappAccountModel");

const SAMPLE_NUMBERS = new Set(["918765432109", "919876543210", "919123456789", "919822334455", "919811223344"]);

class LaunchError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/**
 * user: { _id, userType }. contacts: [{ phone, name, ... }] (already parsed, non-empty).
 * startAt: a future Date or null (send now). Returns { campaign, enqueuedCount }.
 * Throws LaunchError (status, message, extra) for anything the customer must fix.
 */
async function launchCampaign({ user, name, templateId, businessId = null, variableMapping, contacts, startAt = null, ratePerMinute = 60, source = null }) {
  let skippedOptedOut = 0;
  let skippedSample = 0;
  let hold = null;
  let campaignStarted = false;
  try {
    const connectedAccount = await whatsappAccountModel.findOne({
      userId: user._id,
      status: "CONNECTED",
    }).select("_id phoneNumber phoneNumberId wabaId verifiedName");

    if (!connectedAccount?.phoneNumberId || !connectedAccount?.wabaId) {
      throw new LaunchError(403, "WhatsApp account not connected. Please connect and verify your Meta WhatsApp number first.");
    }

    // Meta developer "Test Number" can only message up to 5 pre-approved recipients
    // (error 131030). Block campaigns until a real business number is connected.
    const isMetaSandboxTestNumber = (() => {
      const verified = String(connectedAccount.verifiedName || "").trim().toLowerCase();
      const phone = String(connectedAccount.phoneNumber || "").replace(/\s+/g, "");
      return (
        verified === "test number" ||
        /\+?1555-?664/.test(phone) ||
        connectedAccount.phoneNumberId === "1281600561703344"
      );
    })();

    if (isMetaSandboxTestNumber) {
      throw new LaunchError(400,
        "Your WhatsApp is connected to Meta's Test Number. It can only message numbers added in Meta Developer Console → WhatsApp → API Setup → Manage phone number list. Connect your real business WhatsApp number to send campaigns.",
        { code: "META_TEST_NUMBER" });
    }

    // A campaign can only be filed under the sender's own business (it decides whose inbox the
    // replies land in).
    if (businessId && user.userType !== "ADMIN") {
      const ok = /^[a-f0-9]{24}$/i.test(String(businessId)) && (await require("../models/businessModel").exists({ _id: businessId, userId: user._id }));
      if (!ok) throw new LaunchError(403, "That business is not yours.");
    }

    const template = await whatsappTemplateService.getTemplateById(templateId);
    if (!template) throw new LaunchError(404, "Template not found");

    if (user.userType !== "ADMIN" && template.createdBy && template.createdBy.toString() !== user._id.toString()) {
      throw new LaunchError(403, "You are not allowed to use this template");
    }

    const headerFormat = String(template.headerType || "").toUpperCase();
    if (["IMAGE", "VIDEO", "DOCUMENT"].includes(headerFormat) && !/^https:\/\//i.test(String(template.headerMediaUrl || ""))) {
      throw new LaunchError(400, "This template needs a public https photo, video or file before it can be sent.");
    }

    if (template.status !== "APPROVED") {
      throw new LaunchError(400, `Template is ${template.status}. Only APPROVED templates can be used.`);
    }

    // A one-time passcode carries a code made for one person; it is never a campaign message.
    if (template.category === "AUTHENTICATION" || template.templateType === "OTP") {
      throw new LaunchError(400, "One-time passcode templates cannot be sent as a campaign.");
    }

    // App builds up to 1.9.16 put these sample numbers into the list by themselves (Excel import and
    // Paste). They belong to strangers: never message them or charge for them.
    {
      const { normalizePhone } = require("./whatsappContactService");
      const before = contacts.length;
      contacts = contacts.filter((c) => !SAMPLE_NUMBERS.has(normalizePhone(c.phone)));
      skippedSample = before - contacts.length;
      if (!contacts.length) throw new LaunchError(400, "These are sample numbers, not your customers. Add your customers' numbers and try again.", { skippedSample });
    }

    // Contacts who opted out (replied STOP, or were unsubscribed in Contacts) are left out.
    const optedOut = await require("./whatsappOptService").optedOut(user._id, contacts.map((c) => c.phone));
    if (optedOut.size) {
      const { normalizePhone } = require("./whatsappContactService");
      const before = contacts.length;
      contacts = contacts.filter((c) => !optedOut.has(normalizePhone(c.phone)));
      skippedOptedOut = before - contacts.length;
      if (!contacts.length) throw new LaunchError(400, "Every contact on this list has opted out of your messages.", { skippedOptedOut });
    }

    // Bare numbers get the name saved for them in Contacts, so {{1}} reads "Hi Asha", not a number.
    const unnamed = contacts.filter((c) => !String(c.name || "").trim());
    if (unnamed.length && unnamed.length <= 50000) {
      const { normalizePhone } = require("./whatsappContactService");
      const saved = await require("../models/whatsappContactModel")
        .find({ userId: user._id, phone: { $in: [...new Set(unnamed.map((c) => normalizePhone(c.phone)).filter(Boolean))] }, name: { $nin: [null, ""] } })
        .select("phone name").lean();
      if (saved.length) {
        const names = new Map(saved.map((row) => [row.phone, String(row.name).trim()]));
        contacts = contacts.map((c) => (String(c.name || "").trim() ? c : { ...c, name: names.get(normalizePhone(c.phone)) || "" }));
      }
    }

    let parsedVariableMapping = {};
    if (variableMapping) {
      try {
        parsedVariableMapping = typeof variableMapping === "string" ? JSON.parse(variableMapping) : variableMapping;
      } catch {
        parsedVariableMapping = {};
      }
    }

    // --- Subscription & Limit Enforcement (Bypass for ADMIN) ---
    if (user.userType !== "ADMIN") {
      const WhatsAppSubscription = require("../models/whatsappSubscriptionModel");
      const activeSub = await WhatsAppSubscription.findOne({
        userId: user._id,
        status: "ACTIVE",
        endDate: { $gt: new Date() },
      }).populate("planId");

      if (!activeSub || !activeSub.planId) {
        throw new LaunchError(403, "No active WhatsApp plan. Please purchase a plan to send campaigns.");
      }

      const plan = activeSub.planId;

      // 1. Check Contact Limit (per campaign)
      if (contacts.length > plan.contactLimit) {
        throw new LaunchError(403, `Plan limit exceeded: Your current plan allows up to ${plan.contactLimit} contacts per campaign.`);
      }

      // 2. Check Campaign Limit (per billing cycle)
      const campaignsThisCycle = await whatsappCampaignModel.countDocuments({
        createdBy: user._id,
        createdAt: { $gte: activeSub.startDate, $lte: activeSub.endDate },
      });

      if (campaignsThisCycle >= plan.campaignLimit) {
        throw new LaunchError(403, `Plan limit exceeded: You have reached your limit of ${plan.campaignLimit} campaigns for this billing cycle.`);
      }
    }

    // Super-admin limits for this customer: campaign size and send speed.
    const caps = await require("./whatsappControls").limitsFor(user._id);
    if (caps.maxCampaignContacts.value && contacts.length > caps.maxCampaignContacts.value) {
      throw new LaunchError(403, `Your account can send a campaign to at most ${caps.maxCampaignContacts.value.toLocaleString("en-IN")} contacts. Split the list or contact support.`);
    }
    if (caps.campaignRatePerMinute.value) ratePerMinute = Math.min(ratePerMinute, caps.campaignRatePerMinute.value);
    // Message limits: refuse up front rather than failing half-way through the list.
    if ((caps.dailyMessages.value || caps.monthlyMessages.value) && connectedAccount?.phoneNumberId && !startAt) {
      const guard = require("./whatsappSendGuard");
      const checks = [
        [caps.dailyMessages.value, () => guard.sentToday(connectedAccount.phoneNumberId), "today"],
        [caps.monthlyMessages.value, () => guard.sentThisMonth(connectedAccount.phoneNumberId), "this month"],
      ];
      for (const [limit, used, when] of checks) {
        if (!limit) continue;
        const left = Math.max(0, limit - (await used()).count);
        if (contacts.length > left) {
          throw new LaunchError(429, `Your message limit allows ${left.toLocaleString("en-IN")} more message${left === 1 ? "" : "s"} ${when}, but this campaign has ${contacts.length.toLocaleString("en-IN")} contacts. Send to fewer contacts or ask MarketingKart to raise the limit.`);
        }
      }
    }

    const billCategory = whatsappBilling.categoryOf(template);
    if (user.userType !== "ADMIN") {
      hold = await whatsappBilling.reserveCampaign({
        userId: user._id,
        category: billCategory,
        count: contacts.length,
      });
    }

    // Create campaign record
    const campaign = await whatsappCampaignService.createCampaign({
      name,
      templateId,
      businessId: businessId || null,
      createdBy: user._id,
      variableMapping: parsedVariableMapping,
      totalContacts: contacts.length,
      status: startAt ? "SCHEDULED" : "QUEUED",
      scheduledAt: startAt,
      sendRatePerMinute: ratePerMinute,
      "stats.queued": contacts.length,
      ...(source ? { source } : {}),
    });
    campaignStarted = true;

    // Enqueue all messages
    let enqueuedCount;
    try {
      enqueuedCount = await whatsappCampaignService.enqueueCampaignMessages(campaign, contacts, template, {
        startAt,
        ratePerMinute,
        billingSources: hold ? hold.sources : [],
        sellPaise: hold ? hold.sellPaise : 0,
        billCategory,
      });
    } catch (enqueueError) {
      console.error("[Campaign] enqueue failed:", enqueueError.message);
      const saved = await require("../models/whatsappMessageModel").countDocuments({ campaignId: campaign._id });
      if (!saved) {
        // Nothing was saved, so nothing carries the hold: give it back and close the campaign.
        if (hold) await whatsappBilling.releaseHold(hold).catch(() => {});
        await whatsappCampaignModel.updateOne({ _id: campaign._id }, { $set: { status: "FAILED" } });
      } else {
        // The messages (and their holds) are saved but not queued: Resume queues them later,
        // and deleting the campaign refunds them.
        await whatsappCampaignModel.updateOne({ _id: campaign._id }, { $set: { status: "PAUSED" } });
      }
      throw new LaunchError(503, saved
        ? "The campaign is saved but could not start. Press Resume on it in a minute."
        : "Sending is busy right now. Nothing was charged; please try again in a minute.");
    }

    return { campaign, enqueuedCount, skippedOptedOut, skippedSample };
  } catch (error) {
    if (hold && !campaignStarted) {
      await whatsappBilling.releaseHold(hold).catch(() => {});
    }
    throw error;
  }
}

module.exports = { LaunchError, launchCampaign };
