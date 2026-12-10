#!/usr/bin/env node
/**
 * One-off launch reset. Empties every customer collection in the database, keeping exactly one
 * admin login and the settings the app needs to run (ad types, plans, packages, categories,
 * company/fee settings, module switches, invoice templates, FAQ, WhatsApp/RCS plans and rates,
 * AI Video settings, global WhatsApp menu and chatbot settings).
 *
 * IRREVERSIBLE. Nothing on Meta, in Spaces or in Redis is touched.
 *
 *   MONGO_URI=... node src/scripts/resetForLaunch.js --db=<database name> --keep-admin=<user id>
 *       prints what would be deleted, changes nothing
 *   MONGO_URI=... node src/scripts/resetForLaunch.js --db=<database name> --keep-admin=<user id> --execute
 *       deletes it
 *
 * --db must equal the database MONGO_URI points at, and --keep-admin must be an existing ADMIN
 * user, or the script stops before touching anything.
 */
const mongoose = require("mongoose");

// Settings the app cannot run without. Everything else is customer data.
const KEEP = new Set([
  "advertisementmodels",
  "adbudgetsettings",
  "aisettings",
  "aiimageplans",
  "aivideosettings",
  "businesscategories",
  "cities",
  "citymodels",
  "companies",
  "countries",
  "countrymodels",
  "faqmodels",
  "homepages",
  "homepagemodels",
  "imagecategories",
  "invoicetemplates",
  "moduleflags",
  "offerings",
  "offeringsmodels",
  "packageincludes",
  "packegincludes",
  "packagemodels",
  "planmodels",
  "premiumplans",
  "premiumplanmodels",
  "rcsplanmodels",
  "rcssettings",
  "reelsamples",
  "states",
  "statemodels",
  "whatsappaccountmenus",
  "whatsappchatbotplans",
  "whatsappchatbotsettings",
  "whatsappplanmodels",
  "whatsapprates",
]);
const USERS = "usermodels";

function arg(name) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
}

async function main() {
  const uri = process.env.MONGO_URI;
  const expectedDb = arg("db");
  const keepAdmin = arg("keep-admin");
  const execute = arg("execute") === true;
  if (!uri) throw new Error("MONGO_URI is not set");
  if (!expectedDb || expectedDb === true) throw new Error("--db=<database name> is required");
  if (!keepAdmin || !mongoose.Types.ObjectId.isValid(keepAdmin)) throw new Error("--keep-admin=<user id> is required");

  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (db.databaseName !== expectedDb) throw new Error(`Connected to "${db.databaseName}", not "${expectedDb}". Stopped.`);

  const adminId = new mongoose.Types.ObjectId(keepAdmin);
  const admin = await db.collection(USERS).findOne({ _id: adminId }, { projection: { name: 1, userType: 1 } });
  if (!admin || admin.userType !== "ADMIN") throw new Error("--keep-admin is not an existing ADMIN user. Stopped.");

  const names = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .filter((n) => !n.startsWith("system."))
    .sort();

  const plan = [];
  for (const name of names) {
    const col = db.collection(name);
    if (KEEP.has(name)) {
      plan.push({ name, action: "keep", count: await col.countDocuments() });
    } else if (name === USERS) {
      plan.push({ name, action: "delete all but admin", count: await col.countDocuments({ _id: { $ne: adminId } }) });
    } else {
      plan.push({ name, action: "delete", count: await col.countDocuments() });
    }
  }

  console.log(`Database: ${db.databaseName}`);
  console.log(`Admin kept: ${admin.name} (${keepAdmin})`);
  for (const p of plan) if (p.count || p.action === "keep") console.log(`  ${p.action.padEnd(20)} ${p.name}: ${p.count}`);
  const total = plan.filter((p) => p.action !== "keep").reduce((s, p) => s + p.count, 0);
  console.log(`Documents to delete: ${total}`);

  if (!execute) {
    console.log("Dry run only. Add --execute to delete.");
    return;
  }

  for (const p of plan) {
    if (p.action === "keep" || !p.count) continue;
    const filter = p.name === USERS ? { _id: { $ne: adminId } } : {};
    const { deletedCount } = await db.collection(p.name).deleteMany(filter);
    console.log(`  deleted ${deletedCount} from ${p.name}`);
  }
  // The kept admin starts with empty wallets and no links to deleted businesses.
  await db.collection(USERS).updateOne(
    { _id: adminId },
    { $set: { wallet: 0, whatsappWallet: 0 }, $unset: { activeBusinessId: "", businessId: "" } },
  );

  const left = [];
  for (const p of plan) {
    if (p.action === "keep") continue;
    const n = await db.collection(p.name).countDocuments(p.name === USERS ? { _id: { $ne: adminId } } : {});
    if (n) left.push(`${p.name}:${n}`);
  }
  console.log(left.length ? `Still present: ${left.join(" ")}` : "Done. Every customer collection is empty.");
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
