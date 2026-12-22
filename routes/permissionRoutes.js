const express = require('express');
const { getPermissions } = require('../controllers/permissionController');
const { authenticateJWT } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/', getPermissions);

module.exports = router;
