const mongoose = require('mongoose');

const NOTIFICATION_TYPES = [
  'Low Stock Alert',
  'Medicine Expiry Alert',
  'Pending Payments',
  'Follow-up Reminder',
  'New Prescription',
  'Purchase Completed',
  'Backup Completed',
  'Doctor Leave',
  'Schedule Updated',
  'System Errors',
  'General',
];

const NOTIFICATION_SEVERITIES = ['info', 'success', 'warning', 'critical'];

const notificationSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: NOTIFICATION_TYPES,
      default: 'General',
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    message: {
      type: String,
      default: '',
    },
    // Older documents have no severity: readers treat a missing value as 'info'.
    severity: {
      type: String,
      enum: NOTIFICATION_SEVERITIES,
      default: 'info',
    },
    // In-app path (e.g. '/inventory') the UI navigates to when the notification is opened.
    link: {
      type: String,
      default: '',
      trim: true,
    },
    // Read flag for personal notifications (createdFor set). Broadcasts use readBy instead.
    isRead: {
      type: Boolean,
      default: false,
    },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
    },
    // null => broadcast (optionally narrowed by audienceRoles)
    createdFor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    // Broadcast audience by role name (admin announcements).
    audienceRoles: {
      type: [String],
      default: [],
    },
    // Broadcast audience by permission: anyone whose role holds ANY of these keys sees it.
    // System alerts use this so custom/combined roles (e.g. Receptionist + Pharmacist)
    // receive the alerts for the work they do. Both lists empty => every user.
    audiencePermissions: {
      type: [String],
      default: [],
    },
    // Per-user read receipts for broadcast notifications (createdFor === null).
    readBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      default: [],
    },
    // Per-user dismissals for broadcast notifications.
    dismissedBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      default: [],
    },
    // Stable key for recurring/system alerts so re-runs never create duplicates.
    dedupeKey: {
      type: String,
      default: undefined,
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: undefined,
    },
  },
  { timestamps: true }
);

notificationSchema.index({ dedupeKey: 1 }, { unique: true, sparse: true });
notificationSchema.index({ createdFor: 1, createdAt: -1 });
notificationSchema.index({ createdAt: -1 });
// Expired notifications are removed by MongoDB (docs with expiresAt null are kept).
notificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Notification = mongoose.model('Notification', notificationSchema);
Notification.TYPES = NOTIFICATION_TYPES;
Notification.SEVERITIES = NOTIFICATION_SEVERITIES;

module.exports = Notification;
