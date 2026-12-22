const express = require('express');
const {
  getInventory,
  getInventoryById,
  stockIn,
  stockOut,
  stockAdjustment,
  getExpiryReport,
  getLowStockReport,
  getStockHistory,
} = require('../controllers/inventoryController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticateJWT);

router.get('/expiry', authorizePermission('inventory.view'), getExpiryReport);
router.get('/low-stock', authorizePermission('inventory.view'), getLowStockReport);
router.get('/history', authorizePermission('inventory.view'), getStockHistory);

router.get('/', authorizePermission('inventory.view'), getInventory);
router.get('/:id', authorizePermission('inventory.view'), getInventoryById);

router.post('/stock-in', authorizePermission('inventory.create'), stockIn);
router.post('/stock-out', authorizePermission('inventory.create'), stockOut);
router.post('/adjustment', authorizePermission('inventory.adjust'), stockAdjustment);

module.exports = router;
