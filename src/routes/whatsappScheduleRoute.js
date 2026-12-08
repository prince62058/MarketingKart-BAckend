// Drip campaigns and Reminders (per account).
//   /whatsapp/drips: GET list · POST create · POST /import · GET/PUT/DELETE /:id (PUT { state } turns it on/off)
//                    POST /:id/enroll { phones | groupId } · GET /:id/enrollments · DELETE /:id/enrollments/:enrollmentId
//   /whatsapp/reminders: GET list · POST create · POST /import · PUT /:id (or just { status }) · DELETE /:id
const express = require("express");
const router = express.Router();
const { authUser } = require("../middlewares/authMidd");
const drips = require("../services/whatsappDripService");
const reminders = require("../services/whatsappReminderService");

const handle = (fn, status = 200) => async (req, res) => {
  try {
    res.status(status).json({ success: true, data: await fn(req) });
  } catch (error) {
    if (error instanceof drips.DripError || error instanceof reminders.ReminderError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error("[whatsapp schedules]", error.message);
    res.status(500).json({ success: false, message: "Something went wrong. Try again." });
  }
};

router.get("/whatsapp/drips", authUser, handle((req) => drips.list(req.user._id)));
router.post("/whatsapp/drips/import", authUser, handle((req) => drips.importMany(req.user._id, req.body?.rows)));
router.post("/whatsapp/drips", authUser, handle((req) => drips.create(req.user._id, req.body), 201));
router.get("/whatsapp/drips/:id", authUser, handle((req) => drips.get(req.user._id, req.params.id)));
router.put("/whatsapp/drips/:id", authUser, handle((req) => drips.update(req.user._id, req.params.id, req.body)));
router.delete("/whatsapp/drips/:id", authUser, handle((req) => drips.remove(req.user._id, req.params.id)));
router.post("/whatsapp/drips/:id/enroll", authUser, handle((req) => drips.enrollMany(req.user._id, req.params.id, req.body)));
router.get("/whatsapp/drips/:id/enrollments", authUser, handle((req) => drips.listEnrollments(req.user._id, req.params.id, req.query)));
router.delete("/whatsapp/drips/:id/enrollments/:enrollmentId", authUser, handle((req) => drips.unenroll(req.user._id, req.params.id, req.params.enrollmentId)));

router.get("/whatsapp/reminders", authUser, handle((req) => reminders.list(req.user._id)));
router.post("/whatsapp/reminders/import", authUser, handle((req) => reminders.importMany(req.user._id, req.body?.rows)));
router.post("/whatsapp/reminders", authUser, handle((req) => reminders.create(req.user._id, req.body), 201));
router.put("/whatsapp/reminders/:id", authUser, handle((req) => reminders.update(req.user._id, req.params.id, req.body)));
router.delete("/whatsapp/reminders/:id", authUser, handle((req) => reminders.remove(req.user._id, req.params.id)));

module.exports = router;
