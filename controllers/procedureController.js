const mongoose = require('mongoose');
const Procedure = require('../models/Procedure');
const BillItem = require('../models/BillItem');
const AuditLog = require('../models/AuditLog');
const generateProcedureId = require('../utils/procedureIdGenerator');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { escapeRegex, safeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');

const STATUSES = ['Active', 'Inactive'];
const SORT_FIELDS = ['createdAt', 'updatedAt', 'procedureId', 'procedureName', 'category', 'department', 'durationMinutes', 'price', 'gst', 'status'];
const DEFAULT_CATEGORIES = [
  'Aesthetic Dermatology',
  'Laser Therapy',
  'Injectables',
  'Hair Restoration',
  'Minor Surgery',
  'Diagnostics',
  'General',
];

// procedureId / createdBy / updatedBy are never client-editable.
const EDITABLE_FIELDS = ['procedureName', 'category', 'department', 'durationMinutes', 'price', 'gst', 'description', 'status'];
const STRING_FIELDS = ['procedureName', 'category', 'department', 'description'];

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const str = (v) => (v === undefined || v === null ? '' : String(v));
const exactRegex = (v) => new RegExp(`^${escapeRegex(str(v).trim())}$`, 'i');

const validateProcedureFields = (fields) => {
  const values = {};
  const num = (key, { min = 0, max = Infinity, integer = false, label }) => {
    if (fields[key] === undefined || fields[key] === null || fields[key] === '') return null;
    const n = integer ? Number.parseInt(fields[key], 10) : Number.parseFloat(fields[key]);
    if (!Number.isFinite(n) || n < min || n > max || (integer && String(n) !== String(Number(fields[key])))) {
      return `${label} must be a valid ${integer ? 'whole ' : ''}number${min === 0 ? ' (0 or more)' : ''}${max !== Infinity ? ` not above ${max}` : ''}`;
    }
    values[key] = n;
    return null;
  };

  const error =
    num('price', { min: 0, label: 'Price' }) ||
    num('gst', { min: 0, max: 28, label: 'GST %' }) ||
    num('durationMinutes', { min: 0, integer: true, label: 'Duration (minutes)' });
  if (error) return { error };

  if (fields.status !== undefined && !STATUSES.includes(fields.status)) {
    return { error: `Invalid status. Must be one of: ${STATUSES.join(', ')}` };
  }
  return { values };
};

// GET /api/v1/procedures
const getProcedures = async (req, res, next) => {
  try {
    const { search, category, status, page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const query = {};
    if (search) {
      const rx = safeRegex(search);
      query.$or = [{ procedureId: rx }, { procedureName: rx }, { category: rx }, { department: rx }, { description: rx }];
    }
    if (category && category !== 'all') query.category = String(category);
    if (status && status !== 'all') query.status = String(status);

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 500);
    const skip = (pageNum - 1) * limitNum;

    const sortField = SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'createdAt';
    const sortOption = { [sortField]: sortOrder === 'asc' ? 1 : -1 };

    const [procedures, total] = await Promise.all([
      Procedure.find(query)
        .populate('createdBy updatedBy', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Procedure.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Procedures catalog retrieved successfully', procedures, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/procedures/lookup?q=
const lookupProcedures = async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 60);
    const filter = { status: 'Active' };
    if (q) {
      const rx = safeRegex(q);
      filter.$or = [{ procedureId: rx }, { procedureName: rx }, { category: rx }, { department: rx }];
    }
    const list = await Procedure.find(filter)
      .select('procedureId procedureName category department durationMinutes price gst')
      .sort({ procedureName: 1 })
      .limit(20)
      .lean();
    return sendSuccess(res, 'Procedure lookup', list);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/procedures/categories
const getCategories = async (req, res, next) => {
  try {
    const used = await Procedure.distinct('category');
    const merged = Array.from(new Set([...DEFAULT_CATEGORIES, ...used.map((c) => str(c).trim()).filter(Boolean)])).sort((a, b) =>
      a.localeCompare(b)
    );
    return sendSuccess(res, 'Procedure categories retrieved', merged);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/procedures/:id
const getProcedureById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Procedure record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const procedure = await Procedure.findById(id).populate('createdBy updatedBy', 'name email');
    if (!procedure) {
      return sendError(res, 'Procedure record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    return sendSuccess(res, 'Procedure details fetched', procedure);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/procedures
const createProcedure = async (req, res, next) => {
  try {
    const body = req.body || {};
    const procedureName = str(body.procedureName).trim();
    const category = str(body.category).trim();
    if (!procedureName || !category || body.price === undefined || body.price === '') {
      return sendError(res, 'Procedure Name, Category, and Price are required', null, HTTP_STATUS.BAD_REQUEST);
    }

    const { error: validationError, values } = validateProcedureFields({
      price: body.price,
      gst: body.gst,
      durationMinutes: body.durationMinutes,
      status: body.status || undefined,
    });
    if (validationError) {
      return sendError(res, validationError, null, HTTP_STATUS.BAD_REQUEST);
    }

    const duplicate = await Procedure.findOne({
      procedureName: exactRegex(procedureName),
      category: exactRegex(category),
    });
    if (duplicate) {
      return sendError(
        res,
        `A procedure named "${procedureName}" in category "${category}" already exists (ID: ${duplicate.procedureId}).`,
        null,
        HTTP_STATUS.CONFLICT
      );
    }

    const procedureId = await generateProcedureId();
    const created = await Procedure.create({
      procedureId,
      procedureName,
      category,
      department: str(body.department).trim(),
      durationMinutes: values.durationMinutes !== undefined ? values.durationMinutes : 30,
      price: values.price,
      gst: values.gst !== undefined ? values.gst : 18,
      description: str(body.description).trim(),
      status: body.status || 'Active',
      createdBy: req.user.id,
    });

    await AuditLog.create({
      action: 'Procedure Created',
      performedBy: req.user.id,
      details: { procedureId, procedureName: created.procedureName, price: created.price },
    });

    return sendSuccess(res, 'Procedure added to catalog successfully', created, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/procedures/:id
const updateProcedure = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Procedure record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const procedure = await Procedure.findById(id);
    if (!procedure) {
      return sendError(res, 'Procedure record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const updateFields = pickFields(req.body, EDITABLE_FIELDS);
    ['price', 'gst', 'durationMinutes'].forEach((k) => {
      if (updateFields[k] === '' || updateFields[k] === null) delete updateFields[k];
    });

    const { error: validationError, values } = validateProcedureFields(updateFields);
    if (validationError) {
      return sendError(res, validationError, null, HTTP_STATUS.BAD_REQUEST);
    }
    Object.assign(updateFields, values);

    for (const k of STRING_FIELDS) {
      if (updateFields[k] !== undefined) updateFields[k] = str(updateFields[k]).trim();
    }
    for (const k of ['procedureName', 'category']) {
      if (updateFields[k] !== undefined && !updateFields[k]) {
        return sendError(res, `${k === 'procedureName' ? 'Procedure Name' : 'Category'} cannot be empty`, null, HTTP_STATUS.BAD_REQUEST);
      }
    }

    if (updateFields.procedureName !== undefined || updateFields.category !== undefined) {
      const nextName = updateFields.procedureName !== undefined ? updateFields.procedureName : procedure.procedureName;
      const nextCategory = updateFields.category !== undefined ? updateFields.category : procedure.category;
      const duplicate = await Procedure.findOne({
        _id: { $ne: procedure._id },
        procedureName: exactRegex(nextName),
        category: exactRegex(nextCategory),
      });
      if (duplicate) {
        return sendError(
          res,
          `A procedure named "${nextName}" in category "${nextCategory}" already exists (ID: ${duplicate.procedureId}).`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
    }

    Object.assign(procedure, updateFields);
    procedure.updatedBy = req.user.id;
    await procedure.save();

    await AuditLog.create({
      action: 'Procedure Updated',
      performedBy: req.user.id,
      details: { procedureId: procedure.procedureId, changedFields: Object.keys(updateFields) },
    });

    return sendSuccess(res, 'Procedure updated successfully', procedure);
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/procedures/:id
const deleteProcedure = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Procedure record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const procedure = await Procedure.findById(id);
    if (!procedure) {
      return sendError(res, 'Procedure record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const billItemCount = await BillItem.countDocuments({ procedureId: procedure._id });
    if (billItemCount > 0) {
      return sendError(
        res,
        `Cannot delete ${procedure.procedureName}: it is referenced by ${billItemCount} bill item(s). Set its status to Inactive instead.`,
        { billItems: billItemCount },
        HTTP_STATUS.BAD_REQUEST
      );
    }

    await Procedure.findByIdAndDelete(id);

    await AuditLog.create({
      action: 'Procedure Deleted',
      performedBy: req.user.id,
      details: { deletedProcedureId: procedure.procedureId, deletedName: procedure.procedureName },
    });

    return sendSuccess(res, 'Procedure removed from catalog successfully');
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getProcedures,
  lookupProcedures,
  getCategories,
  getProcedureById,
  createProcedure,
  updateProcedure,
  deleteProcedure,
};
