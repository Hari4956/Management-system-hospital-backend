const mongoose = require('mongoose');
const Inventory = require('../models/Inventory');
const StockMovement = require('../models/StockMovement');
const Medicine = require('../models/Medicine');
const AuditLog = require('../models/AuditLog');
const { escapeRegex, safeRegex } = require('../utils/escapeRegex');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const MOVEMENT_TYPES = StockMovement.schema.path('movementType').enumValues;
// Movement types that make sense for a stock-out (inbound 'Purchase' is not allowed)
const STOCK_OUT_TYPES = MOVEMENT_TYPES.filter((t) => t !== 'Purchase');
const INVENTORY_SORT_FIELDS = [
  'expiryDate',
  'createdAt',
  'updatedAt',
  'batchNumber',
  'availableQuantity',
  'quantity',
  'sellingPrice',
  'purchasePrice',
  'status',
  'rackNumber',
];

const isObjectId = (v) => typeof v !== 'object' && /^[a-f\d]{24}$/i.test(String(v)) && mongoose.Types.ObjectId.isValid(String(v));
const isBlank = (v) => v === undefined || v === null || v === '';
const toNumber = (v) => {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || v.trim() === '') return NaN;
  return Number(v);
};
const toDate = (v) => {
  if (isBlank(v) || typeof v === 'object') return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const { calculateBatchStatus, refreshAllBatchStatuses } = require('../utils/batchStatus');

const safeAudit = async (entry) => {
  try {
    await AuditLog.create(entry);
  } catch (e) {
    console.error('[Inventory] Audit log write failed:', e.message);
  }
};

// Batch status is computed in one shared place (utils/batchStatus) so every module agrees.

// GET /api/v1/inventory
const getInventory = async (req, res, next) => {
  try {
    const { search, medicineId, category, expiryStatus, lowStock, page = 1, limit = 10, sortBy = 'expiryDate', sortOrder = 'asc' } = req.query;

    const and = [];

    if (medicineId && String(medicineId) !== 'all') {
      if (!isObjectId(medicineId)) {
        return sendError(res, 'Invalid medicineId filter', null, HTTP_STATUS.BAD_REQUEST);
      }
      and.push({ medicineId: String(medicineId) });
    }

    if (category && String(category) !== 'all') {
      const meds = await Medicine.find({ category: String(category) }).select('_id').lean();
      and.push({ medicineId: { $in: meds.map((m) => m._id) } });
    }

    // Status filters rely on the stored status: bring every batch up to date first.
    if ((expiryStatus && String(expiryStatus) !== 'all') || String(lowStock) === 'true') {
      await refreshAllBatchStatuses();
    }

    if (expiryStatus && String(expiryStatus) !== 'all') {
      and.push({ status: String(expiryStatus) });
    }

    if (String(lowStock) === 'true') {
      and.push({ status: { $in: ['Low Stock', 'Out of Stock'] } });
    }

    const s = search ? String(search).trim() : '';
    if (s) {
      const rx = safeRegex(s);
      const meds = await Medicine.find({ $or: [{ medicineName: rx }, { medicineId: rx }, { genericName: rx }] })
        .select('_id')
        .limit(1000)
        .lean();
      and.push({
        $or: [{ batchNumber: rx }, { rackNumber: rx }, { medicineId: { $in: meds.map((m) => m._id) } }],
      });
    }

    const query = and.length ? { $and: and } : {};

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const sortField = INVENTORY_SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'expiryDate';
    const sortOption = { [sortField]: String(sortOrder) === 'desc' ? -1 : 1 };

    const [inventoryItems, total] = await Promise.all([
      Inventory.find(query)
        .populate('medicineId', 'medicineId medicineName genericName category unit minimumStock')
        .populate('createdBy updatedBy', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Inventory.countDocuments(query),
    ]);

    // Refresh derived statuses (status-only update, never touches quantities)
    for (const item of inventoryItems) {
      if (!item.medicineId) continue;
      const calculated = calculateBatchStatus(item.expiryDate, item.availableQuantity, item.medicineId.minimumStock ?? 50);
      if (item.status !== calculated) {
        item.status = calculated;
        Inventory.updateOne({ _id: item._id }, { $set: { status: calculated } }).catch(() => {});
      }
    }

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Inventory batches retrieved successfully', inventoryItems, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/inventory/:id
const getInventoryById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Inventory batch record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const inventoryItem = await Inventory.findById(id)
      .populate('medicineId')
      .populate('createdBy updatedBy', 'name email');

    if (!inventoryItem) {
      return sendError(res, 'Inventory batch record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const movements = await StockMovement.find({ inventoryId: id })
      .populate('performedBy', 'name email')
      .sort({ createdAt: -1 });

    return sendSuccess(res, 'Inventory batch record fetched', {
      inventory: inventoryItem,
      movements,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/inventory/stock-in
const stockIn = async (req, res, next) => {
  try {
    const {
      medicineId,
      batchNumber: rawBatch,
      manufacturingDate,
      expiryDate,
      purchasePrice,
      sellingPrice,
      quantity,
      rackNumber,
      storageLocation,
      remarks,
    } = req.body || {};

    const batchNumber =
      typeof rawBatch === 'string' || typeof rawBatch === 'number' ? String(rawBatch).trim() : '';

    if (!medicineId || !batchNumber || isBlank(expiryDate) || isBlank(purchasePrice) || isBlank(sellingPrice) || isBlank(quantity)) {
      return sendError(
        res,
        'Medicine, Batch Number, Expiry Date, Purchase Price, Selling Price, and Quantity are required',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }
    if (!isObjectId(medicineId)) {
      return sendError(res, 'Invalid medicineId', null, HTTP_STATUS.BAD_REQUEST);
    }

    const qtyNum = toNumber(quantity);
    if (!Number.isInteger(qtyNum) || qtyNum <= 0) {
      return sendError(res, 'Quantity must be a positive whole number', null, HTTP_STATUS.BAD_REQUEST);
    }
    const pPrice = toNumber(purchasePrice);
    const sPrice = toNumber(sellingPrice);
    if (!Number.isFinite(pPrice) || pPrice <= 0 || !Number.isFinite(sPrice) || sPrice <= 0) {
      return sendError(res, 'Purchase and selling prices must be numbers greater than 0', null, HTTP_STATUS.BAD_REQUEST);
    }

    const expDateObj = toDate(expiryDate);
    if (!expDateObj) {
      return sendError(res, 'Invalid expiry date', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (expDateObj <= new Date()) {
      return sendError(res, 'Cannot stock in an already expired batch', null, HTTP_STATUS.BAD_REQUEST);
    }
    const mfgDateObj = isBlank(manufacturingDate) ? null : toDate(manufacturingDate);
    if (!isBlank(manufacturingDate) && !mfgDateObj) {
      return sendError(res, 'Invalid manufacturing date', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (mfgDateObj && expDateObj <= mfgDateObj) {
      return sendError(res, 'Expiry date must be after manufacturing date', null, HTTP_STATUS.BAD_REQUEST);
    }

    const medicine = await Medicine.findById(medicineId);
    if (!medicine) {
      return sendError(res, 'Selected Medicine Master record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    // Selling above the printed MRP is not allowed.
    if (Number(medicine.mrp) > 0 && sPrice > Number(medicine.mrp)) {
      return sendError(
        res,
        `Selling price ₹${round2(sPrice)} is above the MRP of ₹${round2(medicine.mrp)} for ${medicine.medicineName}`,
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // Duplicate Check: Same medicine and same batch Number (exact, case-insensitive)
    const existingBatch = await Inventory.findOne({
      medicineId,
      batchNumber: new RegExp(`^${escapeRegex(batchNumber)}$`, 'i'),
    }).select('_id');

    if (existingBatch) {
      return sendError(
        res,
        `Duplicate Batch Warning: Batch "${batchNumber}" is already registered for ${medicine.medicineName}. Use Stock Adjustment to update quantity.`,
        null,
        HTTP_STATUS.CONFLICT
      );
    }

    const initialStatus = calculateBatchStatus(expDateObj, qtyNum, medicine.minimumStock ?? 50);

    const newInventory = await Inventory.create({
      medicineId,
      batchNumber,
      manufacturingDate: mfgDateObj,
      expiryDate: expDateObj,
      purchasePrice: round2(pPrice),
      sellingPrice: round2(sPrice),
      quantity: qtyNum,
      availableQuantity: qtyNum,
      rackNumber: isBlank(rackNumber) ? 'Rack A1' : String(rackNumber).trim(),
      storageLocation: isBlank(storageLocation) ? 'Main Pharmacy Store' : String(storageLocation).trim(),
      status: initialStatus,
      createdBy: req.user.id,
    });

    try {
      await StockMovement.create({
        inventoryId: newInventory._id,
        medicineId,
        movementType: 'Purchase',
        quantity: qtyNum,
        referenceType: 'Stock In',
        remarks: isBlank(remarks) ? 'Initial Batch Stock In' : String(remarks),
        performedBy: req.user.id,
      });
    } catch (err) {
      await Inventory.deleteOne({ _id: newInventory._id }).catch(() => {});
      throw err;
    }

    await safeAudit({
      action: 'Stock Added',
      performedBy: req.user.id,
      details: {
        medicineName: medicine.medicineName,
        batchNumber: newInventory.batchNumber,
        addedQuantity: qtyNum,
      },
    });

    const belowCost = sPrice < pPrice;
    return sendSuccess(
      res,
      belowCost
        ? `Stock In recorded. Note: selling price ₹${round2(sPrice)} is below the purchase price ₹${round2(pPrice)} (sold at a loss).`
        : 'Stock In recorded successfully',
      newInventory,
      HTTP_STATUS.CREATED
    );
  } catch (error) {
    if (error && error.code === 11000) {
      return sendError(res, 'Duplicate Batch Warning: this batch is already registered for the medicine', null, HTTP_STATUS.CONFLICT);
    }
    next(error);
  }
};

// POST /api/v1/inventory/stock-out (FEFO First Expiry First Out)
const stockOut = async (req, res, next) => {
  const deducted = []; // { inventoryId, qty }
  let committed = false;
  try {
    const { medicineId, quantity, remarks } = req.body || {};
    const movementType = isBlank((req.body || {}).movementType) ? 'Sale' : String(req.body.movementType);

    if (!medicineId || isBlank(quantity)) {
      return sendError(res, 'Medicine and Stock Out Quantity are required', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!isObjectId(medicineId)) {
      return sendError(res, 'Invalid medicineId', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!STOCK_OUT_TYPES.includes(movementType)) {
      return sendError(res, `Invalid movement type. Allowed: ${STOCK_OUT_TYPES.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const requestedQty = toNumber(quantity);
    if (!Number.isInteger(requestedQty) || requestedQty <= 0) {
      return sendError(res, 'Stock Out Quantity must be a positive whole number', null, HTTP_STATUS.BAD_REQUEST);
    }

    const medicine = await Medicine.findById(medicineId);
    if (!medicine) {
      return sendError(res, 'Selected Medicine Master record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    // Inactive (withdrawn/recalled) medicines can be written off but not sold.
    if (movementType === 'Sale' && medicine.status && medicine.status !== 'Active') {
      return sendError(res, `${medicine.medicineName} is inactive (withdrawn/recalled) and cannot be sold`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const now = new Date();

    // FEFO: non-expired batches sorted by earliest expiry
    const availableBatches = await Inventory.find({
      medicineId,
      availableQuantity: { $gt: 0 },
      expiryDate: { $gt: now },
    })
      .sort({ expiryDate: 1, createdAt: 1 })
      .lean();

    const totalAvailable = availableBatches.reduce((acc, b) => acc + b.availableQuantity, 0);

    if (totalAvailable < requestedQty) {
      return sendError(
        res,
        `Insufficient stock for ${medicine.medicineName}: requested ${requestedQty}, available ${totalAvailable}`,
        { medicineId: medicine._id, medicineName: medicine.medicineName, requested: requestedQty, available: totalAvailable },
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // Plan allocations
    const plan = [];
    let need = requestedQty;
    for (const batch of availableBatches) {
      if (need <= 0) break;
      const take = Math.min(batch.availableQuantity, need);
      plan.push({ batch, take });
      need -= take;
    }

    // Atomic guarded decrements; roll back on any failure
    const affectedBatches = [];
    for (const { batch, take } of plan) {
      const upd = await Inventory.findOneAndUpdate(
        { _id: batch._id, availableQuantity: { $gte: take }, expiryDate: { $gt: now } },
        { $inc: { availableQuantity: -take }, $set: { updatedBy: req.user.id } },
        { new: true }
      );
      if (!upd) {
        for (const d of deducted) {
          await Inventory.updateOne({ _id: d.inventoryId }, { $inc: { availableQuantity: d.qty } });
        }
        deducted.length = 0;
        return sendError(
          res,
          `Stock for batch ${batch.batchNumber} changed during the operation. Please retry.`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
      deducted.push({ inventoryId: upd._id, qty: take, doc: upd });
      affectedBatches.push({ batchNumber: upd.batchNumber, deducted: take });
    }

    await StockMovement.insertMany(
      plan.map(({ batch, take }) => ({
        inventoryId: batch._id,
        medicineId,
        movementType,
        quantity: -take,
        referenceType: 'Stock Out',
        remarks: isBlank(remarks)
          ? `FEFO Stock Out (${take} units from batch ${batch.batchNumber})`
          : String(remarks),
        performedBy: req.user.id,
      }))
    );
    committed = true;

    // Refresh statuses of touched batches
    for (const d of deducted) {
      const status = calculateBatchStatus(d.doc.expiryDate, d.doc.availableQuantity, medicine.minimumStock ?? 50);
      await Inventory.updateOne({ _id: d.inventoryId }, { $set: { status } }).catch(() => {});
    }

    await safeAudit({
      action: 'Stock Removed',
      performedBy: req.user.id,
      details: {
        medicineName: medicine.medicineName,
        totalDeducted: requestedQty,
        movementType,
        batches: affectedBatches,
      },
    });

    return sendSuccess(res, 'Stock Out completed using FEFO logic', {
      totalDeducted: requestedQty,
      affectedBatches,
    });
  } catch (error) {
    if (!committed) {
      for (const d of deducted) {
        try {
          await Inventory.updateOne({ _id: d.inventoryId }, { $inc: { availableQuantity: d.qty } });
        } catch (e) {
          console.error(`[Inventory] CRITICAL: stock-out rollback failed for batch ${d.inventoryId}:`, e.message);
        }
      }
    }
    next(error);
  }
};

// POST /api/v1/inventory/adjustment
const stockAdjustment = async (req, res, next) => {
  try {
    const { inventoryId, adjustmentType, newAvailableQuantity, remarks } = req.body || {};

    if (!inventoryId || isBlank(newAvailableQuantity) || isBlank(adjustmentType)) {
      return sendError(
        res,
        'Inventory Batch ID, Adjustment Type, and New Quantity are required',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }
    if (!isObjectId(inventoryId)) {
      return sendError(res, 'Inventory batch record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const adjType = String(adjustmentType).trim().slice(0, 60);

    const newQtyNum = toNumber(newAvailableQuantity);
    if (!Number.isInteger(newQtyNum) || newQtyNum < 0) {
      return sendError(res, 'New Quantity must be a whole number and cannot be negative', null, HTTP_STATUS.BAD_REQUEST);
    }

    const batch = await Inventory.findById(inventoryId).populate('medicineId');
    if (!batch) {
      return sendError(res, 'Inventory batch record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const oldQty = batch.availableQuantity;
    const diffQty = newQtyNum - oldQty;

    let mType = 'Manual Adjustment';
    if (adjType === 'Damaged') mType = 'Damaged';
    if (adjType === 'Expired') mType = 'Expired';

    if ((mType === 'Damaged' || mType === 'Expired') && diffQty > 0) {
      return sendError(res, `A "${adjType}" adjustment can only reduce stock`, null, HTTP_STATUS.BAD_REQUEST);
    }
    if (diffQty === 0) {
      return sendSuccess(res, 'No change: new quantity equals current available quantity', batch);
    }

    const newStatus = calculateBatchStatus(batch.expiryDate, newQtyNum, batch.medicineId?.minimumStock ?? 50);

    // Compare-and-set: only apply if nobody changed the quantity since we read it
    const updated = await Inventory.findOneAndUpdate(
      { _id: batch._id, availableQuantity: oldQty },
      {
        $set: { availableQuantity: newQtyNum, status: newStatus, updatedBy: req.user.id },
        $max: { quantity: newQtyNum },
      },
      { new: true }
    ).populate('medicineId');

    if (!updated) {
      return sendError(
        res,
        'Stock for this batch changed while adjusting. Please refresh and retry.',
        null,
        HTTP_STATUS.CONFLICT
      );
    }

    const medicineRef = batch.medicineId?._id || batch.medicineId;
    try {
      await StockMovement.create({
        inventoryId: batch._id,
        medicineId: medicineRef,
        movementType: mType,
        quantity: diffQty,
        referenceType: 'Stock Adjustment',
        remarks: isBlank(remarks)
          ? `Manual Adjustment (${adjType}): Changed from ${oldQty} to ${newQtyNum}`
          : String(remarks),
        performedBy: req.user.id,
      });
    } catch (err) {
      await Inventory.updateOne(
        { _id: batch._id, availableQuantity: newQtyNum },
        { $set: { availableQuantity: oldQty, status: batch.status } }
      ).catch(() => {});
      throw err;
    }

    await safeAudit({
      action: 'Stock Adjusted',
      performedBy: req.user.id,
      details: {
        batchNumber: batch.batchNumber,
        medicineName: batch.medicineId?.medicineName,
        adjustmentType: adjType,
        qtyDifference: diffQty,
      },
    });

    return sendSuccess(res, 'Stock adjustment completed', updated);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/inventory/expiry
const getExpiryReport = async (req, res, next) => {
  try {
    const today = new Date();
    const thirtyDaysLater = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000);

    const [expiredItems, expiringItems] = await Promise.all([
      Inventory.find({ expiryDate: { $lte: today } }).populate('medicineId'),
      Inventory.find({ expiryDate: { $gt: today, $lte: thirtyDaysLater } }).populate('medicineId'),
    ]);

    return sendSuccess(res, 'Expiry report generated', {
      expiredCount: expiredItems.length,
      expiringIn30DaysCount: expiringItems.length,
      expiredItems,
      expiringItems,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/inventory/low-stock
const getLowStockReport = async (req, res, next) => {
  try {
    await refreshAllBatchStatuses();
    const lowStockBatches = await Inventory.find({
      status: { $in: ['Low Stock', 'Out of Stock'] },
    }).populate('medicineId');

    return sendSuccess(res, 'Low stock report generated', lowStockBatches);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/inventory/history
const getStockHistory = async (req, res, next) => {
  try {
    const { inventoryId, medicineId, page = 1, limit = 20 } = req.query;

    const query = {};
    if (inventoryId) {
      if (!isObjectId(inventoryId)) return sendError(res, 'Invalid inventoryId filter', null, HTTP_STATUS.BAD_REQUEST);
      query.inventoryId = String(inventoryId);
    }
    if (medicineId) {
      if (!isObjectId(medicineId)) return sendError(res, 'Invalid medicineId filter', null, HTTP_STATUS.BAD_REQUEST);
      query.medicineId = String(medicineId);
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [history, total] = await Promise.all([
      StockMovement.find(query)
        .populate('medicineId', 'medicineName medicineId')
        .populate('inventoryId', 'batchNumber expiryDate')
        .populate('performedBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum),
      StockMovement.countDocuments(query),
    ]);

    return sendSuccess(res, 'Stock movement history fetched', history, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum) || 1,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getInventory,
  getInventoryById,
  stockIn,
  stockOut,
  stockAdjustment,
  getExpiryReport,
  getLowStockReport,
  getStockHistory,
};
