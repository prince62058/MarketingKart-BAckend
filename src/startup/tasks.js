const { manageCampaigns } = require("../controllers/adsRunChecking");
const { startFollowUpScheduler } = require("../controllers/fowllowUpController");
const { startWhatsAppWorker } = require("../workers/whatsappWorker");
const { startLiveSpendSync } = require("./liveSpendSync");
const { seedCategoriesIfEmpty } = require("./seedBusinessCategories");
const { seedAdminIfEmpty } = require("./seedAdmin");
const { seedAdTypesAndPlans } = require("./seedAdTypesAndPlans");
const { ensureUserIndexes } = require("./ensureUserIndexes");
const { seedCompanySettingsIfMissing } = require("./seedCompanySettings");
const { seedFaqsIfEmpty } = require("./seedFaqs");
const { seedWhatsAppPlansIfEmpty } = require("./seedWhatsAppPlans");
const { seedRcsPlansIfEmpty } = require("./seedRcsPlans");
const { seedAiVideoPricingIfMissing } = require("./seedAiVideoPricing");
const { removeAiVideoFreeCreditsOnce } = require("./removeAiVideoFreeCredits");

async function initializeBackgroundTasks() {
    console.log("🚀 Initializing background tasks...");
    try {
        // Make the database itself enforce one account per phone number before
        // anything can write users. A failure here is loud but must not stop
        // the rest of the workers from booting.
        try {
            await ensureUserIndexes();
        } catch (error) {
            console.error("❌ Failed to ensure user indexes:", error.message);
        }

        // Fee percentages must exist before any ad can be paid for.
        await seedCompanySettingsIfMissing();

        // Ensure default dynamic business categories, admin accounts, and ad plans exist
        await seedCategoriesIfEmpty();
        await seedAdminIfEmpty();
        await seedAdTypesAndPlans();
        await seedFaqsIfEmpty();
        await seedWhatsAppPlansIfEmpty();
        try {
            const chatbotAccess = require("../services/whatsappChatbotAccess");
            await chatbotAccess.ensurePlans();
            await chatbotAccess.content();
        } catch (error) {
            console.error("❌ Failed to seed chatbot plans:", error.message);
        }
        await seedRcsPlansIfEmpty();

        // First start only: the AI Video price list (never overwrites what an admin saved).
        try {
            await seedAiVideoPricingIfMissing();
        } catch (error) {
            console.error("❌ Failed to seed AI Video pricing:", error.message);
        }

        // Once: AI videos are never free, so clear any starting balance saved before that decision.
        try {
            await removeAiVideoFreeCreditsOnce();
        } catch (error) {
            console.error("❌ Failed to switch off AI Video free credits:", error.message);
        }

        // Start the manual campaign manager (starts its own 5s loop)
        manageCampaigns();
        require("../services/adApprovalService").startAdApprovalWorker();

        // Start the follow-up reminder scheduler (1 min loop)
        startFollowUpScheduler();

        // Start WhatsApp BullMQ worker for bulk messaging
        startWhatsAppWorker();

        // Keep Meta spend live in DB (wallet Ad Spent + ads metrics) every 30s
        startLiveSpendSync(30 * 1000);

        // HubSpot / Zoho CRM / LeadSquared contact sync every 15 minutes
        try {
            require("../services/whatsappCrmService").startScheduler();
        } catch (error) {
            console.error("❌ Failed to start CRM sync:", error.message);
        }

        // WhatsApp drip campaign steps and scheduled reminders, every minute
        try {
            require("../services/whatsappAutomationScheduler").startAutomationScheduler();
        } catch (error) {
            console.error("❌ Failed to start drip & reminder scheduler:", error.message);
        }

        // Company WhatsApp follow-ups (payment left unfinished, no purchase yet, cross-sell), every minute
        try {
            require("../services/whatsappNudgeService").startNudgeSender();
        } catch (error) {
            console.error("❌ Failed to start WhatsApp follow-ups:", error.message);
        }

        // Razorpay payments the app never reported (closed mid-checkout): report or credit them.
        try {
            require("../services/paymentReconcile").startPaymentReconcile();
        } catch (error) {
            console.error("❌ Failed to start payment reconcile:", error.message);
        }

        // Sample reels still waiting for the small copy that phones can stream.
        require("../services/reelPhoneCopyService")
            .queueMissingPhoneCopies()
            .catch((error) => console.error("❌ Failed to queue reel phone copies:", error.message));

        console.log("✅ Background tasks initialized successfully.");
    } catch (error) {
        console.error("❌ Failed to initialize background tasks:", error);
    }
}

module.exports = { initializeBackgroundTasks };
