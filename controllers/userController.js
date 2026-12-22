const mongoose = require('mongoose');
const User = require('../models/User');
const Role = require('../models/Role');
const AuditLog = require('../models/AuditLog');
const generateEmployeeId = require('../utils/employeeIdGenerator');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { safeRegex, escapeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');
const { resolveDepartment, departmentMatcher } = require('../utils/departments');
const { isActiveStatus } = require('../middlewares/authMiddleware');

const USER_PUBLIC_FIELDS = '-password -tokenVersion';
const ROLE_POPULATE_FIELDS = 'roleName description permissions';
const CREATE_FIELDS = ['name', 'email', 'phone', 'password', 'roleId', 'department', 'profilePhoto', 'status', 'specialization'];
const UPDATE_FIELDS = ['name', 'phone', 'roleId', 'department', 'profilePhoto', 'status', 'specialization'];
const SORTABLE_FIELDS = ['createdAt', 'updatedAt', 'name', 'email', 'employeeId', 'department', 'status', 'lastLogin'];

const isObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id || '')) && /^[a-f0-9]{24}$/i.test(String(id));
const str = (v) => (v === undefined || v === null ? '' : String(v)).trim();

const { passwordPolicyErrors, passwordPolicyMessage } = require('../utils/passwordPolicy');
const { withLock } = require('../utils/mutex');

/** Run a write that removes admin capability only if another active admin remains (serialised). */
const keepingAnAdmin = (userId, writeFn) =>
  withLock('last-admin-guard', async () => {
    if ((await countOtherActiveSuperUsers(userId)) === 0) return false;
    await writeFn();
    return true;
  });

/** Non-super actors may only assign roles whose permissions they hold themselves. */
const roleBeyondActor = (req, role) => {
  if (actorIsSuper(req)) return [];
  const mine = new Set(Array.isArray(req.user.permissions) ? req.user.permissions : []);
  return (Array.isArray(role && role.permissions) ? role.permissions : []).filter((p) => !mine.has(p));
};

/** Role grants everything ('*' permission, or the built-in Admin role). */
const roleIsSuper = (role) =>
  !!role && (role.roleName === 'Admin' || (Array.isArray(role.permissions) && role.permissions.includes('*')));
const actorIsSuper = (req) => Array.isArray(req.user.permissions) && req.user.permissions.includes('*');

/** Normalise status input to the stored casing. Returns null when invalid. */
const normaliseStatus = (value) => {
  const s = str(value).toLowerCase();
  if (s === 'active') return 'Active';
  if (s === 'inactive') return 'Inactive';
  return null;
};

/** Number of other active users holding a super role (excluding `excludeUserId`). */
const countOtherActiveSuperUsers = async (excludeUserId) => {
  const superRoles = await Role.find({ $or: [{ roleName: 'Admin' }, { permissions: '*' }] }).select('_id').lean();
  if (!superRoles.length) return 0;
  return User.countDocuments({
    _id: { $ne: excludeUserId },
    roleId: { $in: superRoles.map((r) => r._id) },
    status: { $regex: /^active$/i },
  });
};

const forbidden = (res, message) => sendError(res, message, null, HTTP_STATUS.FORBIDDEN);

