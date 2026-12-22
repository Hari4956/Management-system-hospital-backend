const express = require('express');
const {
  getOverview,
  getAvailability,
  getDoctorSchedule,
  updateDoctorSchedule,
  createLeave,
  deleteLeave,
} = require('../controllers/scheduleController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();
router.use(authenticateJWT);

// Anyone who works with appointments, consultations or staff can see doctor availability.
const canView = authorizePermission('appointments.view', 'consultations.view', 'users.view', 'schedules.manage', 'schedules.leave');

router.get('/', canView, getOverview);
router.get('/availability', canView, getAvailability);
router.get('/:doctorId', canView, getDoctorSchedule);
router.put('/:doctorId', authorizePermission('schedules.manage'), updateDoctorSchedule);
// Leave: schedules.manage / schedules.leave, or a doctor for their own leave (checked in the controller).
router.post('/:doctorId/leaves', canView, createLeave);
router.delete('/:doctorId/leaves/:leaveId', canView, deleteLeave);

module.exports = router;
