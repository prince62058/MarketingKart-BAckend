// Super admin view of AI spend: what each feature and customer used, from the aiUsage rows the
// AI gateway writes for every Claude (and fallback OpenAI) request.
const AiUsage = require("../../models/aiUsageModel");
const User = require("../../models/userModel");
const aiSettings = require("../../services/ai/aiSettings");

const DAY = 24 * 60 * 60 * 1000;
const round = (n, d = 4) => Math.round((Number(n) || 0) * 10 ** d) / 10 ** d;

async function usage(query = {}) {
  const days = Math.min(90, Math.max(1, Number.parseInt(query.days, 10) || 30));
  const since = new Date(Date.now() - days * DAY);
  const match = { createdAt: { $gte: since } };
  const sum = {
    requests: { $sum: 1 },
    failed: { $sum: { $cond: ["$ok", 0, 1] } },
    costUsd: { $sum: "$costUsd" },
    inputTokens: { $sum: "$inputTokens" },
    outputTokens: { $sum: "$outputTokens" },
  };
  const tidy = (r) => ({ requests: r.requests, failed: r.failed, costUsd: round(r.costUsd), inputTokens: r.inputTokens, outputTokens: r.outputTokens });

  const [byProvider, byFeature, byModel, perDay, top] = await Promise.all([
    AiUsage.aggregate([{ $match: match }, { $group: { _id: "$provider", ...sum } }]),
    AiUsage.aggregate([{ $match: match }, { $group: { _id: "$feature", ...sum } }, { $sort: { costUsd: -1 } }]),
    AiUsage.aggregate([{ $match: match }, { $group: { _id: { provider: "$provider", model: "$model" }, ...sum } }, { $sort: { costUsd: -1 } }]),
    AiUsage.aggregate([
      { $match: match },
      { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "Asia/Kolkata" } }, ...sum } },
      { $sort: { _id: 1 } },
    ]),
    AiUsage.aggregate([
      { $match: { ...match, userId: { $ne: null } } },
      { $group: { _id: "$userId", ...sum } },
      { $sort: { costUsd: -1 } },
      { $limit: 10 },
    ]),
  ]);
  const off = new Set((await aiSettings.current().catch(() => ({ blockedUsers: [] }))).blockedUsers);
  const people = new Map(
    (await User.find({ _id: { $in: top.map((t) => t._id) } }).select("name mobile email").lean()).map((u) => [String(u._id), u])
  );

  return {
    days,
    since,
    providers: Object.fromEntries(byProvider.map((r) => [r._id, tidy(r)])),
    features: byFeature.map((r) => ({ feature: r._id, ...tidy(r) })),
    models: byModel.map((r) => ({ provider: r._id.provider, model: r._id.model, ...tidy(r) })),
    perDay: perDay.map((r) => ({ day: r._id, ...tidy(r) })),
    topCustomers: top.map((r) => {
      const u = people.get(String(r._id));
      return { userId: String(r._id), name: u?.name || null, mobile: u?.mobile ?? null, email: u?.email || null, aiEnabled: !off.has(String(r._id)), ...tidy(r) };
    }),
  };
}

module.exports = { usage };
