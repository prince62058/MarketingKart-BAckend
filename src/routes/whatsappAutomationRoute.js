// Suggested replies, autoresponders and keyword chatbots (per account).
//   /whatsapp/quick-replies, /whatsapp/autoresponders, /whatsapp/chatbots
//   POST /whatsapp/quick-replies/:id/send { conversationId } — send one into a chat from the inbox
//   GET list · POST create · PUT /:id update (or just { status }) · DELETE /:id · POST /import (move from a browser)
const express = require("express");
const router = express.Router();
const { authUser } = require("../middlewares/authMidd");
const svc = require("../services/whatsappAutomationService");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) });
  } catch (error) {
    if (error instanceof svc.AutomationError) return res.status(error.status).json({ success: false, message: error.message });
    console.error("[whatsapp automations]", error.message);
    res.status(500).json({ success: false, message: "Something went wrong. Try again." });
  }
};

router.post("/whatsapp/quick-replies/:id/send", authUser, handle((req) => svc.sendQuickReply(req.user._id, req.params.id, req.body?.conversationId, {
  userId: (req.authUser || req.user)._id,
  name: req.agent ? req.agent.name : (req.user.name || "Owner"),
})));

for (const path of Object.keys(svc.KINDS)) {
  router.get(`/whatsapp/${path}`, authUser, handle((req) => svc.list(req.user._id, path)));
  router.post(`/whatsapp/${path}/import`, authUser, handle((req) => svc.importMany(req.user._id, path, req.body?.rows)));
  router.post(`/whatsapp/${path}`, authUser, handle((req) => svc.create(req.user._id, path, req.body), 201));
  router.put(`/whatsapp/${path}/:id`, authUser, handle((req) => svc.update(req.user._id, path, req.params.id, req.body)));
  router.delete(`/whatsapp/${path}/:id`, authUser, handle((req) => svc.remove(req.user._id, path, req.params.id)));
}

module.exports = router;
