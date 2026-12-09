const advertisementModel = require("../models/advertisementModel");
const planModel = require("../models/planModel");

/** Meta net spend after platform fees (matches planController create/update). */
function platformBudgets(price, days) {
  const netAdSpend = Math.round(Number(price) * 0.65);
  const dailySpendBudget = Math.round(netAdSpend / Number(days));
  const half = Math.round(dailySpendBudget / 2);
  return { dailySpendBudget, facebookBudget: half, instaBudget: half };
}

/**
 * Live Ad Packages catalog — Lead On WhatsApp only.
 * Insert-only: the objective and these four packages are created together, and only when no
 * WHATSAPP_MESSAGES objective exists at all. Records that already exist are never changed, deleted
 * or added to, so admin edits survive every restart.
 */
const LEAD_ON_WHATSAPP = {
  type: {
    title: "Lead On WhatsApp",
    description: "Get high-intent direct customer inquiries & instant orders on WhatsApp",
    advertisementType: "WHATSAPP_MESSAGES",
    minimumBudget: 200,
    isFacebook: true,
    isInstagram: true,
    isGoogle: false,
  },
  plans: [
    {
      title: "Launch Package",
      price: 1499,
      duretion: 3,
      ...platformBudgets(1499, 3),
      views: "10k - 19k",
      reach: "15k - 20k",
      leads: "15 - 25",
      aiImageCount: 3,
    },
    {
      title: "Scale Package",
      price: 2000,
      duretion: 3,
      ...platformBudgets(2000, 3),
      views: "10k - 20k",
      reach: "20k - 30k",
      leads: "20 - 35",
      aiImageCount: 5,
    },
    {
      title: "Pro Ads",
      price: 3599,
      duretion: 5,
      ...platformBudgets(3599, 5),
      views: "30k - 57k",
      reach: "24k - 45k",
      leads: "22 - 37",
      aiImageCount: 8,
    },
    {
      title: "Dominate Package",
      price: 5999,
      duretion: 7,
      ...platformBudgets(5999, 7),
      views: "30k - 55k",
      reach: "40k - 75k",
      leads: "30 - 55",
      aiImageCount: 12,
    },
  ],
};

const CANONICAL_TITLES = LEAD_ON_WHATSAPP.plans.map((p) => p.title);

/** Titles of the old per-objective seed. Packages still using them are reported, never removed. */
const LEGACY_SEED_TITLES = [
  "Starter Plan",
  "Growth Plan (Popular)",
  "Pro Business Plan",
  "Scale Enterprise Plan",
];

async function seedAdTypesAndPlans() {
  try {
    const { type } = LEAD_ON_WHATSAPP;

    const legacyCount = await planModel.countDocuments({
      title: { $in: LEGACY_SEED_TITLES },
    });
    if (legacyCount > 0) {
      console.log(
        `ℹ️ ${legacyCount} Ad Package(s) still use old seed titles (${LEGACY_SEED_TITLES.join(", ")}). Left in place for an admin to review.`
      );
    }

    // Any objective of this type, enabled or not, means the catalog is set up. An admin may have
    // renamed it, emptied or moved its packages, or kept an older objective of the type; a restart
    // must not undo that or add packages next to theirs.
    if (await advertisementModel.exists({ advertisementType: type.advertisementType })) {
      console.log(
        "ℹ️ Ad Packages catalog OK. Existing objectives and packages were left in place."
      );
      return;
    }

    // A database with no objective of this type (a fresh one): create it with its four packages.
    // Insert-only upserts, so a second server booting at the same moment changes nothing. timestamps:
    // false with createdAt/updatedAt in $setOnInsert, so a record found here keeps its updatedAt.
    const now = new Date();
    const insertOnly = { upsert: true, new: true, timestamps: false };
    const adTypeDoc = await advertisementModel.findOneAndUpdate(
      { advertisementType: type.advertisementType },
      { $setOnInsert: { ...type, disable: false, createdAt: now, updatedAt: now } },
      insertOnly
    );

    for (const p of LEAD_ON_WHATSAPP.plans) {
      await planModel.findOneAndUpdate(
        { advertisementTypeId: adTypeDoc._id, title: p.title },
        {
          $setOnInsert: {
            ...p,
            advertisementTypeId: adTypeDoc._id,
            disable: false,
            createdAt: now,
            updatedAt: now,
          },
        },
        insertOnly
      );
    }

    console.log(
      `✅ Created the "${type.title}" objective with its default Ad Packages:`,
      CANONICAL_TITLES.join(", ")
    );
  } catch (error) {
    console.error("❌ Failed to seed ad types and plans:", error);
  }
}

module.exports = { seedAdTypesAndPlans, LEAD_ON_WHATSAPP };
