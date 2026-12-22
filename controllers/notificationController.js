const mongoose = require('mongoose');
const Notification = require('../models/Notification');
const Role = require('../models/Role');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { escapeRegex } = require('../utils/escapeRegex');
const { notify } = require('../utils/notificationService');

const DAY_MS = 24 * 60 * 60 * 1000;
const STATUSES = ['all', 'unread', 'read'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isObjectId = (id) => /^[a-f0-9]{24}$/i.test(String(id || '')) && mongoose.Types.ObjectId.isValid(String(id));
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

// ─── Query building ─────────────────────────────────────────

/** Who the user is, as needed by every query. */
const viewerOf = (req) => {
  const perms = Array.isArray(req.user.permissions) ? req.user.permissions : [];
  return {
    uid: new mongoose.Types.ObjectId(String(req.user._id)),
    role: req.user.role || '',
    perms: perms.filter((p) => typeof p === 'string' && p !== '*'),
    isAdmin: perms.includes('*'),
  };
};

const isEmptyList = (field) => ({ $or: [{ [field]: { $exists: false } }, { [field]: { $size: 0 } }] });

/**
 * Notifications addressed to this viewer, not dismissed by them and not expired:
 *  - personal (createdFor = me), or
 *  - broadcast with no audience at all (no roles and no permissions), or
 *  - broadcast whose audienceRoles include my role, or
 *  - broadcast whose audiencePermissions include any permission I hold.
 * Admin ('*') sees every broadcast.
 */
const visibilityFilter = ({ uid, role, perms = [], isAdmin }) => {
  const broadcast = isAdmin
    ? { createdFor: null }
    : {
        createdFor: null,
        $or: [
          { $and: [isEmptyList('audienceRoles'), isEmptyList('audiencePermissions')] },
          ...(role ? [{ audienceRoles: role }] : []),
          ...(perms.length ? [{ audiencePermissions: { $in: perms } }] : []),
        ],
      };
  return {
    $and: [
      { $or: [{ createdFor: uid }, broadcast] },
      { dismissedBy: { $ne: uid } },
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] },
    ],
  };
};

const unreadFilter = (uid) => ({
  $or: [
    { createdFor: uid, isRead: { $ne: true } },
    { createdFor: null, readBy: { $ne: uid } },
  ],
});
const readFilter = (uid) => ({
  $or: [
    { createdFor: uid, isRead: true },
    { createdFor: null, readBy: uid },
  ],
});

/** Aggregation expression: is this doc read by uid? */
const readExpr = (uid) => ({
  $cond: [
    { $eq: [{ $ifNull: ['$createdFor', null] }, null] },
    { $in: [uid, { $ifNull: ['$readBy', []] }] },
    { $eq: ['$isRead', true] },
  ],
});

