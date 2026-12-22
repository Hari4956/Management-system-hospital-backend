const express = require('express');
const {
  getSuppliers,
  getSupplierById,
  createSupplier,
  updateSupplier,
  deleteSupplier,
  getSupplierPurchases,
} = require('../controllers/supplierController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/', authorizePermission('suppliers.view'), getSuppliers);
router.get('/:id', authorizePermission('suppliers.view'), getSupplierById);
router.get('/:id/purchases', authorizePermission('suppliers.view'), getSupplierPurchases);
router.post('/', authorizePermission('suppliers.create'), createSupplier);
router.put('/:id', authorizePermission('suppliers.edit'), updateSupplier);
router.delete('/:id', authorizePermission('suppliers.delete'), deleteSupplier);

module.exports = router;
