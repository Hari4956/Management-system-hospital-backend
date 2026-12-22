const express = require('express');
const {
  lookupMedicines,
  getMedicineSuppliers,
  getMedicines,
  getMedicineById,
  createMedicine,
  bulkImportMedicines,
  updateMedicine,
  deleteMedicine,
  getCategories,
  createCategory,
} = require('../controllers/medicineController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/categories', authorizePermission('medicines.view'), getCategories);
router.post('/categories', authorizePermission('medicines.create'), createCategory);
router.get('/suppliers', authorizePermission('medicines.view', 'medicines.create', 'medicines.edit'), getMedicineSuppliers);

// Billing staff need to look up medicines and prices to dispense them.
// Prescribing lookup (doctors): names, strength, type and in-stock flag only.
router.get(
  '/lookup',
  authorizePermission('consultations.create', 'consultations.edit', 'medicines.view', 'billing.create'),
  lookupMedicines
);
router.get('/', authorizePermission('medicines.view', 'billing.create'), getMedicines);
router.get('/:id', authorizePermission('medicines.view', 'billing.create'), getMedicineById);
router.post('/', authorizePermission('medicines.create'), createMedicine);
router.post('/bulk', authorizePermission('medicines.create'), bulkImportMedicines);
router.put('/:id', authorizePermission('medicines.edit'), updateMedicine);
router.delete('/:id', authorizePermission('medicines.delete'), deleteMedicine);

module.exports = router;
