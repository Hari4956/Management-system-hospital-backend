const express = require('express');
const { getQueue, getPrescriptionDocument, updateDispenseStatus } = require('../controllers/prescriptionController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

// The queue is the pharmacy's work list across all doctors and patients, so it needs the
// pharmacy permission. (prescriptions.view alone is held by the Doctor role.)
router.get('/queue', authorizePermission('prescriptions.dispense'), getQueue);
router.get('/:id/document', authorizePermission('prescriptions.dispense'), getPrescriptionDocument);
router.patch('/:id/dispense-status', authorizePermission('prescriptions.dispense'), updateDispenseStatus);

module.exports = router;
