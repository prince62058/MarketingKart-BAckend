// Admin "WhatsApp Follow-ups": the company number's welcome and follow-up messages.
// Admin accounts only; staff need the COMPANY permission (same as Company Settings).
const express = require("express");
const { adminOnly } = require("../middlewares/authMidd");
const { requirePermission } = require("../middlewares/adminPermission");
const service = require("../services/whatsappNudgeAdmin");

const router = express.Router();
const admin = [...adminOnly, requirePermission("COMPANY")];
const base = "/admin/whatsapp-followups";

const handle = (fn) => async (req, res) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error("[wa follow-up admin]", error);
    res.status(status).json({ success: false, message: status >= 500 ? "Something went wrong" : error.message });
  }
};

const adminId = (req) => (req.authUser || req.user)?._id;

router.get(`${base}`, admin, handle((req) => service.overview({ status: req.query.status })));
router.put(`${base}/settings`, admin, handle((req) => service.updateSettings(req.body || {}, adminId(req))));
router.get(`${base}/templates`, admin, handle(() => service.templates()));
router.post(`${base}/templates/submit`, admin, handle((req) => service.submit(req.body?.names)));
router.post(`${base}/test`, admin, handle((req) => service.sendTest(req.body || {})));
router.post(`${base}/:id/cancel`, admin, handle((req) => service.cancel(req.params.id)));

module.exports = router;
