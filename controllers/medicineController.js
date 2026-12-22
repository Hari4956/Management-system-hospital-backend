const Medicine = require('../models/Medicine');
const MedicineCategory = require('../models/MedicineCategory');
const AuditLog = require('../models/AuditLog');
const generateMedicineId = require('../utils/medicineIdGenerator');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const mongoose = require('mongoose');
const Inventory = require('../models/Inventory');
const BillItem = require('../models/BillItem');
const PurchaseItem = require('../models/PurchaseItem');
const Supplier = require('../models/Supplier');
const { escapeRegex, safeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');

const MEDICINE_TYPES = ['Tablet', 'Capsule', 'Syrup', 'Injection', 'Cream', 'Drops', 'Powder', 'Inhaler', 'Other'];
const UNITS = ['Tablet', 'Capsule', 'Bottle', 'Tube', 'Piece', 'Strip', 'Vial'];
const STATUSES = ['Active', 'Inactive'];
const SORT_FIELDS = ['createdAt', 'updatedAt', 'medicineId', 'medicineName', 'genericName', 'category', 'manufacturer', 'supplierName', 'sellingPrice', 'mrp', 'status'];

// medicineId / createdBy / updatedBy are never client-editable.
const EDITABLE_FIELDS = [
  'medicineName',
  'genericName',
  'brandName',
  'category',
  'manufacturer',
  'supplierId',
  'supplierName',
  'medicineType',
  'strength',
  'unit',
  'barcode',
  'hsnCode',
  'gst',
  'purchasePrice',
  'sellingPrice',
  'mrp',
  'minimumStock',
  'description',
  'status',
];
const STRING_FIELDS = ['medicineName', 'genericName', 'brandName', 'category', 'manufacturer', 'supplierName', 'strength', 'barcode', 'hsnCode', 'description'];

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const str = (v) => (v === undefined || v === null ? '' : String(v));
const exactRegex = (v) => new RegExp(`^${escapeRegex(str(v).trim())}$`, 'i');

/**
 * Validate numeric/enum fields. `fields` holds raw input; returns { error } or { values }
 * where values contains parsed numbers for the provided numeric keys.
 */
const validateMedicineFields = (fields) => {
  const values = {};
  const num = (key, { min = 0, max = Infinity, integer = false, positive = false, label }) => {
    if (fields[key] === undefined || fields[key] === null || fields[key] === '') return null;
    const n = integer ? Number.parseInt(fields[key], 10) : Number.parseFloat(fields[key]);
    if (!Number.isFinite(n) || n < min || n > max || (positive && n <= 0) || (integer && String(n) !== String(Number(fields[key])))) {
      return `${label} must be a valid ${integer ? 'whole ' : ''}number${positive ? ' greater than zero' : min === 0 ? ' (0 or more)' : ''}${max !== Infinity ? ` not above ${max}` : ''}`;
    }
    values[key] = n;
    return null;
  };
  const error =
    num('gst', { min: 0, max: 28, label: 'GST %' }) ||
    num('purchasePrice', { label: 'Purchase Price' }) ||
    num('sellingPrice', { positive: true, label: 'Selling Price' }) ||
    num('mrp', { label: 'MRP' }) ||
    num('minimumStock', { integer: true, label: 'Minimum Stock' });
  if (error) return { error };
  if (fields.medicineType !== undefined && !MEDICINE_TYPES.includes(fields.medicineType)) {
    return { error: `Invalid medicine type. Must be one of: ${MEDICINE_TYPES.join(', ')}` };
  }
  if (fields.unit !== undefined && !UNITS.includes(fields.unit)) {
    return { error: `Invalid unit. Must be one of: ${UNITS.join(', ')}` };
  }
  if (fields.status !== undefined && !STATUSES.includes(fields.status)) {
    return { error: `Invalid status. Must be one of: ${STATUSES.join(', ')}` };
  }
  return { values };
};

// GET /api/v1/medicines
const getMedicines = async (req, res, next) => {
  try {
    const { search, category, medicineType, status, supplierId, page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const query = {};

    if (search) {
      const rx = safeRegex(search);
      query.$or = [{ medicineId: rx }, { medicineName: rx }, { genericName: rx }, { brandName: rx }, { manufacturer: rx }, { supplierName: rx }];
    }

    if (category && category !== 'all') {
      query.category = String(category);
    }

    if (medicineType && medicineType !== 'all') {
      query.medicineType = String(medicineType);
    }

    if (status && status !== 'all') {
      query.status = String(status);
    }

    if (supplierId && supplierId !== 'all') {
      if (!isValidId(supplierId)) {
        return sendError(res, 'Invalid supplierId filter', null, HTTP_STATUS.BAD_REQUEST);
      }
      query.supplierId = String(supplierId);
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 500);
    const skip = (pageNum - 1) * limitNum;

    const sortField = SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'createdAt';
    const sortOption = { [sortField]: sortOrder === 'asc' ? 1 : -1 };

    const [medicines, total] = await Promise.all([
      Medicine.find(query)
        .populate('supplierId', 'supplierId supplierName companyName status')
        .populate('createdBy updatedBy', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Medicine.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Medicines catalog retrieved successfully', medicines, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/medicines/suppliers
const getMedicineSuppliers = async (req, res, next) => {
  try {
    const suppliers = await Supplier.find({ status: 'Active' })
      .select('_id supplierId supplierName companyName status')
      .sort({ supplierName: 1 })
      .lean();
    return sendSuccess(res, 'Medicine suppliers retrieved', suppliers);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/medicines/:id
const getMedicineById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Medicine catalog record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const medicine = await Medicine.findById(id)
      .populate('supplierId', 'supplierId supplierName companyName status')
      .populate('createdBy updatedBy', 'name email');

    if (!medicine) {
      return sendError(res, 'Medicine catalog record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    return sendSuccess(res, 'Medicine details fetched', medicine);
  } catch (error) {
    next(error);
  }
};

/**
 * Resolve supplierId / supplierName against the Supplier collection.
 * When supplierId is provided, uses the authoritative Supplier record's _id and supplierName.
 */
const resolveSupplierFields = async ({ supplierId, supplierName }) => {
  const rawId = supplierId === null || supplierId === undefined ? '' : String(supplierId).trim();
  const rawName = str(supplierName).trim();

  if (rawId) {
    if (!isValidId(rawId)) {
      return { error: 'Invalid supplier selected' };
    }
    const sup = await Supplier.findById(rawId).select('_id supplierName').lean();
    if (!sup) {
      return { error: 'Selected supplier not found' };
    }
    return { supplierId: sup._id, supplierName: sup.supplierName };
  }

  if (rawName) {
    const sup = await Supplier.findOne({ supplierName: exactRegex(rawName) }).select('_id supplierName').lean();
    if (sup) {
      return { supplierId: sup._id, supplierName: sup.supplierName };
    }
    return { supplierId: null, supplierName: rawName };
  }

  return { supplierId: null, supplierName: '' };
};

/**
 * Validate a new medicine's input and fill in defaults. Shared by single add and bulk import so
 * both follow the same rules. Returns { error } or { data } (without medicineId / createdBy).
 */
const prepareMedicine = (body) => {
  const {
    medicineName,
    genericName,
    brandName,
    category,
    manufacturer,
    supplierName,
    medicineType,
    strength,
    unit,
    barcode,
    hsnCode,
    gst,
    purchasePrice,
    sellingPrice,
    mrp,
    minimumStock,
    description,
    status,
  } = body || {};

  if (!str(medicineName).trim() || !str(category).trim() || sellingPrice === undefined || sellingPrice === '') {
    return { error: 'Medicine Name, Category, and Selling Price are required' };
  }

  const { error: validationError, values } = validateMedicineFields({
    gst,
    purchasePrice,
    sellingPrice,
    mrp,
    minimumStock,
    medicineType: medicineType || undefined,
    unit: unit || undefined,
    status: status || undefined,
  });
  if (validationError) return { error: validationError };

  const sellPriceNum = values.sellingPrice;
  if (sellPriceNum === undefined) return { error: 'Selling Price must be greater than zero' };

  const mrpNum = values.mrp !== undefined ? values.mrp : sellPriceNum;
  if (mrpNum < sellPriceNum) return { error: 'MRP cannot be less than Selling Price' };

  return {
    data: {
      medicineName: str(medicineName).trim(),
      genericName: str(genericName).trim(),
      brandName: str(brandName).trim(),
      category: str(category).trim(),
      manufacturer: str(manufacturer).trim() || 'Generic Pharma',
      supplierName: str(supplierName).trim(),
      medicineType: medicineType || 'Tablet',
      strength: str(strength).trim() || '500mg',
      unit: unit || 'Strip',
      barcode: str(barcode).trim(),
      hsnCode: str(hsnCode).trim() || '3004',
      gst: values.gst !== undefined ? values.gst : 12,
      purchasePrice: values.purchasePrice !== undefined ? values.purchasePrice : 0,
      sellingPrice: sellPriceNum,
      mrp: mrpNum,
      minimumStock: values.minimumStock !== undefined ? values.minimumStock : 50,
      description: str(description).trim(),
      status: status || 'Active',
    },
  };
};

// POST /api/v1/medicines
const createMedicine = async (req, res, next) => {
  try {
    const { error, data } = prepareMedicine(req.body);
    if (error) {
      return sendError(res, error, null, HTTP_STATUS.BAD_REQUEST);
    }
    const { medicineName: mName, strength: mStrength, manufacturer: mManufacturer } = data;

    // Check uniqueness (medicineName + strength + manufacturer)
    const existing = await Medicine.findOne({
      medicineName: exactRegex(mName),
      strength: exactRegex(mStrength),
      manufacturer: exactRegex(mManufacturer),
    });

    if (existing) {
      return sendError(
        res,
        `Duplicate Medicine Warning: A medicine named "${mName}" (${mStrength}) by ${mManufacturer} is already cataloged (ID: ${existing.medicineId}).`,
        null,
        HTTP_STATUS.CONFLICT
      );
    }

    const supplierResolved = await resolveSupplierFields({
      supplierId: req.body?.supplierId,
      supplierName: data.supplierName,
    });
    if (supplierResolved.error) {
      return sendError(res, supplierResolved.error, null, HTTP_STATUS.BAD_REQUEST);
    }

    const medicineId = await generateMedicineId();

    const newMedicine = await Medicine.create({
      medicineId,
      ...data,
      supplierId: supplierResolved.supplierId,
      supplierName: supplierResolved.supplierName,
      createdBy: req.user.id,
    });
    await newMedicine.populate('supplierId', 'supplierId supplierName companyName status');

    await AuditLog.create({
      action: 'Medicine Created',
      performedBy: req.user.id,
      details: { medicineId, medicineName: newMedicine.medicineName },
    });

    return sendSuccess(res, 'Medicine cataloged successfully', newMedicine, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// ---------------------------------------------------------------------------
// Bulk import (CSV / Excel parsed in the browser, sent as rows)
// ---------------------------------------------------------------------------
const MAX_IMPORT_ROWS = 500; // per request; the client sends larger files in batches

const TYPE_ALIASES = { tab: 'Tablet', tabs: 'Tablet', tablets: 'Tablet', cap: 'Capsule', caps: 'Capsule', capsules: 'Capsule', syp: 'Syrup', syrups: 'Syrup', inj: 'Injection', injections: 'Injection', drop: 'Drops', ointment: 'Cream', gel: 'Cream', inhalers: 'Inhaler' };
const UNIT_ALIASES = { tab: 'Tablet', tabs: 'Tablet', tablets: 'Tablet', cap: 'Capsule', caps: 'Capsule', capsules: 'Capsule', btl: 'Bottle', bottles: 'Bottle', tubes: 'Tube', pc: 'Piece', pcs: 'Piece', pieces: 'Piece', nos: 'Piece', strips: 'Strip', vials: 'Vial' };
const NUMERIC_FIELDS = ['gst', 'purchasePrice', 'sellingPrice', 'mrp', 'minimumStock'];

/** "tab" -> "Tablet", "ACTIVE" -> "Active"; unknown values are kept so validation reports them. */
const matchEnum = (value, allowed, aliases = {}) => {
  const v = str(value).trim();
  if (!v) return undefined;
  const lower = v.toLowerCase();
  return allowed.find((a) => a.toLowerCase() === lower) || aliases[lower] || v;
};

/**
 * "₹1,250.00", "Rs. 1,25,000", "12%" -> plain numbers. When both "," and "." appear, the later one is
 * the decimal point ("1.250,00" from a European-locale Excel is 1250); a lone comma followed by one
 * or two digits is a decimal comma ("12,5"), otherwise commas are thousands separators.
 */
const plainNumber = (s) => {
  let v = s.replace(/^(rs\.?|inr)\s*/i, '').replace(/[₹%\s]/g, '');
  const dot = v.lastIndexOf('.');
  const comma = v.lastIndexOf(',');
  if (dot >= 0 && comma >= 0) v = comma > dot ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  else if (comma >= 0) v = /^\d+,\d{1,2}$/.test(v) ? v.replace(',', '.') : v.replace(/,/g, '');
  return v;
};

/** Spreadsheet cell values -> createMedicine input: trims, cleans numbers, matches enums. */
const normalizeImportRow = (raw) => {
  const out = {};
  for (const key of EDITABLE_FIELDS) {
    const v = raw[key];
    if (v === undefined || v === null) continue;
    out[key] = typeof v === 'string' ? v.trim() : v;
  }
  for (const key of NUMERIC_FIELDS) {
    if (typeof out[key] === 'string') out[key] = plainNumber(out[key]);
    // Excel can store 32.8 as 32.799999999999997: keep prices and GST to the paisa.
    if (key !== 'minimumStock' && /^\d+\.\d{3,}$/.test(String(out[key] ?? ''))) {
      out[key] = String(Math.round(Number(out[key]) * 100) / 100);
    }
  }
  out.medicineType = matchEnum(out.medicineType, MEDICINE_TYPES, TYPE_ALIASES);
  out.unit = matchEnum(out.unit, UNITS, UNIT_ALIASES);
  out.status = matchEnum(out.status, STATUSES);
  return out;
};

const medicineKey = (name, strength, manufacturer) =>
  [name, strength, manufacturer].map((x) => str(x).trim().toLowerCase()).join('|');

// POST /api/v1/medicines/bulk   body: { rows: [{ rowNumber, medicineName, ... }], dryRun, fileName }
// dryRun (default) only checks the rows; dryRun: false adds the ready ones.
// Rows already in the catalogue (same name + strength + manufacturer) are skipped, never changed,
// so uploading the same file twice is safe.
const bulkImportMedicines = async (req, res, next) => {
  try {
    const body = req.body || {};
    const rows = body.rows;
    if (!Array.isArray(rows) || rows.length === 0) {
      return sendError(res, 'No rows to import', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      return sendError(res, `Send at most ${MAX_IMPORT_ROWS} rows per request`, null, HTTP_STATUS.BAD_REQUEST);
    }
    const dryRun = body.dryRun !== false;

    const existing = await Medicine.find({}).select('medicineId medicineName strength manufacturer').lean();
    const existingIds = new Map(existing.map((m) => [medicineKey(m.medicineName, m.strength, m.manufacturer), m.medicineId]));

    // Category names: reuse the catalogue's spelling ("antibiotics" -> "Antibiotics").
    const knownCategories = new Map();
    const [categoryDocs, usedCategories, supplierDocs] = await Promise.all([
      MedicineCategory.find({}).select('name').lean(),
      Medicine.distinct('category'),
      Supplier.find({}).select('_id supplierName').lean(),
    ]);
    const supplierByName = new Map(
      supplierDocs.map((s) => [str(s.supplierName).trim().toLowerCase(), s])
    );
    for (const name of [...categoryDocs.map((c) => c.name), ...usedCategories]) {
      const k = str(name).trim().toLowerCase();
      if (k && !knownCategories.has(k)) knownCategories.set(k, str(name).trim());
    }
    const newCategories = new Map();

    const seen = new Map(); // medicine key -> row number, for repeats inside the upload
    const results = [];
    rows.forEach((raw, i) => {
      const rowNumber = Number.isInteger(raw?.rowNumber) ? raw.rowNumber : i + 1;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        results.push({ rowNumber, status: 'error', message: 'Row could not be read' });
        return;
      }
      const { error, data } = prepareMedicine(normalizeImportRow(raw));
      const label = { medicineName: str(raw.medicineName).trim(), strength: str(raw.strength).trim() };
      if (error) {
        results.push({ rowNumber, ...label, status: 'error', message: error });
        return;
      }
      const key = medicineKey(data.medicineName, data.strength, data.manufacturer);
      if (existingIds.has(key)) {
        const medicineId = existingIds.get(key);
        results.push({ rowNumber, ...label, status: 'exists', medicineId, message: `Already in the catalogue (${medicineId}), skipped` });
        return;
      }
      if (seen.has(key)) {
        results.push({ rowNumber, ...label, status: 'error', message: `Same medicine as row ${seen.get(key)}` });
        return;
      }
      seen.set(key, rowNumber);
      const ck = data.category.toLowerCase();
      if (knownCategories.has(ck)) data.category = knownCategories.get(ck);
      else {
        if (!newCategories.has(ck)) newCategories.set(ck, data.category);
        data.category = newCategories.get(ck);
      }
      if (data.supplierName) {
        const matchedSup = supplierByName.get(data.supplierName.toLowerCase());
        if (matchedSup) {
          data.supplierId = matchedSup._id;
          data.supplierName = matchedSup.supplierName;
        }
      }
      results.push({ rowNumber, status: 'ready', data });
    });

    if (!dryRun) {
      for (const name of newCategories.values()) {
        try {
          await MedicineCategory.create({ name });
        } catch (err) {
          if (err.code !== 11000) throw err;
        }
      }
      for (const r of results) {
        if (r.status !== 'ready') continue;
        try {
          const medicineId = await generateMedicineId();
          await Medicine.create({ medicineId, ...r.data, createdBy: req.user.id });
          r.status = 'created';
          r.medicineId = medicineId;
        } catch (err) {
          if (err.code === 11000) {
            r.status = 'exists';
            r.message = 'Already in the catalogue (added meanwhile), skipped';
          } else {
            console.error('[Medicines] Import row failed:', err.message);
            r.status = 'error';
            r.message = err.name === 'ValidationError' ? err.message : 'Could not be saved';
          }
        }
      }
      const created = results.filter((r) => r.status === 'created');
      if (created.length) {
        await AuditLog.create({
          action: 'Medicines Imported',
          performedBy: req.user.id,
          details: {
            fileName: str(body.fileName).slice(0, 200),
            count: created.length,
            firstId: created[0].medicineId,
            lastId: created[created.length - 1].medicineId,
            newCategories: [...newCategories.values()],
          },
        });
      }
    }

    const count = (st) => results.filter((r) => r.status === st).length;
    const summary = {
      total: rows.length,
      ready: count('ready'),
      created: count('created'),
      exists: count('exists'),
      errors: count('error'),
      newCategories: [...newCategories.values()],
    };
    return sendSuccess(
      res,
      dryRun ? 'Import checked' : `${summary.created} medicine(s) added to the catalogue`,
      { dryRun, summary, rows: results }
    );
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/medicines/:id
const updateMedicine = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Medicine catalog record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const updateFields = pickFields(req.body, EDITABLE_FIELDS);

    const medicine = await Medicine.findById(id);
    if (!medicine) {
      return sendError(res, 'Medicine catalog record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Empty strings for numeric fields mean "unchanged".
    ['gst', 'purchasePrice', 'sellingPrice', 'mrp', 'minimumStock'].forEach((k) => {
      if (updateFields[k] === '' || updateFields[k] === null) delete updateFields[k];
    });

    const { error: validationError, values } = validateMedicineFields(updateFields);
    if (validationError) {
      return sendError(res, validationError, null, HTTP_STATUS.BAD_REQUEST);
    }
    Object.assign(updateFields, values);

    for (const k of STRING_FIELDS) {
      if (updateFields[k] !== undefined) updateFields[k] = str(updateFields[k]).trim();
    }
    for (const k of ['medicineName', 'category']) {
      if (updateFields[k] !== undefined && !updateFields[k]) {
        return sendError(res, `${k === 'medicineName' ? 'Medicine Name' : 'Category'} cannot be empty`, null, HTTP_STATUS.BAD_REQUEST);
      }
    }

    // Validate price relationship against the merged (new + existing) values.
    const mergedSelling = updateFields.sellingPrice !== undefined ? updateFields.sellingPrice : medicine.sellingPrice;
    const mergedMrp = updateFields.mrp !== undefined ? updateFields.mrp : medicine.mrp;
    if (mergedMrp < mergedSelling) {
      return sendError(res, 'MRP cannot be less than Selling Price', null, HTTP_STATUS.BAD_REQUEST);
    }

    // Uniqueness (medicineName + strength + manufacturer) when any of them changes.
    if (['medicineName', 'strength', 'manufacturer'].some((k) => updateFields[k] !== undefined)) {
      const mName = updateFields.medicineName !== undefined ? updateFields.medicineName : medicine.medicineName;
      const mStrength = updateFields.strength !== undefined ? updateFields.strength : medicine.strength;
      const mManufacturer = updateFields.manufacturer !== undefined ? updateFields.manufacturer : medicine.manufacturer;
      const duplicate = await Medicine.findOne({
        _id: { $ne: medicine._id },
        medicineName: exactRegex(mName),
        strength: exactRegex(mStrength),
        manufacturer: exactRegex(mManufacturer),
      });
      if (duplicate) {
        return sendError(
          res,
          `Duplicate Medicine Warning: A medicine named "${mName}" (${mStrength}) by ${mManufacturer} is already cataloged (ID: ${duplicate.medicineId}).`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
    }

    if (updateFields.supplierId !== undefined || updateFields.supplierName !== undefined) {
      const supplierResolved = await resolveSupplierFields({
        supplierId: updateFields.supplierId,
        supplierName: updateFields.supplierName,
      });
      if (supplierResolved.error) {
        return sendError(res, supplierResolved.error, null, HTTP_STATUS.BAD_REQUEST);
      }
      updateFields.supplierId = supplierResolved.supplierId;
      updateFields.supplierName = supplierResolved.supplierName;
    }

    Object.assign(medicine, updateFields);
    medicine.updatedBy = req.user.id;
    await medicine.save();
    await medicine.populate('supplierId', 'supplierId supplierName companyName status');

    await AuditLog.create({
      action: 'Medicine Updated',
      performedBy: req.user.id,
      details: { medicineId: medicine.medicineId, changedFields: Object.keys(updateFields) },
    });

    return sendSuccess(res, 'Medicine catalog updated successfully', medicine);
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/medicines/:id
const deleteMedicine = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Medicine catalog record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const medicine = await Medicine.findById(id);
    if (!medicine) {
      return sendError(res, 'Medicine catalog record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Medicines with stock batches, sales or purchase history cannot be hard-deleted;
    // they must be deactivated (status: Inactive) to keep bills/inventory consistent.
    const [inventoryCount, billItemCount, purchaseItemCount] = await Promise.all([
      Inventory.countDocuments({ medicineId: medicine._id }),
      BillItem.countDocuments({ medicineId: medicine._id }),
      PurchaseItem.countDocuments({ medicineId: medicine._id }),
    ]);
    if (inventoryCount || billItemCount || purchaseItemCount) {
      return sendError(
        res,
        `Cannot delete ${medicine.medicineName}: it is referenced by ${inventoryCount} inventory batch(es), ${billItemCount} bill item(s) and ${purchaseItemCount} purchase item(s). Set its status to Inactive instead.`,
        { inventory: inventoryCount, billItems: billItemCount, purchaseItems: purchaseItemCount },
        HTTP_STATUS.BAD_REQUEST
      );
    }

    await Medicine.findByIdAndDelete(id);

    await AuditLog.create({
      action: 'Medicine Deleted',
      performedBy: req.user.id,
      details: { deletedMedicineId: medicine.medicineId, deletedName: medicine.medicineName },
    });

    return sendSuccess(res, 'Medicine removed from catalog successfully');
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/medicine-categories
const getCategories = async (req, res, next) => {
  try {
    const categories = await MedicineCategory.find({ status: 'Active' }).sort({ name: 1 });
    return sendSuccess(res, 'Medicine categories retrieved', categories);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/medicine-categories
const createCategory = async (req, res, next) => {
  try {
    const { description } = req.body;
    const name = str(req.body.name).trim();
    if (!name) {
      return sendError(res, 'Category name is required', null, HTTP_STATUS.BAD_REQUEST);
    }

    const existing = await MedicineCategory.findOne({ name: exactRegex(name) });
    if (existing) {
      return sendError(res, 'Category already exists', null, HTTP_STATUS.CONFLICT);
    }

    const newCategory = await MedicineCategory.create({
      name,
      description: str(description).trim(),
    });

    await AuditLog.create({
      action: 'Category Created',
      performedBy: req.user.id,
      details: { categoryName: newCategory.name },
    });

    return sendSuccess(res, 'Category created successfully', newCategory, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/medicines/lookup?q=
// Prescribing lookup for doctors: active catalogue medicines matching the text, with whether the
// pharmacy has them in stock. Deliberately no prices or supplier data.
const lookupMedicines = async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 60);
    if (!q) return sendSuccess(res, 'Medicine lookup', []);

    const rx = safeRegex(q);
    const candidates = await Medicine.find({
      status: 'Active',
      $or: [{ medicineName: rx }, { genericName: rx }, { brandName: rx }],
    })
      .select('medicineId medicineName genericName brandName strength medicineType unit')
      .limit(40)
      .lean();
    if (!candidates.length) return sendSuccess(res, 'Medicine lookup', []);

    // Sellable stock = non-expired batches with units left.
    const stock = await Inventory.aggregate([
      { $match: { medicineId: { $in: candidates.map((m) => m._id) }, availableQuantity: { $gt: 0 }, expiryDate: { $gt: new Date() } } },
      { $group: { _id: '$medicineId', units: { $sum: '$availableQuantity' } } },
    ]);
    const unitsById = new Map(stock.map((s) => [String(s._id), s.units]));

    // Names that start with the typed text first, then in-stock, then alphabetical.
    const startsWith = new RegExp(`^${escapeRegex(q)}`, 'i');
    const ranked = candidates
      .map((m) => ({ ...m, inStock: (unitsById.get(String(m._id)) || 0) > 0 }))
      .sort((a, b) =>
        Number(startsWith.test(b.medicineName)) - Number(startsWith.test(a.medicineName)) ||
        Number(b.inStock) - Number(a.inStock) ||
        a.medicineName.localeCompare(b.medicineName)
      )
      .slice(0, 12);

    return sendSuccess(res, 'Medicine lookup', ranked);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  lookupMedicines,
  getMedicineSuppliers,
  getMedicines,
  getMedicineById,
  createMedicine,
  bulkImportMedicines,
  updateMedicine,
  deleteMedicine,
  getCategories,
  createCategory,
};