// GET /api/v1/users
const getUsers = async (req, res, next) => {
  try {
    const search = str(req.query.search);
    const role = str(req.query.role);
    const status = str(req.query.status);
    const department = str(req.query.department);

    const query = {};

    if (department && department !== 'all') {
      query.department = departmentMatcher(department.slice(0, 100));
    }

    if (search) {
      const rx = safeRegex(search.slice(0, 100));
      query.$or = [{ name: rx }, { email: rx }, { phone: rx }, { employeeId: rx }];
    }

    if (status && status !== 'all') {
      query.status = { $regex: new RegExp(`^${escapeRegex(status)}$`, 'i') };
    }

    if (role && role !== 'all') {
      const foundRole = await Role.findOne({ roleName: new RegExp(`^${escapeRegex(role)}$`, 'i') });
      if (!foundRole) {
        return sendSuccess(res, 'Users retrieved successfully', [], HTTP_STATUS.OK, {
          total: 0,
          page: 1,
          limit: parseInt(req.query.limit, 10) || 10,
          totalPages: 1,
        });
      }
      query.roleId = foundRole._id;
    }

    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const sortField = SORTABLE_FIELDS.includes(str(req.query.sortBy)) ? str(req.query.sortBy) : 'createdAt';
    const sortOption = { [sortField]: str(req.query.sortOrder) === 'asc' ? 1 : -1 };

    const [users, total] = await Promise.all([
      User.find(query)
        .select(USER_PUBLIC_FIELDS)
        .populate('roleId', ROLE_POPULATE_FIELDS)
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      User.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Users retrieved successfully', users, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/users/doctors — active users whose role is Doctor (for appointment booking etc.)
const getDoctors = async (req, res, next) => {
  try {
    const doctorRoles = await Role.find({ roleName: { $regex: /^doctor$/i } }).select('_id').lean();
    if (!doctorRoles.length) {
      return sendSuccess(res, 'Doctors retrieved successfully', { doctors: [] });
    }

    const doctors = await User.find({
      roleId: { $in: doctorRoles.map((r) => r._id) },
      status: { $regex: /^active$/i },
    })
      .select('_id name department specialization employeeId')
      .sort({ name: 1 })
      .lean();

    return sendSuccess(res, 'Doctors retrieved successfully', {
      doctors: doctors.map((d) => ({
        _id: d._id,
        name: d.name,
        department: d.department || '',
        specialization: d.specialization || '',
        employeeId: d.employeeId || '',
      })),
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/users/:id
const getUserById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Invalid id', null, HTTP_STATUS.BAD_REQUEST);
    }

    const user = await User.findById(id).select(USER_PUBLIC_FIELDS).populate('roleId', ROLE_POPULATE_FIELDS);

    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const auditLogs = await AuditLog.find({ targetUser: id })
      .populate('performedBy', 'name email')
      .sort({ createdAt: -1 })
      .limit(10);

    return sendSuccess(res, 'User fetched successfully', { user, auditLogs });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/users
const createUser = async (req, res, next) => {
  try {
    const input = pickFields(req.body, CREATE_FIELDS);
    const name = str(input.name);
    const email = str(input.email).toLowerCase();
    const phone = str(input.phone);
    const password = input.password === undefined ? '' : String(input.password);

    if (!name || !email || !phone) {
      return sendError(res, 'Name, email and phone are required', null, HTTP_STATUS.BAD_REQUEST);
    }
    const pwErrs = passwordPolicyErrors(password, { email });
    if (pwErrs.length) {
      return sendError(res, passwordPolicyMessage(pwErrs), null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!isObjectId(input.roleId)) {
      return sendError(res, 'A valid role is required', null, HTTP_STATUS.BAD_REQUEST);
    }

    const role = await Role.findById(input.roleId);
    if (!role) {
      return sendError(res, 'Selected role does not exist', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (roleIsSuper(role) && !actorIsSuper(req)) {
      return forbidden(res, 'Only a full administrator can assign an administrator role');
    }
    const extraNew = roleBeyondActor(req, role);
    if (extraNew.length) {
      return forbidden(res, `You cannot assign a role with permissions you do not have: ${extraNew.join(', ')}`);
    }

    let status = 'Active';
    if (input.status !== undefined) {
      status = normaliseStatus(input.status);
      if (!status) {
        return sendError(res, 'Invalid status value. Must be Active or Inactive.', null, HTTP_STATUS.BAD_REQUEST);
      }
    }

    const dept = await resolveDepartment(input.department);
    if (dept.error) {
      return sendError(res, dept.error, null, HTTP_STATUS.BAD_REQUEST);
    }

    const existingEmail = await User.findOne({ email });
    if (existingEmail) {
      return sendError(res, 'A user with this email address already exists', null, HTTP_STATUS.CONFLICT);
    }

    const existingPhone = await User.findOne({ phone });
    if (existingPhone) {
      return sendError(res, 'A user with this phone number already exists', null, HTTP_STATUS.CONFLICT);
    }

    const employeeId = await generateEmployeeId();

    const newUser = await User.create({
      employeeId,
      name,
      email,
      phone,
      password,
      roleId: role._id,
      department: dept.name,
      specialization: str(input.specialization),
      profilePhoto: str(input.profilePhoto),
      status,
    });

    const populatedUser = await User.findById(newUser._id)
      .select(USER_PUBLIC_FIELDS)
      .populate('roleId', ROLE_POPULATE_FIELDS);

    await AuditLog.create({
      action: 'User Created',
      performedBy: req.user._id,
      targetUser: newUser._id,
      details: {
        employeeId,
        email: newUser.email,
        role: role.roleName,
      },
    });

    return sendSuccess(res, 'User created successfully', populatedUser, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/users/:id
const updateUser = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Invalid id', null, HTTP_STATUS.BAD_REQUEST);
    }
    const input = pickFields(req.body, UPDATE_FIELDS);
    const isSelf = String(req.user._id) === String(id);

    const user = await User.findById(id).populate('roleId');
    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const targetIsSuper = roleIsSuper(user.roleId);
    if (targetIsSuper && !actorIsSuper(req)) {
      return forbidden(res, 'Only a full administrator can modify an administrator account');
    }

    const previousRole = user.roleId ? user.roleId.roleName : 'User';
    let newRoleDoc = user.roleId;

    if (input.roleId !== undefined && String(input.roleId) !== String(user.roleId && user.roleId._id)) {
      if (!isObjectId(input.roleId)) {
        return sendError(res, 'A valid role is required', null, HTTP_STATUS.BAD_REQUEST);
      }
      newRoleDoc = await Role.findById(input.roleId);
      if (!newRoleDoc) {
        return sendError(res, 'Selected role does not exist', null, HTTP_STATUS.BAD_REQUEST);
      }
      if (roleIsSuper(newRoleDoc) && !actorIsSuper(req)) {
        return forbidden(res, 'Only a full administrator can assign an administrator role');
      }
      const extraUpd = roleBeyondActor(req, newRoleDoc);
      if (extraUpd.length) {
        return forbidden(res, `You cannot assign a role with permissions you do not have: ${extraUpd.join(', ')}`);
      }
      if (isSelf) {
        return forbidden(res, 'You cannot change your own role');
      }
      if (targetIsSuper && !roleIsSuper(newRoleDoc) && (await countOtherActiveSuperUsers(user._id)) === 0) {
        return forbidden(res, 'System restriction: Cannot remove the last active Admin account.');
      }
    }

    let newStatus = null;
    if (input.status !== undefined) {
      newStatus = normaliseStatus(input.status);
      if (!newStatus) {
        return sendError(res, 'Invalid status value. Must be Active or Inactive.', null, HTTP_STATUS.BAD_REQUEST);
      }
      if (newStatus === 'Inactive' && isActiveStatus(user.status)) {
        if (isSelf) return forbidden(res, 'You cannot deactivate your own account');
        if (targetIsSuper && (await countOtherActiveSuperUsers(user._id)) === 0) {
          return forbidden(res, 'System restriction: Cannot deactivate the last active Admin account.');
        }
      }
    }

    let newDepartment = null;
    if (input.department !== undefined) {
      const dept = await resolveDepartment(input.department, { current: user.department });
      if (dept.error) {
        return sendError(res, dept.error, null, HTTP_STATUS.BAD_REQUEST);
      }
      newDepartment = dept.name;
    }

    if (input.phone !== undefined) {
      const phone = str(input.phone);
      if (!phone) {
        return sendError(res, 'Phone cannot be empty', null, HTTP_STATUS.BAD_REQUEST);
      }
      if (phone !== user.phone) {
        const existingPhone = await User.findOne({ phone, _id: { $ne: user._id } });
        if (existingPhone) {
          return sendError(res, 'A user with this phone number already exists', null, HTTP_STATUS.CONFLICT);
        }
        user.phone = phone;
      }
    }

    if (input.name !== undefined && str(input.name)) user.name = str(input.name);
    if (newRoleDoc && newRoleDoc !== user.roleId) user.roleId = newRoleDoc._id;
    if (newDepartment) user.department = newDepartment;
    if (input.specialization !== undefined) user.specialization = str(input.specialization);
    if (input.profilePhoto !== undefined) user.profilePhoto = str(input.profilePhoto);
    if (newStatus) {
      const wasActive = isActiveStatus(user.status);
      user.status = newStatus;
      if (wasActive && newStatus === 'Inactive') {
        user.tokenVersion = (Number(user.tokenVersion) || 0) + 1; // revoke sessions
      }
    }

    const removesAdmin =
      targetIsSuper &&
      ((newRoleDoc && newRoleDoc !== user.roleId && !roleIsSuper(newRoleDoc)) || (newStatus === 'Inactive' && user.isModified('status')));
    if (removesAdmin) {
      const ok = await keepingAnAdmin(user._id, () => user.save());
      if (!ok) return forbidden(res, 'System restriction: at least one active Admin account must remain.');
    } else {
      await user.save();
    }

    const updatedUser = await User.findById(id).select(USER_PUBLIC_FIELDS).populate('roleId', ROLE_POPULATE_FIELDS);

    const newRole = updatedUser.roleId ? updatedUser.roleId.roleName : 'User';

    if (previousRole !== newRole) {
      await AuditLog.create({
        action: 'Role Changed',
        performedBy: req.user._id,
        targetUser: user._id,
        details: { previousRole, newRole },
      });
    } else {
      await AuditLog.create({
        action: 'User Updated',
        performedBy: req.user._id,
        targetUser: user._id,
        details: { name: user.name, department: user.department, fields: Object.keys(input) },
      });
    }

    return sendSuccess(res, 'User details updated successfully', updatedUser);
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/users/:id/status
const toggleUserStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Invalid id', null, HTTP_STATUS.BAD_REQUEST);
    }
    const status = normaliseStatus(req.body && req.body.status);

    if (!status) {
      return sendError(res, 'Invalid status value. Must be Active or Inactive.', null, HTTP_STATUS.BAD_REQUEST);
    }

    const user = await User.findById(id).populate('roleId');
    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const targetIsSuper = roleIsSuper(user.roleId);
    if (targetIsSuper && !actorIsSuper(req)) {
      return forbidden(res, 'Only a full administrator can change the status of an administrator account');
    }

    const wasActive = isActiveStatus(user.status);
    if (status === 'Inactive' && wasActive) {
      if (String(req.user._id) === String(user._id)) {
        return forbidden(res, 'You cannot deactivate your own account');
      }
      if (targetIsSuper && (await countOtherActiveSuperUsers(user._id)) === 0) {
        return forbidden(res, 'System restriction: Cannot deactivate the last active Admin account.');
      }
    }

    const update = { $set: { status } };
    if (status === 'Inactive' && wasActive) update.$inc = { tokenVersion: 1 };
    if (targetIsSuper && status === 'Inactive' && wasActive) {
      const ok = await keepingAnAdmin(user._id, () => User.updateOne({ _id: user._id }, update));
      if (!ok) return forbidden(res, 'System restriction: Cannot deactivate the last active Admin account.');
    } else {
      await User.updateOne({ _id: user._id }, update);
    }

    await AuditLog.create({
      action: 'Status Changed',
      performedBy: req.user._id,
      targetUser: user._id,
      details: { previousStatus: user.status, newStatus: status },
    });

    return sendSuccess(res, `User status changed to ${status}`, { id: user._id, status });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/users/:id/reset-password
const resetUserPassword = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Invalid id', null, HTTP_STATUS.BAD_REQUEST);
    }
    const newPassword = req.body && req.body.newPassword !== undefined ? String(req.body.newPassword) : '';

    const resetErrs = passwordPolicyErrors(newPassword);
    if (resetErrs.length) {
      return sendError(res, passwordPolicyMessage(resetErrs), null, HTTP_STATUS.BAD_REQUEST);
    }

    const user = await User.findById(id).populate('roleId');
    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }

    if (roleIsSuper(user.roleId) && !actorIsSuper(req)) {
      return forbidden(res, 'Only a full administrator can reset an administrator password');
    }

    user.password = newPassword; // Pre-save hook hashes password
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1; // revoke existing sessions
    await user.save();

    await AuditLog.create({
      action: 'Password Reset',
      performedBy: req.user._id,
      targetUser: user._id,
      details: { message: 'Password reset by admin' },
    });

    return sendSuccess(res, 'User password reset successfully');
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/users/:id
const deleteUser = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Invalid id', null, HTTP_STATUS.BAD_REQUEST);
    }

    if (String(req.user._id) === String(id)) {
      return forbidden(res, 'Self-deletion restricted: You cannot delete your own logged-in account.');
    }

    const user = await User.findById(id).populate('roleId');
    if (!user) {
      return sendError(res, 'User not found', null, HTTP_STATUS.NOT_FOUND);
    }

    if (roleIsSuper(user.roleId)) {
      if (!actorIsSuper(req)) {
        return forbidden(res, 'Only a full administrator can delete an administrator account');
      }
      if (isActiveStatus(user.status) && (await countOtherActiveSuperUsers(user._id)) === 0) {
        return forbidden(res, 'System restriction: Cannot delete the last active Admin account in the hospital system.');
      }
    }

    if (roleIsSuper(user.roleId) && isActiveStatus(user.status)) {
      const ok = await keepingAnAdmin(user._id, () => User.findByIdAndDelete(id));
      if (!ok) return forbidden(res, 'System restriction: Cannot delete the last active Admin account in the hospital system.');
    } else {
      await User.findByIdAndDelete(id);
    }

    await AuditLog.create({
      action: 'User Deleted',
      performedBy: req.user._id,
      details: { deletedUserId: user._id, deletedEmail: user.email, deletedName: user.name },
    });

    return sendSuccess(res, 'User account deleted successfully');
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getUsers,
  getDoctors,
  getUserById,
  createUser,
  updateUser,
  toggleUserStatus,
  resetUserPassword,
  deleteUser,
};
