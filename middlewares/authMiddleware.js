const mongoose = require('mongoose');
const HTTP_STATUS = require('../constants/httpStatus');
const { verifyToken } = require('../utils/jwtHelper');
const User = require('../models/User');

const isActiveStatus = (status) => String(status || '').toLowerCase() === 'active';

const deny = (res, status, message) => res.status(status).json({ success: false, message });

/** Permissions come only from the user's role. Admin role => ['*']. */
const resolvePermissions = (role) => {
  if (!role) return [];
  if (role.roleName === 'Admin') return ['*'];
  return Array.isArray(role.permissions) ? role.permissions : [];
};

/** Build the req.user shape used across controllers. */
const buildRequestUser = (user) => {
  const role = user.roleId && typeof user.roleId === 'object' && user.roleId.roleName ? user.roleId : null;
  return {
    _id: user._id,
    id: String(user._id),
    employeeId: user.employeeId,
    name: user.name,
    email: user.email,
    phone: user.phone,
    department: user.department,
    profilePhoto: user.profilePhoto,
    status: user.status,
    role: role ? role.roleName : null,
    roleId: role ? role._id : null,
    permissions: resolvePermissions(role),
    lastLogin: user.lastLogin,
  };
};

const authenticateJWT = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Authentication token missing or invalid');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Authentication token missing or invalid');
    }

    let decoded;
    try {
      decoded = verifyToken(token); // rejects refresh tokens and bad signatures
    } catch (err) {
      return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Invalid or expired session token');
    }

    if (!decoded.id || !mongoose.Types.ObjectId.isValid(decoded.id)) {
      return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Invalid or expired session token');
    }

    const user = await User.findById(decoded.id).populate('roleId');
    if (!user) {
      return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Invalid or expired session token');
    }

    if ((Number(user.tokenVersion) || 0) !== (Number(decoded.tv) || 0)) {
      return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Session has been revoked. Please log in again.');
    }

    if (!isActiveStatus(user.status)) {
      return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Your account is deactivated. Contact hospital administrator.');
    }

    req.user = buildRequestUser(user);
    return next();
  } catch (error) {
    console.error('[Auth Error]', error.message);
    return deny(res, HTTP_STATUS.UNAUTHORIZED, 'Invalid or expired session token');
  }
};

const hasAnyPermission = (user, keys) => {
  const perms = (user && Array.isArray(user.permissions)) ? user.permissions : [];
  if (perms.includes('*')) return true;
  return keys.some((k) => perms.includes(k));
};

/**
 * Passes if the user has '*' or ANY of the given permission keys.
 * Usage: authorizePermission('a.view') or authorizePermission('a.view', 'b.view')
 */
const authorizePermission = (...requiredPermissions) => {
  const keys = requiredPermissions.flat().filter(Boolean);
  return (req, res, next) => {
    if (!req.user || !Array.isArray(req.user.permissions)) {
      return deny(res, HTTP_STATUS.FORBIDDEN, 'Access denied: User permissions unavailable');
    }
    if (!hasAnyPermission(req.user, keys)) {
      return deny(res, HTTP_STATUS.FORBIDDEN, `Forbidden: Missing required permission [${keys.join(' | ')}]`);
    }
    return next();
  };
};

const authorizeAnyPermission = authorizePermission;

module.exports = {
  authenticateJWT,
  authorizePermission,
  authorizeAnyPermission,
  hasAnyPermission,
  isActiveStatus,
  buildRequestUser,
};
