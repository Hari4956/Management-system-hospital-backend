const mongoose = require('mongoose');
const Department = require('../models/Department');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { departmentKey, departmentMatcher, usageByKey } = require('../utils/departments');

const STATUSES = ['Active', 'Inactive'];
const NAME_MAX = 60;
const DESCRIPTION_MAX = 200;

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || '')) && /^[a-f0-9]{24}$/i.test(String(id));
const cleanName = (v) =>
  String(v === undefined || v === null ? '' : v)
    .trim()
    .replace(/\s+/g, ' ');
const cleanText = (v) => String(v === undefined || v === null ? '' : v).trim();

const validateFields = ({ name, description, status }) => {
  if (name !== undefined) {
    if (!name) return 'Department name is required';
    if (name.length > NAME_MAX) return `Department name must be at most ${NAME_MAX} characters`;
  }
  if (description !== undefined && description.length > DESCRIPTION_MAX) {
    return `Description must be at most ${DESCRIPTION_MAX} characters`;
  }
  if (status !== undefined && !STATUSES.includes(status)) return 'Status must be Active or Inactive';
  return null;
};

const duplicateError = (res, name) =>
  sendError(res, `A department named "${name}" already exists`, null, HTTP_STATUS.CONFLICT);

// GET /api/v1/departments  (?status=Active, ?withCounts=true)
const getDepartments = async (req, res, next) => {
  try {
    const query = {};
    const status = cleanText(req.query.status);
    if (STATUSES.includes(status)) query.status = status;

    const departments = await Department.find(query).select('-__v').sort({ name: 1 }).collation({ locale: 'en' }).lean();

    if (String(req.query.withCounts) === 'true') {
      const [users, appointments] = await Promise.all([usageByKey(User), usageByKey(Appointment)]);
      for (const d of departments) {
        d.userCount = users.get(d.nameKey) || 0;
        d.appointmentCount = appointments.get(d.nameKey) || 0;
      }
    }
    return sendSuccess(res, 'Departments retrieved successfully', departments);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/departments
const createDepartment = async (req, res, next) => {
  try {
    const fields = {
      name: cleanName(req.body && req.body.name),
      description: cleanText(req.body && req.body.description),
      status: req.body && req.body.status !== undefined ? cleanText(req.body.status) : 'Active',
    };
    const invalid = validateFields(fields);
    if (invalid) return sendError(res, invalid, null, HTTP_STATUS.BAD_REQUEST);

    const existing = await Department.findOne({ nameKey: departmentKey(fields.name) }).select('name').lean();
    if (existing) return duplicateError(res, existing.name);

    let department;
    try {
      department = await Department.create({ ...fields, createdBy: req.user._id, updatedBy: req.user._id });
    } catch (err) {
      if (err && err.code === 11000) return duplicateError(res, fields.name);
      throw err;
    }

    await AuditLog.create({
      action: 'Department Created',
      performedBy: req.user._id,
      details: { name: department.name, status: department.status },
    });
    return sendSuccess(res, 'Department created successfully', department, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/departments/:id
// Renaming also renames the department on every staff member and appointment that uses it.
const updateDepartment = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return sendError(res, 'Invalid department reference', null, HTTP_STATUS.BAD_REQUEST);
    const department = await Department.findById(req.params.id);
    if (!department) return sendError(res, 'Department not found', null, HTTP_STATUS.NOT_FOUND);

    const body = req.body || {};
    const fields = {};
    if (body.name !== undefined) fields.name = cleanName(body.name);
    if (body.description !== undefined) fields.description = cleanText(body.description);
    if (body.status !== undefined) fields.status = cleanText(body.status);
    const invalid = validateFields(fields);
    if (invalid) return sendError(res, invalid, null, HTTP_STATUS.BAD_REQUEST);

    const oldName = department.name;
    const renamed = fields.name !== undefined && fields.name !== oldName;
    const keyChanged = renamed && departmentKey(fields.name) !== department.nameKey;
    if (keyChanged) {
      const clash = await Department.findOne({ nameKey: departmentKey(fields.name), _id: { $ne: department._id } })
        .select('name')
        .lean();
      if (clash) return duplicateError(res, clash.name);
    }

    const set = { updatedBy: req.user._id };
    if (renamed) {
      set.name = fields.name;
      set.nameKey = departmentKey(fields.name);
    }
    if (fields.description !== undefined) set.description = fields.description;
    if (fields.status !== undefined) set.status = fields.status;

    // Compare-and-set on the old name so two admins renaming at once cannot both propagate.
    let updated;
    try {
      updated = await Department.findOneAndUpdate({ _id: department._id, name: oldName }, { $set: set }, { new: true });
    } catch (err) {
      if (err && err.code === 11000) return duplicateError(res, fields.name);
      throw err;
    }
    if (!updated) {
      return sendError(res, 'This department was changed by someone else. Reload and try again.', null, HTTP_STATUS.CONFLICT);
    }

    let usersMoved = 0;
    let appointmentsMoved = 0;
    if (renamed) {
      const match = { department: departmentMatcher(oldName) };
      const [u, a] = await Promise.all([
        User.updateMany(match, { $set: { department: updated.name } }),
        Appointment.updateMany(match, { $set: { department: updated.name } }),
      ]);
      usersMoved = u.modifiedCount || 0;
      appointmentsMoved = a.modifiedCount || 0;
    }

    const changes = {};
    if (renamed) changes.name = { from: oldName, to: updated.name };
    if (fields.status !== undefined && fields.status !== department.status) changes.status = { from: department.status, to: updated.status };
    if (fields.description !== undefined && fields.description !== department.description) changes.description = true;
    await AuditLog.create({
      action: 'Department Updated',
      performedBy: req.user._id,
      details: { name: updated.name, changes, usersMoved, appointmentsMoved },
    });

    return sendSuccess(res, renamed ? `Department renamed. ${usersMoved} staff member(s) and ${appointmentsMoved} appointment(s) updated.` : 'Department updated successfully', {
      ...updated.toObject(),
      usersMoved,
      appointmentsMoved,
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/departments/:id
// Refused while any staff member is in the department; appointments keep the name as history.
const deleteDepartment = async (req, res, next) => {
  try {
    if (!isValidId(req.params.id)) return sendError(res, 'Invalid department reference', null, HTTP_STATUS.BAD_REQUEST);
    const department = await Department.findById(req.params.id).lean();
    if (!department) return sendError(res, 'Department not found', null, HTTP_STATUS.NOT_FOUND);

    const staff = await User.countDocuments({ department: departmentMatcher(department.name) });
    if (staff > 0) {
      return sendError(
        res,
        `${staff} staff member(s) are in ${department.name}. Move them to another department first, or mark it Inactive instead.`,
        { userCount: staff },
        HTTP_STATUS.CONFLICT
      );
    }

    await Department.deleteOne({ _id: department._id });
    await AuditLog.create({
      action: 'Department Deleted',
      performedBy: req.user._id,
      details: { name: department.name },
    });
    return sendSuccess(res, 'Department deleted successfully', { _id: department._id });
  } catch (error) {
    next(error);
  }
};

module.exports = { getDepartments, createDepartment, updateDepartment, deleteDepartment };
