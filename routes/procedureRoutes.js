const express = require('express');
const {
  getProcedures,
  lookupProcedures,
  getCategories,
  getProcedureById,
  createProcedure,
  updateProcedure,
  deleteProcedure,
} = require('../controllers/procedureController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/categories', authorizePermission('procedures.view'), getCategories);
router.get(
  '/lookup',
  authorizePermission('procedures.view', 'consultations.create', 'consultations.edit', 'billing.create'),
  lookupProcedures
);
router.get('/', authorizePermission('procedures.view', 'billing.create'), getProcedures);
router.get('/:id', authorizePermission('procedures.view', 'billing.create'), getProcedureById);
router.post('/', authorizePermission('procedures.create'), createProcedure);
router.put('/:id', authorizePermission('procedures.edit'), updateProcedure);
router.delete('/:id', authorizePermission('procedures.delete'), deleteProcedure);

module.exports = router;