const parseDay = (value, endOfDay) => {
  if (!DATE_RE.test(value)) return null;
  const d = new Date(`${value}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  return endOfDay ? new Date(d.getTime() + DAY_MS) : d;
};

/**
 * Parse & validate filter params. Returns { error } or
 * { status, type, severity, base[], parts: { status, type, severity } } where `base`
 * holds the search/date conditions and `parts` the facet-able ones (as query objects).
 */
const parseFilters = (query, viewer) => {
  const status = str(query.status).toLowerCase() || 'all';
  if (!STATUSES.includes(status)) return { error: `Invalid status. Use one of: ${STATUSES.join(', ')}` };

  const type = str(query.type);
  if (type && type !== 'all' && !Notification.TYPES.includes(type)) return { error: 'Invalid notification type' };

  const severity = str(query.severity).toLowerCase();
  if (severity && severity !== 'all' && !Notification.SEVERITIES.includes(severity)) return { error: 'Invalid severity' };

  const base = [];
  const search = str(query.search).slice(0, 100);
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    base.push({ $or: [{ title: rx }, { message: rx }] });
  }

  const startRaw = str(query.startDate);
  const endRaw = str(query.endDate);
  const start = startRaw ? parseDay(startRaw, false) : null;
  const end = endRaw ? parseDay(endRaw, true) : null;
  if (startRaw && !start) return { error: 'Invalid startDate (expected YYYY-MM-DD)' };
  if (endRaw && !end) return { error: 'Invalid endDate (expected YYYY-MM-DD)' };
  if (start && end && start >= end) return { error: 'startDate must be on or before endDate' };
  if (start || end) {
    const range = {};
    if (start) range.$gte = start;
    if (end) range.$lt = end;
    base.push({ createdAt: range });
  }

  const parts = {};
  if (status === 'unread') parts.status = unreadFilter(viewer.uid);
  if (status === 'read') parts.status = readFilter(viewer.uid);
  // Documents created before these fields existed count as General / info.
  if (type && type !== 'all') parts.type = { type: type === 'General' ? { $in: ['General', null] } : type };
  if (severity && severity !== 'all') {
    parts.severity = { severity: severity === 'info' ? { $in: ['info', null] } : severity };
  }

  return { status, type: type || 'all', severity: severity || 'all', base, parts };
};

const andOf = (conds) => {
  const list = conds.filter(Boolean);
  if (!list.length) return {};
  return list.length === 1 ? list[0] : { $and: list };
};

/** Shape a raw doc for the API: per-user isRead, no internal arrays. */
const shape = (doc, uid) => {
  const isBroadcast = !doc.createdFor;
  const readBy = Array.isArray(doc.readBy) ? doc.readBy : [];
  const id = String(uid);
  return {
    _id: doc._id,
    type: doc.type || 'General',
    title: doc.title,
    message: doc.message || '',
    severity: doc.severity || 'info',
    link: doc.link || '',
    isBroadcast,
    audienceRoles: isBroadcast ? doc.audienceRoles || [] : [],
    isRead: isBroadcast ? readBy.some((r) => String(r) === id) : Boolean(doc.isRead),
    meta: doc.meta || null,
    expiresAt: doc.expiresAt || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
};

// ─── Handlers ───────────────────────────────────────────────

// GET /api/v1/notifications
const getNotifications = async (req, res, next) => {
  try {
    const viewer = viewerOf(req);
    const f = parseFilters(req.query, viewer);
    if (f.error) return sendError(res, f.error, null, HTTP_STATUS.BAD_REQUEST);

    const pageNum = Math.max(1, parseInt(str(req.query.page), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(str(req.query.limit), 10) || 20));

    const baseMatch = andOf([visibilityFilter(viewer), ...f.base]);
    const listMatch = andOf([f.parts.status, f.parts.type, f.parts.severity]);
    const isReadExpr = readExpr(viewer.uid);

    // One round trip: page + total + facet counts (each facet ignores its own filter).
    const [result] = await Notification.aggregate([
      { $match: baseMatch },
      {
        $facet: {
          items: [
            { $match: listMatch },
            { $sort: { createdAt: -1, _id: -1 } },
            { $skip: (pageNum - 1) * limitNum },
            { $limit: limitNum },
            { $project: { dismissedBy: 0, dedupeKey: 0, __v: 0 } },
          ],
          total: [{ $match: listMatch }, { $count: 'n' }],
          statusCounts: [
            { $match: andOf([f.parts.type, f.parts.severity]) },
            { $group: { _id: null, total: { $sum: 1 }, unread: { $sum: { $cond: [isReadExpr, 0, 1] } } } },
          ],
          byType: [
            { $match: andOf([f.parts.status, f.parts.severity]) },
            { $group: { _id: { $ifNull: ['$type', 'General'] }, n: { $sum: 1 } } },
          ],
          bySeverity: [
            { $match: andOf([f.parts.status, f.parts.type]) },
            { $group: { _id: { $ifNull: ['$severity', 'info'] }, n: { $sum: 1 } } },
          ],
        },
      },
    ]);

    const total = (result.total[0] && result.total[0].n) || 0;
    const sc = result.statusCounts[0] || { total: 0, unread: 0 };
    const byType = Object.fromEntries(Notification.TYPES.map((t) => [t, 0]));
    result.byType.forEach((r) => {
      byType[r._id] = r.n;
    });
    const bySeverity = Object.fromEntries(Notification.SEVERITIES.map((s) => [s, 0]));
    result.bySeverity.forEach((r) => {
      bySeverity[r._id] = r.n;
    });

    return sendSuccess(
      res,
      'Notifications retrieved',
      {
        notifications: result.items.map((d) => shape(d, viewer.uid)),
        counts: { total: sc.total, unread: sc.unread, read: sc.total - sc.unread, byType, bySeverity },
      },
      HTTP_STATUS.OK,
      { page: pageNum, limit: limitNum, total, totalPages: Math.max(1, Math.ceil(total / limitNum)) }
    );
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/notifications/unread-count
const getUnreadCount = async (req, res, next) => {
  try {
    const viewer = viewerOf(req);
    const unread = await Notification.countDocuments(andOf([visibilityFilter(viewer), unreadFilter(viewer.uid)]));
    return sendSuccess(res, 'Unread count retrieved', { unread });
  } catch (error) {
    next(error);
  }
};

/** Load a notification the viewer is allowed to see (or null). */
const findVisible = (id, viewer) => Notification.findOne(andOf([{ _id: new mongoose.Types.ObjectId(id) }, visibilityFilter(viewer)])).lean();

const setReadState = (isRead) => async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return sendError(res, 'Invalid notification id', null, HTTP_STATUS.BAD_REQUEST);
    const viewer = viewerOf(req);
    const doc = await findVisible(id, viewer);
    if (!doc) return sendError(res, 'Notification not found', null, HTTP_STATUS.NOT_FOUND);

    let update;
    if (doc.createdFor) update = { $set: { isRead } };
    else update = isRead ? { $addToSet: { readBy: viewer.uid } } : { $pull: { readBy: viewer.uid } };

    const updated = await Notification.findOneAndUpdate({ _id: doc._id }, update, { new: true }).lean();
    if (!updated) return sendError(res, 'Notification not found', null, HTTP_STATUS.NOT_FOUND);
    return sendSuccess(res, isRead ? 'Notification marked as read' : 'Notification marked as unread', shape(updated, viewer.uid));
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/notifications/read-all (accepts the same filters as GET /, from query or body)
const markAllRead = async (req, res, next) => {
  try {
    const viewer = viewerOf(req);
    const source = { ...(req.body && typeof req.body === 'object' ? req.body : {}), ...req.query };
    const f = parseFilters({ ...source, status: 'all' }, viewer);
    if (f.error) return sendError(res, f.error, null, HTTP_STATUS.BAD_REQUEST);

    const scope = [visibilityFilter(viewer), ...f.base, f.parts.type, f.parts.severity];
    const [personal, broadcast] = await Promise.all([
      Notification.updateMany(andOf([...scope, { createdFor: viewer.uid, isRead: { $ne: true } }]), { $set: { isRead: true } }),
      Notification.updateMany(andOf([...scope, { createdFor: null, readBy: { $ne: viewer.uid } }]), {
        $addToSet: { readBy: viewer.uid },
      }),
    ]);
    const modified = (personal.modifiedCount || 0) + (broadcast.modifiedCount || 0);
    return sendSuccess(res, modified ? `${modified} notification(s) marked as read` : 'Nothing to mark as read', { modified });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/notifications/:id  (personal => deleted; broadcast => dismissed for me only)
const dismissNotification = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return sendError(res, 'Invalid notification id', null, HTTP_STATUS.BAD_REQUEST);
    const viewer = viewerOf(req);
    const doc = await findVisible(id, viewer);
    if (!doc) return sendError(res, 'Notification not found', null, HTTP_STATUS.NOT_FOUND);

    if (doc.createdFor) {
      await Notification.deleteOne({ _id: doc._id, createdFor: viewer.uid });
    } else {
      await Notification.updateOne({ _id: doc._id }, { $addToSet: { dismissedBy: viewer.uid } });
    }
    return sendSuccess(res, 'Notification dismissed', { _id: doc._id, deleted: Boolean(doc.createdFor) });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/notifications  (notifications.manage) — admin announcement broadcast
const createAnnouncement = async (req, res, next) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const errors = {};

    const title = str(body.title);
    if (!title) errors.title = 'Title is required';
    else if (title.length > 150) errors.title = 'Title must be at most 150 characters';

    const message = str(body.message);
    if (!message) errors.message = 'Message is required';
    else if (message.length > 1000) errors.message = 'Message must be at most 1000 characters';

    const severity = str(body.severity).toLowerCase() || 'info';
    if (!Notification.SEVERITIES.includes(severity)) errors.severity = `Severity must be one of: ${Notification.SEVERITIES.join(', ')}`;

    const link = str(body.link);
    if (link && (!/^\/[A-Za-z0-9\-._~/?=&%#]*$/.test(link) || link.startsWith('//') || link.length > 200)) {
      errors.link = "Link must be an in-app path starting with '/' (e.g. /inventory)";
    }

    let audienceRoles = [];
    if (body.audienceRoles !== undefined && body.audienceRoles !== null) {
      if (!Array.isArray(body.audienceRoles) || body.audienceRoles.some((r) => typeof r !== 'string')) {
        errors.audienceRoles = 'audienceRoles must be an array of role names';
      } else {
        audienceRoles = [...new Set(body.audienceRoles.map((r) => r.trim()).filter(Boolean))];
        if (audienceRoles.length) {
          const known = await Role.find({ roleName: { $in: audienceRoles } }).distinct('roleName');
          const unknown = audienceRoles.filter((r) => !known.includes(r));
          if (unknown.length) errors.audienceRoles = `Unknown role(s): ${unknown.join(', ')}`;
        }
      }
    }

    let expiresAt;
    if (body.expiresInDays !== undefined && body.expiresInDays !== null && body.expiresInDays !== '') {
      const days = Number(body.expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 90) errors.expiresInDays = 'expiresInDays must be a whole number between 1 and 90';
      else expiresAt = new Date(Date.now() + days * DAY_MS);
    }

    if (Object.keys(errors).length) return sendError(res, 'Validation failed', errors, HTTP_STATUS.BAD_REQUEST);

    const doc = await notify({
      type: 'General',
      title,
      message,
      severity,
      link,
      audienceRoles,
      expiresAt: expiresAt || new Date(Date.now() + 14 * DAY_MS),
      meta: { announcement: true, createdBy: String(req.user._id), createdByName: req.user.name || '' },
    });
    if (!doc) return sendError(res, 'Could not create the announcement', null, HTTP_STATUS.INTERNAL_SERVER_ERROR);
    return sendSuccess(res, 'Announcement published', shape(doc, viewerOf(req).uid), HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getNotifications,
  getUnreadCount,
  markNotificationRead: setReadState(true),
  markNotificationUnread: setReadState(false),
  markAllRead,
  dismissNotification,
  createAnnouncement,
};
