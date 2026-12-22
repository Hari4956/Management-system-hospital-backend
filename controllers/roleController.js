const mongoose = require('mongoose');
const Role = require('../models/Role');
const Permission = require('../models/Permission');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { escapeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');

const isObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id || '')) && /^[a-f0-9]{24}$/i.test(String(id));
const actorIsSuper = (req) => Array.isArray(req.user.permissions) && req.user.permissions.includes('*');
const roleIsSuper = (role) =>
  !!role && (role.roleName === 'Admin' || (Array.isArray(role.permissions) && role.permissions.includes('*')));

/**
 * Validate a permissions array: strings only, known catalog keys (or '*'), de-duplicated.
 * Returns { permissions } or { error }.
 */
const validatePermissions = async (input) => {
  if (!Array.isArray(input)) return { error: 'Permissions must be an array of permission keys' };
  const keys = [...new Set(input.map((p) => (typeof p === 'string' ? p.trim().toLowerCase() : '')))];
  if (keys.some((k) => !k)) return { error: 'Permissions must be non-empty strings' };

  const nonWildcard = keys.filter((k) => k !== '*');
  if (nonWildcard.length) {
    const known = await Permission.find({ permissionKey: { $in: nonWildcard } }).select('permissionKey').lean();
    const knownSet = new Set(known.map((p) => p.permissionKey));
    const unknown = nonWildcard.filter((k) => !knownSet.has(k));
    if (unknown.length) return { error: `Unknown permission keys: ${unknown.join(', ')}` };
  }
  return { permissions: keys };
};

// GET /api/v1/roles  (each role carries userCount: users assigned to it)
const getRoles = async (req, res, next) => {
  try {
    const [roles, counts] = await Promise.all([
      Role.find().sort({ isSystemRole: -1, roleName: 1 }).lean(),
      User.aggregate([{ $group: { _id: '$roleId', count: { $sum: 1 } } }]),
    ]);
    const byRole = new Map(counts.map((c) => [String(c._id), c.count]));
    const data = roles.map((r) => ({ ...r, userCount: byRole.get(String(r._id)) || 0 }));
    return sendSuccess(res, 'Roles retrieved successfully', data);
  } catch (error) {
    next(error);
  }
};

/**
 * A non-super actor may only hand out permissions they hold themselves, so holding
 * "roles.manage" cannot be used to grant yourself (or anyone) more access.
 */
const beyondActor = (req, permissions) => {
  if (actorIsSuper(req)) return [];
  const mine = new Set(Array.isArray(req.user && req.user.permissions) ? req.user.permissions : []);
  return permissions.filter((p) => !mine.has(p));
};

