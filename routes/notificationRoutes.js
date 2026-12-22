const express = require('express');
const {
  getNotifications,
  getUnreadCount,
  markNotificationRead,
  markNotificationUnread,
  markAllRead,
  dismissNotification,
  createAnnouncement,
} = require('../controllers/notificationController');
const { authenticateJWT, authorizePermission } = require('../middlewares/authMiddleware');

const router = express.Router();

// Every authenticated user gets the notifications addressed to them (personal,
// role-targeted or global broadcasts); the controller scopes all queries per user.
router.use(authenticateJWT);

router.get('/', getNotifications);
// Static paths must be declared before '/:id'.
router.get('/unread-count', getUnreadCount);
router.patch('/read-all', markAllRead);
router.post('/', authorizePermission('notifications.manage'), createAnnouncement);

router.patch('/:id/read', markNotificationRead);
router.put('/:id/read', markNotificationRead); // backward-compatible alias
router.patch('/:id/unread', markNotificationUnread);
router.delete('/:id', dismissNotification);

module.exports = router;
