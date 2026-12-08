// Opt-in / opt-out keywords and replies (per account).
//   GET /whatsapp/opt-settings · PUT /whatsapp/opt-settings
const express = require("express");
const router = express.Router();
const { authUser } = require("../middlewares/authMidd");
const svc = require("../services/whatsappOptService");

const handle = (fn) => async (req, res) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (error) {
    if (error instanceof svc.OptError) return res.status(error.status).json({ success: false, message: error.message });
    console.error("[whatsapp opt]", error.message);
    res.status(500).json({ success: false, message: "Something went wrong. Try again." });
  }
};

router.get("/whatsapp/opt-settings", authUser, handle((req) => svc.get(req.user._id)));
router.put("/whatsapp/opt-settings", authUser, handle((req) => svc.save(req.user._id, req.body)));

module.exports = router;
