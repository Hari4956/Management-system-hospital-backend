const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const Permission = require('../models/Permission');
const HTTP_STATUS = require('../constants/httpStatus');
const { generateToken, generateRefreshToken, verifyRefreshToken } = require('../utils/jwtHelper');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const pickFields = require('../utils/pickFields');
const { isActiveStatus, buildRequestUser } = require('../middlewares/authMiddleware');

const buildUserResponse = (user) => {
  const u = buildRequestUser(user);
  return {
    id: u.id,
    employeeId: u.employeeId,
    name: u.name,
    email: u.email,
    phone: u.phone,
    department: u.department,
    profileImage: u.profilePhoto,
    profilePhoto: u.profilePhoto,
    role: u.role || 'User',
    roleId: u.roleId,
    permissions: u.permissions,
    lastLogin: u.lastLogin,
  };
};

/** Client metadata stored with self-service audit entries (never credentials). */
const clientMeta = (req) => ({
  ip: req.ip || '',
  userAgent: String(req.get('user-agent') || '').slice(0, 300),
});

/** Audit writes must never break the request they describe. */
const safeAudit = async (req, entry) => {
  try {
    await AuditLog.create({ ...entry, details: { ...(entry.details || {}), ...clientMeta(req) } });
  } catch (e) {
    console.error('[Auth] Audit log write failed:', e.message);
  }
};

// Hash of a random value with the same cost as real passwords (used for unknown emails).
const DUMMY_HASH = bcrypt.hashSync(require('crypto').randomBytes(16).toString('hex'), 10);

