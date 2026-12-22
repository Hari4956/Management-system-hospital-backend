const express = require('express');
const {
  getUsers,
  getDoctors,
  getUserById,
  createUser,
  updateUser,
  toggleUserStatus,
  resetUserPassword,
  deleteUser,
} = require('../controllers/userController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');
const { createUserRules } = require('../validators/authValidator');
const { getDoctorHistory } = require('../controllers/historyController');

const router = express.Router();

router.use(authenticateJWT);

router.get('/', authorizePermission('users.view'), getUsers);
// Must be declared before '/:id'
router.get('/doctors', authorizePermission('appointments.view', 'consultations.view', 'users.view'), getDoctors);
router.get('/doctors/:id/history', authorizePermission('appointments.view', 'consultations.view', 'users.view'), getDoctorHistory);
router.get('/:id', authorizePermission('users.view'), getUserById);
router.post('/', authorizePermission('users.create'), createUserRules, createUser);
router.put('/:id', authorizePermission('users.edit'), updateUser);
router.patch('/:id/status', authorizePermission('users.edit'), toggleUserStatus);
router.patch('/:id/reset-password', authorizePermission('users.edit'), resetUserPassword);
router.delete('/:id', authorizePermission('users.delete'), deleteUser);

module.exports = router;
