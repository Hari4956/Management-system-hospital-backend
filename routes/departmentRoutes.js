const express = require('express');
const {
  getDepartments,
  createDepartment,
  updateDepartment,
  deleteDepartment,
} = require('../controllers/departmentController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

// Any signed-in user may read the list (staff forms, filters and reports show departments).
router.get('/', getDepartments);
router.post('/', authorizePermission('departments.manage'), createDepartment);
router.put('/:id', authorizePermission('departments.manage'), updateDepartment);
router.delete('/:id', authorizePermission('departments.manage'), deleteDepartment);

module.exports = router;
