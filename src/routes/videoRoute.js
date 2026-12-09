const express = require('express')
const router = express.Router()
const controller = require('../controllers/videoController')
const { adminOnly } = require('../middlewares/authMidd')
const { requirePermission } = require('../middlewares/adminPermission')

const manageVideos = [adminOnly, requirePermission('TUTORIAL_VIDEO')]

router.post('/createVideo',manageVideos,controller.createVideo)
router.get('/getVideos',controller.getAllVideos)
router.put('/updateVideo',manageVideos,controller.updateVideo)
router.delete("/deleteVideo",manageVideos,controller.deleteVideo)

module.exports = router;