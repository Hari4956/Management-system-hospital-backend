const express = require('express');
const {
  getDashboardAnalytics,
  getRevenueReport,
  getPatientReport,
  getDoctorReport,
  getMedicineReport,
  getInventoryReport,
  getPurchaseReport,
  getPaymentReport,
  exportReport,
} = require('../controllers/reportController');
const { getPharmacyDashboard } = require('../controllers/pharmacyDashboardController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/dashboard', authorizePermission('reports.view', 'dashboard.view'), getDashboardAnalytics);
// Pharmacist landing page: stock, expiry, medicine sales, supplier dues.
router.get('/pharmacy-dashboard', authorizePermission('inventory.view', 'medicines.view', 'reports.view'), getPharmacyDashboard);
router.get('/revenue', authorizePermission('reports.view'), getRevenueReport);
router.get('/patients', authorizePermission('reports.view'), getPatientReport);
router.get('/doctors', authorizePermission('reports.view'), getDoctorReport);
router.get('/medicines', authorizePermission('reports.view'), getMedicineReport);
router.get('/inventory', authorizePermission('reports.view'), getInventoryReport);
router.get('/purchases', authorizePermission('reports.view'), getPurchaseReport);
router.get('/payments', authorizePermission('reports.view'), getPaymentReport);

router.get('/export', authorizePermission('reports.export'), exportReport);

module.exports = router;
