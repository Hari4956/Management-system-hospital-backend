const express = require('express');
const {
  getConsultations,
  getConsultationById,
  createConsultation,
  updateConsultation,
  getDoctorQueue,
} = require('../controllers/consultationController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/doctors/queue', authorizePermission('consultations.view'), getDoctorQueue);
router.get('/', authorizePermission('consultations.view'), getConsultations);
router.get('/:id', authorizePermission('consultations.view'), getConsultationById);
router.post('/', authorizePermission('consultations.create'), createConsultation);
router.put('/:id', authorizePermission('consultations.edit'), updateConsultation);

module.exports = router;
