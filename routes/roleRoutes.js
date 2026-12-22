const express = require('express');
const { getRoles, createRole, updateRole, deleteRole } = require('../controllers/roleController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');
const { createRoleRules } = require('../validators/authValidator');

const router = express.Router();

router.use(authenticateJWT);

router.get('/', authorizePermission('roles.manage'), getRoles);
router.post('/', authorizePermission('roles.manage'), createRoleRules, createRole);
router.put('/:id', authorizePermission('roles.manage'), updateRole);
router.delete('/:id', authorizePermission('roles.manage'), deleteRole);

module.exports = router;
