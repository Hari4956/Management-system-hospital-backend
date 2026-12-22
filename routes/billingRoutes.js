const express = require('express');
const {
  getBills,
  getBillById,
  createBill,
  updateBill,
  deleteBill,
  recordPayment,
  recordReturn,
  getPayments,
  getPrintInvoice,
  getBillableConsultations,
  getPrescriptionForBilling,
  getBillingConfig,
} = require('../controllers/billingController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/payments/log', authorizePermission('billing.view'), getPayments);
// Billing-scoped lookups (no clinical detail), so front-desk staff can dispense prescriptions.
router.get('/lookup/config', authorizePermission('billing.create', 'payments.create'), getBillingConfig);
router.get('/lookup/consultations', authorizePermission('billing.create'), getBillableConsultations);
router.get('/lookup/consultations/:id/prescription', authorizePermission('billing.create'), getPrescriptionForBilling);
router.get('/', authorizePermission('billing.view'), getBills);
router.get('/:id', authorizePermission('billing.view'), getBillById);
router.get('/:id/print', authorizePermission('billing.view'), getPrintInvoice);

router.post('/', authorizePermission('billing.create'), createBill);
router.put('/:id', authorizePermission('billing.edit'), updateBill);
router.delete('/:id', authorizePermission('billing.delete'), deleteBill);

router.post('/:id/payment', authorizePermission('payments.create'), recordPayment);
router.post('/:id/return', authorizePermission('billing.edit'), recordReturn);

module.exports = router;
