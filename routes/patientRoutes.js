const express = require('express');
const {
  getPatients,
  searchPatients,
  getPatientById,
  createPatient,
  updatePatient,
  deletePatient,
} = require('../controllers/patientController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');
const { getPatientHistory } = require('../controllers/historyController');

const router = express.Router();

router.use(authenticateJWT);

router.get('/', authorizePermission('patients.view'), getPatients);
// Billing staff (e.g. the pharmacist) look up the patient they are billing.
router.get('/search', authorizePermission('patients.view', 'billing.create'), searchPatients);
router.get('/:id/history', authorizePermission('patients.view'), getPatientHistory);
router.get('/:id', authorizePermission('patients.view'), getPatientById);
router.post('/', authorizePermission('patients.create'), createPatient);
router.put('/:id', authorizePermission('patients.edit'), updatePatient);
router.delete('/:id', authorizePermission('patients.delete'), deletePatient);

module.exports = router;
