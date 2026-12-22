const express = require('express');
const {
  getSettings,
  updateSettings,
  getAuditLogs,
  createBackup,
  getBackupHistory,
  restoreBackup,
} = require('../controllers/settingsController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

// NOTE: this router is mounted at the /api/v1 root, so authentication is applied
// per-route (not router.use) — otherwise every unknown /api/v1/* path would 401 instead of 404.
const auth = (...perms) => [authenticateJWT, authorizePermission(...perms)];

// Settings
router.get('/settings', auth('settings.view', 'settings.manage'), getSettings);
router.put('/settings', auth('settings.edit', 'settings.manage'), updateSettings);

// Audit Logs (read-only, immutable)
router.get('/audit-logs', auth('audit.view'), getAuditLogs);

// Notifications moved to routes/notificationRoutes.js (mounted at /api/v1/notifications).

// Backups
router.post('/backups', auth('backup.manage'), createBackup);
router.get('/backups/history', auth('backup.manage'), getBackupHistory);
router.post('/backups/restore', auth('backup.manage'), restoreBackup);

module.exports = router;
