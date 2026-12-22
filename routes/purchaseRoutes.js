const express = require('express');
const {
  getPurchases,
  getPurchaseById,
  createPurchase,
  updatePurchase,
  deletePurchase,
  recordPayment,
  recordReturn,
  getPrintInvoice,
} = require('../controllers/purchaseController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/', authorizePermission('purchases.view'), getPurchases);
router.get('/:id', authorizePermission('purchases.view'), getPurchaseById);
router.get('/:id/print', authorizePermission('purchases.view'), getPrintInvoice);

router.post('/', authorizePermission('purchases.create'), createPurchase);
router.put('/:id', authorizePermission('purchases.edit'), updatePurchase);
router.delete('/:id', authorizePermission('purchases.delete'), deletePurchase);

router.post('/:id/payment', authorizePermission('purchases.edit'), recordPayment);
router.post('/:id/return', authorizePermission('purchases.edit'), recordReturn);

module.exports = router;