// POST /api/v1/roles
const createRole = async (req, res, next) => {
  try {
    const input = pickFields(req.body, ['roleName', 'description', 'permissions']);
    const roleName = String(input.roleName || '').trim();
    const description = String(input.description || '').trim();

    if (!roleName || roleName.length > 60) {
      return sendError(res, 'Role name is required (max 60 characters)', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!description) {
      return sendError(res, 'Role description is required', null, HTTP_STATUS.BAD_REQUEST);
    }

    const { permissions, error } = await validatePermissions(input.permissions);
    if (error) return sendError(res, error, null, HTTP_STATUS.BAD_REQUEST);

    if (permissions.includes('*') && !actorIsSuper(req)) {
      return sendError(res, 'Only a full administrator can grant the "*" permission', null, HTTP_STATUS.FORBIDDEN);
    }
    const extra = beyondActor(req, permissions);
    if (extra.length) {
      return sendError(res, `You cannot grant permissions you do not have: ${extra.join(', ')}`, null, HTTP_STATUS.FORBIDDEN);
    }

    const existingRole = await Role.findOne({ roleName: new RegExp(`^${escapeRegex(roleName)}$`, 'i') });
    if (existingRole) {
      return sendError(res, 'A role with this name already exists', null, HTTP_STATUS.CONFLICT);
    }

    const newRole = await Role.create({
      roleName,
      description,
      permissions,
      isSystemRole: false,
    });

    await AuditLog.create({
      action: 'Role Created',
      performedBy: req.user._id,
      details: { roleId: newRole._id, roleName, permissions },
    });

    return sendSuccess(res, 'Role created successfully', newRole, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/roles/:id
const updateRole = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Invalid id', null, HTTP_STATUS.BAD_REQUEST);
    }
    const input = pickFields(req.body, ['description', 'permissions']);

    const role = await Role.findById(id);
    if (!role) {
      return sendError(res, 'Role not found', null, HTTP_STATUS.NOT_FOUND);
    }

    if (roleIsSuper(role) && !actorIsSuper(req)) {
      return sendError(res, 'Only a full administrator can modify an administrator role', null, HTTP_STATUS.FORBIDDEN);
    }
    if (!actorIsSuper(req) && req.user && String(req.user.roleId) === String(role._id)) {
      return sendError(res, 'You cannot change the permissions of your own role', null, HTTP_STATUS.FORBIDDEN);
    }

    const previousPermissions = [...(role.permissions || [])];

    if (input.description !== undefined) {
      const description = String(input.description).trim();
      if (description) role.description = description;
    }

    if (input.permissions !== undefined) {
      const { permissions, error } = await validatePermissions(input.permissions);
      if (error) return sendError(res, error, null, HTTP_STATUS.BAD_REQUEST);
      if (permissions.includes('*') && !actorIsSuper(req)) {
        return sendError(res, 'Only a full administrator can grant the "*" permission', null, HTTP_STATUS.FORBIDDEN);
      }
      const extra = beyondActor(req, permissions);
      if (extra.length) {
        return sendError(res, `You cannot grant permissions you do not have: ${extra.join(', ')}`, null, HTTP_STATUS.FORBIDDEN);
      }
      if (role.roleName === 'Admin' && !permissions.includes('*')) {
        return sendError(res, 'The Admin role must keep full access ("*")', null, HTTP_STATUS.BAD_REQUEST);
      }
      role.permissions = permissions;
    }

    await role.save();

    await AuditLog.create({
      action: 'Role Updated',
      performedBy: req.user._id,
      details: { roleId: role._id, roleName: role.roleName, previousPermissions, permissions: role.permissions },
    });

    return sendSuccess(res, 'Role permissions updated successfully', role);
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/roles/:id  (custom roles only, and only when no user is assigned to it)
const deleteRole = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Invalid id', null, HTTP_STATUS.BAD_REQUEST);
    }
    const role = await Role.findById(id);
    if (!role) {
      return sendError(res, 'Role not found', null, HTTP_STATUS.NOT_FOUND);
    }
    if (role.isSystemRole) {
      return sendError(res, 'Built-in roles cannot be deleted', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (roleIsSuper(role) && !actorIsSuper(req)) {
      return sendError(res, 'Only a full administrator can delete an administrator role', null, HTTP_STATUS.FORBIDDEN);
    }
    const assigned = await User.countDocuments({ roleId: role._id });
    if (assigned > 0) {
      return sendError(
        res,
        `This role is assigned to ${assigned} user${assigned === 1 ? '' : 's'}. Move them to another role first.`,
        null,
        HTTP_STATUS.CONFLICT
      );
    }

    // Conditional delete: fails if the role became a system role meanwhile.
    const deleted = await Role.findOneAndDelete({ _id: role._id, isSystemRole: { $ne: true } });
    if (!deleted) {
      return sendError(res, 'Role not found', null, HTTP_STATUS.NOT_FOUND);
    }
    // A user assigned in the meantime would be left without a role: put the role back.
    if (await User.exists({ roleId: role._id })) {
      await Role.create(deleted.toObject());
      return sendError(res, 'A user was just assigned to this role. Please refresh and try again.', null, HTTP_STATUS.CONFLICT);
    }

    await AuditLog.create({
      action: 'Role Deleted',
      performedBy: req.user._id,
      details: { roleId: role._id, roleName: role.roleName, permissions: role.permissions },
    });

    return sendSuccess(res, 'Role deleted successfully', { _id: role._id });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getRoles,
  createRole,
  updateRole,
  deleteRole,
};
