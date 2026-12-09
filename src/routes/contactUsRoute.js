const express = require('express');
const { 
  getAllContactUs, 
  createContactUs,
  deleteContactUs,
  updateContactStatus,
  updateContactUs 
} = require('../controllers/contactUsController');

const { adminOnly } = require('../middlewares/authMidd');
const { requirePermission } = require('../middlewares/adminPermission');

const router = express.Router();

// The inbox holds customers' names, emails and phone numbers: staff need the Contact Us permission.
const manageContactUs = [adminOnly, requirePermission('CONTACT_US')];

// GET request to fetch contact us information
router.get('/getAllContactUs', manageContactUs, getAllContactUs);

// POST request to submit contact us form
router.post('/createContactUs', require('../middlewares/rateLimit').limits.publicForm, require('../middlewares/authMidd').optionalAuth, createContactUs);

// DELETE request to delete contact submission
router.delete('/deleteContactUs/:id', manageContactUs, deleteContactUs);

// PUT request to update status of contact submission
router.put('/updateContactStatus/:id', manageContactUs, updateContactStatus);

// PUT request to fully edit contact submission
router.put('/updateContactUs/:id', manageContactUs, updateContactUs);

module.exports = router;