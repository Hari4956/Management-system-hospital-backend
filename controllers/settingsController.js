const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const mongoose = require('mongoose');
const Setting = require('../models/Setting');
const AuditLog = require('../models/AuditLog');
const { notify } = require('../utils/notificationService');
const Backup = require('../models/Backup');
const User = require('../models/User');
const { resetSequenceCache } = require('../utils/sequence');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { safeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');

const BACKUP_DIR = path.join(__dirname, '..', 'backups');
const EJSON = mongoose.mongo && mongoose.mongo.BSON && mongoose.mongo.BSON.EJSON ? mongoose.mongo.BSON.EJSON : null;
const serialize = (value) => (EJSON ? EJSON.stringify(value, { relaxed: false }) : JSON.stringify(value));
const deserialize = (text) => (EJSON ? EJSON.parse(text, { relaxed: false }) : JSON.parse(text));

const isObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id || '')) && /^[a-f0-9]{24}$/i.test(String(id));
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ─── SETTINGS ───────────────────────────────────────────────

// Each section is stored as one Setting row: key `section.<name>`, value = object (Mixed).
const SECTIONS = {
  hospital: 'hospital',
  tax: 'tax',
  printer: 'printer',
  numberSeries: 'numberSeries',
  preferences: 'preferences',
};
const HOSPITAL_FIELDS = [
  'hospitalName',
  'address',
  'phone',
  'email',
  'website',
  'gstNumber',
  'drugLicenseNumber',
  'registrationNumber',
  'logo',
];
const SETTING_CATEGORIES = ['hospital', 'general', 'numberSeries', 'printer', 'tax', 'application', 'preferences'];
const sectionKey = (name) => `section.${name}`;

/**
 * Sanitise an untrusted settings value: plain data only, no Mongo operator / dotted keys,
 * bounded size and depth.
 */
const sanitizeValue = (value, depth = 0) => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.slice(0, 2000);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (depth >= 3) return null;
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => sanitizeValue(v, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).slice(0, 100)) {
      if (!key || key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor') continue;
      out[key] = sanitizeValue(value[key], depth + 1);
    }
    return out;
  }
  return null;
};

const loadSections = async () => {
  const [sectionDocs, legacyHospital] = await Promise.all([
    Setting.find({ key: { $in: Object.keys(SECTIONS).map(sectionKey) } }).lean(),
    Setting.find({ key: { $regex: /^hospital\./ } }).lean(),
  ]);

  const sections = {};
  for (const name of Object.keys(SECTIONS)) sections[name] = {};

  // Legacy per-field rows (`hospital.<field>`) written by older clients.
  for (const row of legacyHospital) {
    const field = row.key.slice('hospital.'.length);
    if (HOSPITAL_FIELDS.includes(field)) sections.hospital[field] = row.value;
  }
  for (const doc of sectionDocs) {
    const name = doc.key.slice('section.'.length);
    if (sections[name] && isPlainObject(doc.value)) {
      sections[name] = { ...sections[name], ...doc.value };
    }
  }
  return sections;
};

/** Shallow-merge `patch` into a section and persist it. */
const mergeSection = async (name, patch, userId) => {
  const existing = await Setting.findOne({ key: sectionKey(name) }).lean();
  const current = existing && isPlainObject(existing.value) ? existing.value : {};
  const merged = { ...current, ...patch };
  await Setting.findOneAndUpdate(
    { key: sectionKey(name) },
    { $set: { value: merged, category: SECTIONS[name], updatedBy: userId } },
    { upsert: true, new: true, runValidators: true }
  );
  return merged;
};

