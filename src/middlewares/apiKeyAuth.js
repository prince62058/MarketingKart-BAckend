const developer = require("../services/whatsappDeveloperService");
const Key = require("../models/whatsappApiKeyModel");

module.exports = async function apiKeyAuth(req, res, next) {
  const header = req.get("authorization") || "";
  const raw = header.toLowerCase().startsWith("bearer ")
    ? header.slice(7).trim()
    : String(req.get("x-api-key") || "").trim();
  if (!raw) {
    return res.status(401).json({ success: false, message: "Send the project key in Authorization: Bearer mk_live_…" });
  }
  try {
    const found = await developer.authenticate(raw);
    if (found?.disabled) {
      return res.status(403).json({ success: false, message: "This account is disabled" });
    }
    if (!found?.user || !found?.key) {
      return res.status(401).json({ success: false, message: "This project key is not valid" });
    }
    // Any accepted call marks the key as used (at most once a minute), not only a WhatsApp send,
    // so read-only and chatbot keys show when they were last used. Not awaited: it must not slow
    // down or fail the request. The hash in the filter keeps a call made with the old secret from
    // marking a key that was just regenerated as used.
    Key.updateOne(
      { _id: found.key._id, hash: found.key.hash, $or: [{ lastUsedAt: null }, { lastUsedAt: { $lt: new Date(Date.now() - 60000) } }] },
      { $set: { lastUsedAt: new Date() } }
    ).catch(() => {});
    req.user = found.user;
    req.apiKey = found.key;
    return next();
  } catch (error) {
    return res.status(500).json({ success: false, message: "Could not check the project key" });
  }
};