// POST /api/v1/auth/login
const login = async (req, res, next) => {
  try {
    const email = String(req.body.email == null ? '' : req.body.email).trim().toLowerCase();
    const password = String(req.body.password == null ? '' : req.body.password);

    if (!email || !password) {
      return sendError(res, 'Invalid credentials', null, HTTP_STATUS.UNAUTHORIZED);
    }

    const user = await User.findOne({ email }).select('+password').populate('roleId');

    // Same response AND the same work for unknown user and wrong password, so neither the
    // message nor the response time reveals whether an account exists.
    const isMatch = user ? await user.comparePassword(password) : (await bcrypt.compare(password, DUMMY_HASH), false);
    if (!user || !isMatch) {
      return sendError(res, 'Invalid credentials', null, HTTP_STATUS.UNAUTHORIZED);
    }

    if (!isActiveStatus(user.status)) {
      return sendError(res, 'Your account is deactivated. Contact hospital administrator.', null, HTTP_STATUS.FORBIDDEN);
    }

    user.lastLogin = new Date();
    await User.updateOne({ _id: user._id }, { $set: { lastLogin: user.lastLogin } });

    const token = generateToken(user);
    const refreshToken = generateRefreshToken(user);

    await safeAudit(req, { action: 'Login', performedBy: user._id, details: { message: 'Signed in' } });

    return sendSuccess(res, 'Login successful', {
      user: buildUserResponse(user),
      token,
      refreshToken,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/auth/logout  (authenticated) — revokes all issued tokens for this user
const logout = async (req, res, next) => {
  try {
    await User.updateOne({ _id: req.user._id }, { $inc: { tokenVersion: 1 } });
    return sendSuccess(res, 'Logout successful');
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/auth/refresh-token
const refreshToken = async (req, res, next) => {
  try {
    const token = req.body && typeof req.body.refreshToken === 'string' ? req.body.refreshToken : '';
    if (!token) {
      return sendError(res, 'Refresh token required', null, HTTP_STATUS.BAD_REQUEST);
    }

    let decoded;
    try {
      decoded = verifyRefreshToken(token);
    } catch (err) {
      return sendError(res, 'Invalid or expired refresh token', null, HTTP_STATUS.UNAUTHORIZED);
    }

    if (!decoded.id || !mongoose.Types.ObjectId.isValid(decoded.id)) {
      return sendError(res, 'Invalid or expired refresh token', null, HTTP_STATUS.UNAUTHORIZED);
    }

    const user = await User.findById(decoded.id).populate('roleId');
    if (
      !user ||
      !isActiveStatus(user.status) ||
      (Number(user.tokenVersion) || 0) !== (Number(decoded.tv) || 0)
    ) {
      return sendError(res, 'Invalid refresh token session', null, HTTP_STATUS.UNAUTHORIZED);
    }

    return sendSuccess(res, 'Token refreshed', { token: generateToken(user) });
  } catch (error) {
    next(error);
  }
};

// ─── SELF-SERVICE PROFILE ───────────────────────────────────

const OPTIONAL_PROFILE_STRINGS = [
  'designation',
  'gender',
  'address',
  'qualification',
  'registrationNumber',
  'emergencyContactName',
  'emergencyContactPhone',
  'bio',
  'specialization',
];

/** Fields any user may edit on their own profile. */
const SELF_EDITABLE = [
  'name',
  'phone',
  'gender',
  'dateOfBirth',
  'address',
  'qualification',
  'bio',
  'emergencyContactName',
  'emergencyContactPhone',
  'profilePhoto',
];
/** Extra fields only users with the Doctor role may edit. */
const DOCTOR_EDITABLE = ['specialization', 'registrationNumber'];
/** Fields that exist on the profile but are managed by an administrator. */
const ADMIN_MANAGED = ['email', 'role', 'roleId', 'department', 'employeeId', 'status', 'designation', 'password', 'tokenVersion', 'lastLogin'];

const FIELD_LABELS = {
  name: 'name',
  phone: 'phone',
  gender: 'gender',
  dateOfBirth: 'date of birth',
  address: 'address',
  qualification: 'qualification',
  bio: 'bio',
  emergencyContactName: 'emergency contact name',
  emergencyContactPhone: 'emergency contact phone',
  profilePhoto: 'photo',
  specialization: 'specialization',
  registrationNumber: 'registration number',
};

const isDoctor = (roleName) => String(roleName || '').toLowerCase() === 'doctor';

/** Full own-profile shape (never includes password or tokenVersion). */
const buildFullProfile = async (user) => {
  const role = user.roleId && typeof user.roleId === 'object' && user.roleId.roleName ? user.roleId : null;
  const { permissions } = buildRequestUser(user);

  let permissionDetails = [];
  if (permissions.length && !permissions.includes('*')) {
    const docs = await Permission.find({ permissionKey: { $in: permissions } })
      .select('permissionKey module description')
      .lean();
    const byKey = new Map(docs.map((d) => [d.permissionKey, d]));
    permissionDetails = permissions.map((key) => {
      const d = byKey.get(key);
      return { key, module: d ? d.module : null, description: d ? d.description : '' };
    });
  }

  const out = {
    _id: user._id,
    id: String(user._id),
    employeeId: user.employeeId || '',
    name: user.name,
    email: user.email,
    phone: user.phone,
    department: user.department || '',
    dateOfBirth: user.dateOfBirth || null,
    profilePhoto: user.profilePhoto || '',
    status: user.status,
    lastLogin: user.lastLogin || null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    role: role ? { _id: role._id, roleName: role.roleName, description: role.description || '' } : null,
    permissions,
    permissionDetails,
  };
  for (const f of OPTIONAL_PROFILE_STRINGS) out[f] = user[f] || '';
  return out;
};

const loadProfileUser = (id) => User.findById(id).populate('roleId');

// GET /api/v1/auth/profile
const getProfile = async (req, res, next) => {
  try {
    const user = await loadProfileUser(req.user._id);
    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }
    return sendSuccess(res, 'User profile fetched', { user: await buildFullProfile(user) });
  } catch (error) {
    next(error);
  }
};

const sameValue = (a, b) => {
  if (a instanceof Date || b instanceof Date) {
    const ta = a ? new Date(a).getTime() : null;
    const tb = b ? new Date(b).getTime() : null;
    return ta === tb;
  }
  return (a == null ? '' : String(a)) === (b == null ? '' : String(b));
};

// PUT /api/v1/auth/profile  (validated by updateProfileRules)
const updateProfile = async (req, res, next) => {
  try {
    const user = await loadProfileUser(req.user._id);
    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const doctor = isDoctor(req.user.role);
    const allowed = doctor ? [...SELF_EDITABLE, ...DOCTOR_EDITABLE] : SELF_EDITABLE;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updates = pickFields(body, allowed);

    // Report (but never apply) anything the caller may not change themselves.
    const ignoredFields = Object.keys(body).filter(
      (k) => !allowed.includes(k) && (ADMIN_MANAGED.includes(k) || DOCTOR_EDITABLE.includes(k))
    );

    if (!Object.keys(updates).length) {
      return sendError(
        res,
        ignoredFields.length ? 'These fields are managed by your administrator' : 'No profile changes provided',
        ignoredFields.length ? ignoredFields.map((field) => ({ field, message: 'Managed by your administrator' })) : null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'dateOfBirth')) {
      updates.dateOfBirth = updates.dateOfBirth ? new Date(updates.dateOfBirth) : null;
    }

    const changed = [];
    for (const [key, value] of Object.entries(updates)) {
      if (!sameValue(user[key], value)) {
        user[key] = value;
        changed.push(key);
      }
    }

    if (changed.length) {
      await user.save();
      await safeAudit(req, {
        action: 'Profile Updated',
        performedBy: user._id,
        targetUser: user._id,
        // Field names only: values (e.g. photos, phone numbers) are not copied into the log.
        details: { message: `Updated own profile (${changed.map((f) => FIELD_LABELS[f] || f).join(', ')})`, fields: changed },
      });
    }

    return sendSuccess(res, changed.length ? 'Profile updated successfully' : 'No changes to save', {
      user: await buildFullProfile(user),
      changedFields: changed,
      ignoredFields,
    });
  } catch (error) {
    next(error);
  }
};

/** Returns a list of unmet policy rules for `password` (empty = OK). */
const passwordPolicyErrors = (password, { email, currentPassword }) => {
  const errs = [];
  if (password.length < 8) errs.push('at least 8 characters');
  if (!/[A-Z]/.test(password)) errs.push('an uppercase letter');
  if (!/[a-z]/.test(password)) errs.push('a lowercase letter');
  if (!/\d/.test(password)) errs.push('a number');
  const local = String(email || '').split('@')[0].toLowerCase();
  if (local.length >= 3 && password.toLowerCase().includes(local)) errs.push('not contain your email name');
  if (currentPassword && password === currentPassword) errs.push('be different from your current password');
  return errs;
};

// POST /api/v1/auth/change-password  (validated by changePasswordRules, rate limited)
const changePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const user = await User.findById(req.user._id).select('+password');
    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // 400 (not 401): the session is valid, only the supplied credential is wrong.
    if (!(await user.comparePassword(currentPassword))) {
      await safeAudit(req, {
        action: 'Password Change Failed',
        performedBy: user._id,
        targetUser: user._id,
        details: { message: 'Incorrect current password' },
      });
      return sendError(
        res,
        'Current password is incorrect',
        [{ field: 'currentPassword', message: 'Current password is incorrect' }],
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const policy = passwordPolicyErrors(newPassword, { email: user.email, currentPassword });
    if (policy.length) {
      return sendError(
        res,
        `New password must ${policy.map((p) => (p.startsWith('be ') || p.startsWith('not ') ? p : `contain ${p}`)).join(', ')}`,
        [{ field: 'newPassword', message: 'Password does not meet the policy', rules: policy }],
        HTTP_STATUS.BAD_REQUEST
      );
    }

    user.password = newPassword; // hashed by the pre-save hook
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1; // revokes every other session
    await user.save();

    await safeAudit(req, {
      action: 'Password Changed',
      performedBy: user._id,
      targetUser: user._id,
      details: { message: 'Changed own password; other sessions signed out' },
    });

    // Fresh tokens carry the new tokenVersion so this session continues.
    return sendSuccess(res, 'Password changed. Other devices have been signed out.', {
      token: generateToken(user),
      refreshToken: generateRefreshToken(user),
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/auth/logout-all — same revocation as /logout, recorded explicitly.
const logoutAll = async (req, res, next) => {
  try {
    await User.updateOne({ _id: req.user._id }, { $inc: { tokenVersion: 1 } });
    await safeAudit(req, {
      action: 'Signed Out All Devices',
      performedBy: req.user._id,
      targetUser: req.user._id,
      details: { message: 'Signed out of all devices' },
    });
    return sendSuccess(res, 'Signed out of all devices');
  } catch (error) {
    next(error);
  }
};

// ─── OWN ACTIVITY ───────────────────────────────────────────

const MODULE_BY_PREFIX = [
  [/^(login|logout|signed out|password|profile)/i, 'Account'],
  [/^dashboard/i, 'Dashboard'],
  [/^report/i, 'Reports'],
  [/^patient/i, 'Patients'],
  [/^appointment/i, 'Appointments'],
  [/^(consultation|prescription|follow-up)/i, 'Consultations'],
  [/^(bill|medicine returned)/i, 'Billing'],
  [/^payment/i, 'Payments'],
  [/^(medicine|category)/i, 'Medicines'],
  [/^stock/i, 'Inventory'],
  [/^purchase/i, 'Purchases'],
  [/^supplier/i, 'Suppliers'],
  [/^(role|user)/i, 'Users & Roles'],
  [/^(settings|backup)/i, 'Settings'],
  [/^status/i, 'Status'],
];

const moduleForAction = (action) => {
  const hit = MODULE_BY_PREFIX.find(([rx]) => rx.test(action || ''));
  return hit ? hit[1] : 'General';
};

const humanizeKey = (k) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

const SKIP_DETAIL_KEYS = new Set(['ip', 'userAgent', 'message', 'description', 'fields']);

const describeDetails = (details) => {
  if (!details || typeof details !== 'object') return '';
  if (typeof details.message === 'string' && details.message) return details.message;
  if (typeof details.description === 'string' && details.description) return details.description;
  return Object.entries(details)
    .filter(([k, v]) => !SKIP_DETAIL_KEYS.has(k) && v != null && ['string', 'number', 'boolean'].includes(typeof v))
    .slice(0, 3)
    .map(([k, v]) => `${humanizeKey(k)}: ${String(v).slice(0, 60)}`)
    .join(' · ');
};

// GET /api/v1/auth/profile/activity?limit=20
const getMyActivity = async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const me = req.user._id;

    const [logs, logins, user] = await Promise.all([
      AuditLog.find({ $or: [{ performedBy: me }, { targetUser: me }] })
        .populate('performedBy', 'name')
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean(),
      AuditLog.find({ performedBy: me, action: 'Login' }).sort({ createdAt: -1 }).limit(2).lean(),
      User.findById(me).select('lastLogin').lean(),
    ]);

    const items = logs.map((log) => {
      const details = log.details && typeof log.details === 'object' ? log.details : {};
      const actorId = log.performedBy && log.performedBy._id ? String(log.performedBy._id) : log.performedBy ? String(log.performedBy) : '';
      const byMe = actorId === String(me);
      return {
        _id: log._id,
        action: log.action,
        module: moduleForAction(log.action),
        description: describeDetails(details),
        ip: typeof details.ip === 'string' ? details.ip : '',
        userAgent: typeof details.userAgent === 'string' ? details.userAgent : '',
        byMe,
        actorName: byMe ? 'You' : (log.performedBy && log.performedBy.name) || 'System',
        createdAt: log.createdAt,
      };
    });

    const toLoginInfo = (l) =>
      l ? { at: l.createdAt, ip: (l.details && l.details.ip) || '', userAgent: (l.details && l.details.userAgent) || '' } : null;

    return sendSuccess(res, 'Recent activity fetched', {
      items,
      lastLogin: (user && user.lastLogin) || null,
      currentLogin: toLoginInfo(logins[0]),
      previousLogin: toLoginInfo(logins[1]),
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  login,
  logout,
  refreshToken,
  getProfile,
  updateProfile,
  changePassword,
  logoutAll,
  getMyActivity,
  // exported for tests / reuse
  passwordPolicyErrors,
};
