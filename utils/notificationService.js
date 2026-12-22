const mongoose = require('mongoose');
const Notification = require('../models/Notification');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 7 * DAY_MS;

const isDuplicateKeyError = (err) => err && (err.code === 11000 || err.code === 11001);

const toObjectIdOrNull = (value) => {
  if (!value) return null;
  const s = String(value);
  return mongoose.Types.ObjectId.isValid(s) && /^[a-f0-9]{24}$/i.test(s) ? new mongoose.Types.ObjectId(s) : null;
};

/**
 * Normalise a notify() payload into { set, setOnInsert, dedupeKey } update parts.
 * Content fields (title/message/severity/link/meta) are refreshed on every upsert so a
 * recurring alert shows the latest numbers; read/dismiss state is never touched.
 */
const buildUpdate = (payload = {}) => {
  const {
    type = 'General',
    title,
    message = '',
    severity = 'info',
    link = '',
    createdFor = null,
    audienceRoles = [],
    audiencePermissions = [],
    dedupeKey,
    expiresAt,
    meta,
  } = payload;

  const content = {
    title: String(title || '').trim().slice(0, 200),
    message: String(message || '').slice(0, 2000),
    severity: Notification.SEVERITIES.includes(severity) ? severity : 'info',
    link: typeof link === 'string' ? link.trim().slice(0, 300) : '',
  };
  if (meta !== undefined) content.meta = meta;

  const base = {
    type: Notification.TYPES.includes(type) ? type : 'General',
    createdFor: toObjectIdOrNull(createdFor),
    audienceRoles: Array.isArray(audienceRoles) ? [...new Set(audienceRoles.map(String).filter(Boolean))] : [],
    audiencePermissions: Array.isArray(audiencePermissions)
      ? [...new Set(audiencePermissions.map((p) => String(p).trim().toLowerCase()).filter(Boolean))]
      : [],
    expiresAt: expiresAt === null ? null : expiresAt ? new Date(expiresAt) : new Date(Date.now() + DEFAULT_TTL_MS),
  };

  return { content, base, dedupeKey: dedupeKey ? String(dedupeKey) : null };
};

/**
 * Create a notification. With a dedupeKey it is an idempotent upsert (no duplicates
 * across job re-runs or restarts). Never throws: failures are logged and swallowed,
 * resolving to the notification document (lean) or null.
 */
const notify = async (payload) => {
  try {
    const { content, base, dedupeKey } = buildUpdate(payload);
    if (!content.title) throw new Error('notification title is required');
    if (mongoose.connection.readyState !== 1) return null;

    if (!dedupeKey) {
      const doc = await Notification.create({ ...base, ...content });
      return doc.toObject();
    }

    const run = () =>
      Notification.findOneAndUpdate(
        { dedupeKey },
        { $set: content, $setOnInsert: { ...base, dedupeKey } },
        { upsert: true, new: true, lean: true }
      );
    try {
      return await run();
    } catch (err) {
      if (isDuplicateKeyError(err)) return await run(); // concurrent upsert race: retry once as update
      throw err;
    }
  } catch (err) {
    console.error(`[Notifications] notify failed: ${err && err.message ? err.message : err}`);
    return null;
  }
};

/**
 * Bulk idempotent upsert for jobs. Every payload must carry a dedupeKey.
 * Never throws; resolves to { upserted, matched }.
 */
const notifyMany = async (payloads = []) => {
  try {
    if (!payloads.length || mongoose.connection.readyState !== 1) return { upserted: 0, matched: 0 };
    const ops = [];
    for (const p of payloads) {
      const { content, base, dedupeKey } = buildUpdate(p);
      if (!content.title || !dedupeKey) continue;
      ops.push({
        updateOne: {
          filter: { dedupeKey },
          update: { $set: content, $setOnInsert: { ...base, dedupeKey } },
          upsert: true,
        },
      });
    }
    if (!ops.length) return { upserted: 0, matched: 0 };
    const res = await Notification.bulkWrite(ops, { ordered: false });
    return { upserted: res.upsertedCount || 0, matched: res.matchedCount || 0 };
  } catch (err) {
    // Unordered bulk: a duplicate-key race only fails that op; the rest still applied.
    console.error(`[Notifications] notifyMany failed: ${err && err.message ? err.message : err}`);
    return { upserted: 0, matched: 0 };
  }
};

module.exports = { notify, notifyMany, DAY_MS };