// GET /api/v1/settings
const getSettings = async (req, res, next) => {
  try {
    const category = req.query.category ? String(req.query.category) : '';
    const query = category && SETTING_CATEGORIES.includes(category) ? { category } : {};
    const settings = await Setting.find(query).populate('updatedBy', 'name email').sort({ category: 1, key: 1 });

    // Group by category
    const grouped = {};
    settings.forEach((s) => {
      if (!grouped[s.category]) grouped[s.category] = [];
      grouped[s.category].push(s);
    });

    const sections = await loadSections();

    return sendSuccess(res, 'Settings fetched', { settings, grouped, sections });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/v1/settings
 * Accepts either (or both):
 *  - section objects: { hospital: {...}, tax: {...}, printer: {...}, numberSeries: {...}, preferences: {...} }
 *    (also accepted wrapped as { sections: {...} }) — each is shallow-merged into the stored section.
 *  - legacy array:   { settings: [{ key, value, category }] }
 */
const updateSettings = async (req, res, next) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {};
    const sectionInput = isPlainObject(body.sections) ? body.sections : body;
    const legacy = Array.isArray(body.settings) ? body.settings : null;

    const sectionPatches = {};
    for (const name of Object.keys(SECTIONS)) {
      if (sectionInput[name] === undefined) continue;
      if (!isPlainObject(sectionInput[name])) {
        return sendError(res, `Section "${name}" must be an object`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const raw = name === 'hospital' ? pickFields(sectionInput[name], HOSPITAL_FIELDS) : sectionInput[name];
      sectionPatches[name] = sanitizeValue(raw);
    }

    const legacyRows = [];
    if (legacy) {
      for (const item of legacy) {
        if (!isPlainObject(item) || typeof item.key !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(item.key)) {
          return sendError(res, 'Each setting must have a valid string key', null, HTTP_STATUS.BAD_REQUEST);
        }
        const hospitalMatch = item.key.match(/^hospital\.(\w+)$/);
        if (hospitalMatch) {
          // Route legacy hospital.<field> rows into the hospital section.
          if (HOSPITAL_FIELDS.includes(hospitalMatch[1])) {
            sectionPatches.hospital = sectionPatches.hospital || {};
            sectionPatches.hospital[hospitalMatch[1]] = sanitizeValue(item.value);
          }
          continue;
        }
        if (item.key.startsWith('section.')) continue; // reserved
        legacyRows.push({
          key: item.key,
          value: sanitizeValue(item.value),
          category: SETTING_CATEGORIES.includes(item.category) ? item.category : 'general',
        });
      }
    }

    if (Object.keys(sectionPatches).length === 0 && legacyRows.length === 0) {
      return sendError(
        res,
        'Nothing to update. Send section objects (hospital, tax, printer, numberSeries, preferences) or settings: [{ key, value, category }]',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const updated = [];
    for (const [name, patch] of Object.entries(sectionPatches)) {
      await mergeSection(name, patch, req.user._id);
      updated.push(...Object.keys(patch).map((k) => `${name}.${k}`));
    }
    for (const row of legacyRows) {
      await Setting.findOneAndUpdate(
        { key: row.key },
        { $set: { value: row.value, category: row.category, updatedBy: req.user._id } },
        { upsert: true, new: true, runValidators: true }
      );
      updated.push(row.key);
    }

    await AuditLog.create({
      action: 'Settings Changed',
      performedBy: req.user._id,
      details: { keysUpdated: updated },
    });

    const sections = await loadSections();
    return sendSuccess(res, 'Settings updated and audit log recorded', { sections, updated });
  } catch (error) {
    next(error);
  }
};

// ─── AUDIT LOGS ─────────────────────────────────────────────

// GET /api/v1/audit-logs
const getAuditLogs = async (req, res, next) => {
  try {
    const search = req.query.search ? String(req.query.search).trim() : '';
    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const sortField = ['createdAt', 'action'].includes(String(req.query.sortBy)) ? String(req.query.sortBy) : 'createdAt';
    const sortOption = { [sortField]: String(req.query.sortOrder) === 'asc' ? 1 : -1 };

    const query = {};
    if (search) {
      const rx = safeRegex(search.slice(0, 100));
      const matchingUsers = await User.find({ $or: [{ name: rx }, { email: rx }] }).select('_id').limit(200).lean();
      query.$or = [{ action: rx }];
      if (matchingUsers.length) {
        query.$or.push({ performedBy: { $in: matchingUsers.map((u) => u._id) } });
      }
    }

    const [logs, total] = await Promise.all([
      AuditLog.find(query)
        .populate('performedBy', 'name email')
        .populate('targetUser', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      AuditLog.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Audit logs retrieved', logs, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// ─── BACKUPS ────────────────────────────────────────────────

const BACKUP_META_COLLECTION = Backup.collection.collectionName; // 'backups'
const USERS_COLLECTION = User.collection.collectionName; // 'users'
const isRestorableName = (name) => typeof name === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(name);
// Never overwritten by a restore: the audit trail must survive, and counters re-sync from data.
const NEVER_RESTORE = new Set(['auditlogs', 'counters']);
const ROLES_COLLECTION = 'roles';
const STAGING_SUFFIX = '__restore_staging';

const formatSize = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
};

const backupFileFor = (backupId) => path.join(BACKUP_DIR, `${String(backupId)}.json`);

/** Stream every app collection (except backup metadata) into a single EJSON file. */
const writeBackupFile = async (filePath) => {
  const db = mongoose.connection.db;
  const collectionInfos = await db.listCollections({}, { nameOnly: true }).toArray();
  const names = collectionInfos
    .map((c) => c.name)
    .filter((n) => !n.startsWith('system.') && n !== BACKUP_META_COLLECTION)
    .sort();

  const counts = {};
  const stream = fs.createWriteStream(filePath, { encoding: 'utf8' });
  const write = (chunk) =>
    new Promise((resolve, reject) => {
      if (!stream.write(chunk)) {
        stream.once('drain', resolve);
        stream.once('error', reject);
      } else {
        resolve();
      }
    });

  try {
    await write(`{"meta":${JSON.stringify({ createdAt: new Date().toISOString(), format: EJSON ? 'ejson-canonical' : 'json', database: mongoose.connection.name })},"collections":{`);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      await write(`${i ? ',' : ''}${JSON.stringify(name)}:[`);
      let n = 0;
      const cursor = db.collection(name).find({});
      for await (const doc of cursor) {
        await write(`${n ? ',' : ''}${serialize(doc)}`);
        n += 1;
      }
      await write(']');
      counts[name] = n;
    }
    await write('}}');
  } finally {
    await new Promise((resolve, reject) => {
      stream.end((err) => (err ? reject(err) : resolve()));
    });
  }

  return { names, counts };
};

// POST /api/v1/backups
const createBackup = async (req, res, next) => {
  let backup = null;
  try {
    if (mongoose.connection.readyState !== 1) {
      return sendError(res, 'Database not connected', null, 503);
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupName = `Cosmoplanet_Backup_${timestamp}`;

    backup = await Backup.create({
      backupName,
      status: 'In Progress',
      createdBy: req.user._id,
    });

    await fsp.mkdir(BACKUP_DIR, { recursive: true });
    const filePath = backupFileFor(backup._id);
    const { names, counts } = await writeBackupFile(filePath);
    const { size } = await fsp.stat(filePath);

    backup.status = 'Completed';
    backup.collections = names;
    backup.documentCounts = counts;
    backup.sizeBytes = size;
    backup.fileSize = formatSize(size);
    backup.filePath = path.basename(filePath);
    await backup.save();

    notify({ type: 'Backup Completed', title: 'Manual Backup Successful', message: `Backup "${backupName}" completed with ${names.length} collections (${formatSize(size)}).`, severity: 'success', audiencePermissions: ['backup.manage'], link: '/settings' });

    await AuditLog.create({
      action: 'Backup Created',
      performedBy: req.user._id,
      details: { backupId: backup._id, backupName, collections: names.length, sizeBytes: size },
    });

    return sendSuccess(res, 'Manual backup completed successfully', backup, HTTP_STATUS.CREATED);
  } catch (error) {
    if (backup) {
      await Backup.updateOne({ _id: backup._id }, { $set: { status: 'Failed', errorMessage: String(error.message).slice(0, 500) } }).catch(() => {});
      await fsp.unlink(backupFileFor(backup._id)).catch(() => {});
      await AuditLog.create({
        action: 'Backup Failed',
        performedBy: req.user._id,
        details: { backupId: backup._id },
      }).catch(() => {});
    }
    next(error);
  }
};

// GET /api/v1/backups/history
const getBackupHistory = async (req, res, next) => {
  try {
    const backups = await Backup.find()
      .populate('createdBy', 'name email')
      .sort({ createdAt: -1 })
      .limit(20);

    return sendSuccess(res, 'Backup history retrieved', backups);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/backups/restore
 * Body: { backupId, confirm: true, includeUsers?: boolean }
 * Replaces each collection present in the backup file with its snapshot.
 * The backups metadata collection is never touched; users only when includeUsers === true.
 */
const restoreBackup = async (req, res, next) => {
  try {
    const body = isPlainObject(req.body) ? req.body : {};
    const { backupId } = body;

    if (!backupId || !isObjectId(backupId)) {
      return sendError(res, 'A valid backupId is required for restore', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (body.confirm !== true) {
      return sendError(res, 'Restore must be explicitly confirmed with { confirm: true }', null, HTTP_STATUS.BAD_REQUEST);
    }
    const includeUsers = body.includeUsers === true;

    const backup = await Backup.findById(backupId);
    if (!backup) {
      return sendError(res, 'Backup record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    if (backup.status !== 'Completed') {
      return sendError(res, 'Only completed backups can be restored', null, HTTP_STATUS.BAD_REQUEST);
    }

    // Path is derived from the id only (never from stored/user input).
    const filePath = backupFileFor(backup._id);
    let text;
    try {
      text = await fsp.readFile(filePath, 'utf8');
    } catch (e) {
      return sendError(res, 'Backup file not found on server', null, HTTP_STATUS.BAD_REQUEST);
    }

    let parsed;
    try {
      parsed = deserialize(text);
    } catch (e) {
      return sendError(res, 'Backup file is corrupted or unreadable', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!parsed || !isPlainObject(parsed.collections)) {
      return sendError(res, 'Backup file has an invalid format', null, HTTP_STATUS.BAD_REQUEST);
    }

    const db = mongoose.connection.db;
    const restored = {};
    const skipped = [];
    const plan = [];

    for (const [name, docs] of Object.entries(parsed.collections)) {
      const reason =
        !isRestorableName(name) || name.startsWith('system.') || name.endsWith(STAGING_SUFFIX) || name === BACKUP_META_COLLECTION
          ? 'not restorable'
          : NEVER_RESTORE.has(name)
            ? 'kept current'
            : (name === USERS_COLLECTION || name === ROLES_COLLECTION) && !includeUsers
              ? 'restored only together with users'
              : !Array.isArray(docs)
                ? 'invalid data'
                : null;
      if (reason) {
        skipped.push(`${name} (${reason})`);
        continue;
      }
      plan.push({ name, docs, staging: `${name}${STAGING_SUFFIX}` });
    }

    // 1) Stage: load every collection into a temporary copy. Live data is untouched so far.
    const dropStaging = async () => {
      for (const p of plan) {
        await db.collection(p.staging).drop().catch(() => {});
      }
    };
    try {
      for (const p of plan) {
        await db.collection(p.staging).drop().catch(() => {});
        const BATCH = 500;
        for (let i = 0; i < p.docs.length; i += BATCH) {
          const chunk = p.docs.slice(i, i + BATCH);
          if (chunk.length) await db.collection(p.staging).insertMany(chunk, { ordered: true });
        }
      }
    } catch (stageErr) {
      await dropStaging();
      return sendError(
        res,
        `Restore aborted before any data was changed: ${stageErr.message}`,
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // 2) Swap: replace each live collection with its staged copy (rename is atomic per collection).
    for (const p of plan) {
      if (p.docs.length) {
        await db.collection(p.staging).rename(p.name, { dropTarget: true });
      } else {
        await db.collection(p.staging).drop().catch(() => {});
        await db.collection(p.name).deleteMany({});
      }
      restored[p.name] = p.docs.length;
    }

    // 3) Rebuild indexes (renamed collections arrive without them) and re-sync counters.
    const indexWarnings = [];
    for (const modelName of mongoose.modelNames()) {
      const model = mongoose.model(modelName);
      if (!restored[model.collection.collectionName] && restored[model.collection.collectionName] !== 0) continue;
      try {
        await model.createIndexes();
      } catch (e) {
        indexWarnings.push(`${modelName}: ${e.message}`);
      }
    }
    resetSequenceCache();

    // 4) Restored users carry old password hashes and session versions: sign everyone out.
    if (includeUsers) {
      await User.updateMany({}, { $inc: { tokenVersion: 1 } });
    }

    await Backup.updateOne({ _id: backup._id }, { $set: { lastRestoredAt: new Date() } });

    await AuditLog.create({
      action: 'Backup Restored',
      performedBy: req.user._id,
      details: { backupId: backup._id, backupName: backup.backupName, includeUsers, restored, skipped, indexWarnings },
    });

    return sendSuccess(
      res,
      `Backup "${backup.backupName}" restored successfully${includeUsers ? '. All users have been signed out and must log in again.' : ''}`,
      { backup, restored, skipped, indexWarnings, signedOutAllUsers: includeUsers }
    );
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getSettings,
  updateSettings,
  getAuditLogs,
  createBackup,
  getBackupHistory,
  restoreBackup,
  loadSections,
};
