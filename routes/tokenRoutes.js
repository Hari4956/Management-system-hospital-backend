const express = require('express');
const { getCurrentToken, callNextToken, recallToken } = require('../controllers/tokenController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/current', authorizePermission('appointments.view'), getCurrentToken);
router.post('/next', authorizePermission('appointments.edit'), callNextToken);
router.post('/recall', authorizePermission('appointments.edit'), recallToken);

module.exports = router;
