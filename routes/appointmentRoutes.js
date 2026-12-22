const express = require('express');
const {
  getAppointments,
  getAppointmentById,
  createAppointment,
  updateAppointment,
  updateAppointmentStatus,
  deleteAppointment,
} = require('../controllers/appointmentController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/', authorizePermission('appointments.view'), getAppointments);
router.get('/:id', authorizePermission('appointments.view'), getAppointmentById);
router.post('/', authorizePermission('appointments.create'), createAppointment);
router.put('/:id', authorizePermission('appointments.edit'), updateAppointment);
router.patch('/:id/status', authorizePermission('appointments.edit'), updateAppointmentStatus);
router.delete('/:id', authorizePermission('appointments.delete'), deleteAppointment);

module.exports = router;
