const getHospitalProfile = require('../utils/hospitalProfile');
const mongoose = require('mongoose');
const Purchase = require('../models/Purchase');
const PurchaseItem = require('../models/PurchaseItem');
const Supplier = require('../models/Supplier');
const Medicine = require('../models/Medicine');
const Inventory = require('../models/Inventory');
const StockMovement = require('../models/StockMovement');
const AuditLog = require('../models/AuditLog');
const generatePurchaseNumber = require('../utils/purchaseNumberGenerator');
const { escapeRegex, safeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { notify } = require('../utils/notificationService');
const { calculateBatchStatus, refreshBatchStatus } = require('../utils/batchStatus');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const PAYMENT_METHODS = Purchase.schema.path('paymentMethod').enumValues;
const PURCHASE_SORT_FIELDS = [
  'createdAt',
  'updatedAt',
  'purchaseNumber',
  'invoiceNumber',
  'invoiceDate',
  'purchaseDate',
  'grandTotal',
  'netAmount',
  'paidAmount',
  'balanceAmount',
  'status',
  'paymentStatus',
];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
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
const sameDay = (a, b) => new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
const exactCI = (value) => new RegExp(`^${escapeRegex(value)}$`, 'i');

const safeAudit = async (entry) => {
  try {
    await AuditLog.create(entry);
  } catch (e) {
    console.error('[Purchases] Audit log write failed:', e.message);
  }
};

/** Atomic guarded removal of units from a batch (both received and available). */
const removeFromBatch = async (inventoryId, qty) => {
  const doc = await Inventory.findOneAndUpdate(
    { _id: inventoryId, availableQuantity: { $gte: qty }, quantity: { $gte: qty } },
    { $inc: { availableQuantity: -qty, quantity: -qty } },
    { new: true }
  );
  if (doc) await refreshBatchStatus(inventoryId);
  return doc;
};

const addBackToBatch = async (inventoryId, qty) => {
  try {
    await Inventory.updateOne({ _id: inventoryId }, { $inc: { availableQuantity: qty, quantity: qty } });
    await refreshBatchStatus(inventoryId);
  } catch (e) {
    console.error(`[Purchases] CRITICAL: failed to restore ${qty} units on batch ${inventoryId}:`, e.message);
  }
};

/** Resolve the inventory batch a purchase line was posted to. */
const resolveBatchId = async (pItem) => {
  if (pItem.inventoryId) return pItem.inventoryId;
  const batch = await Inventory.findOne({
    medicineId: pItem.medicineId,
    batchNumber: exactCI(pItem.batchNumber),
  }).select('_id');
  return batch ? batch._id : null;
};

/** Recompute netAmount / balanceAmount / paymentStatus with compare-and-set. */
const recalcPurchaseTotals = async (purchaseId) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const p = await Purchase.findById(purchaseId).lean();
    if (!p) return null;
    const net = round2(Math.max(0, (p.grandTotal || 0) - (p.returnAmount || 0)));
    const paid = round2(p.paidAmount || 0);
    const balance = round2(Math.max(0, net - paid));
    let paymentStatus = 'Pending';
    if (balance <= 0) paymentStatus = 'Paid';
    else if (paid > 0) paymentStatus = 'Partially Paid';

    const updated = await Purchase.findOneAndUpdate(
      { _id: purchaseId, paidAmount: p.paidAmount ?? null, returnAmount: p.returnAmount ?? null },
      {
        $set: {
          returnAmount: p.returnAmount || 0,
          netAmount: net,
          paidAmount: paid,
          balanceAmount: balance,
          paymentStatus,
        },
      },
      { new: true }
    );
    if (updated) return updated;
  }
  return Purchase.findById(purchaseId);
};

// ---------------------------------------------------------------------------
// GET /api/v1/purchases
// ---------------------------------------------------------------------------
const getPurchases = async (req, res, next) => {
  try {
    const { search, supplierId, paymentStatus, status, page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const query = {};

    if (supplierId && String(supplierId) !== 'all') {
      if (!isObjectId(supplierId)) {
        return sendError(res, 'Invalid supplierId filter', null, HTTP_STATUS.BAD_REQUEST);
      }
      query.supplierId = String(supplierId);
    }

    if (paymentStatus && String(paymentStatus) !== 'all') {
      query.paymentStatus = String(paymentStatus);
    }

    if (status && String(status) !== 'all') {
      query.status = String(status);
    }

    const s = search ? String(search).trim() : '';
    if (s) {
      const rx = safeRegex(s);
      const suppliers = await Supplier.find({
        $or: [{ supplierName: rx }, { companyName: rx }, { supplierId: rx }],
      })
        .select('_id')
        .limit(500)
        .lean();
      query.$or = [
        { purchaseNumber: rx },
        { invoiceNumber: rx },
        { supplierId: { $in: suppliers.map((x) => x._id) } },
      ];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const sortField = PURCHASE_SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'createdAt';
    const sortOption = { [sortField]: String(sortOrder) === 'asc' ? 1 : -1 };

    const [purchases, total] = await Promise.all([
      Purchase.find(query)
        .populate('supplierId', 'supplierId supplierName companyName phone gstNumber')
        .populate('createdBy approvedBy', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Purchase.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Purchases retrieved successfully', purchases, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/purchases/:id
const getPurchaseById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const purchase = await Purchase.findById(id)
      .populate('supplierId')
      .populate('createdBy approvedBy', 'name email');

    if (!purchase) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const items = await PurchaseItem.find({ purchaseId: id }).populate('medicineId');

    return sendSuccess(res, 'Purchase details fetched', {
      purchase,
      items,
    });
  } catch (error) {
    next(error);
  }
};

// ---------------------------------------------------------------------------
// POST /api/v1/purchases
// Validate everything -> create header/items -> post stock; roll back on failure.
// ---------------------------------------------------------------------------
const createPurchase = async (req, res, next) => {
  const posted = []; // { inventoryId, qty, created }
  let purchaseHeader = null;
  let purchaseNumber = null;
  let committed = false;

  try {
    const body = req.body || {};
    const { supplierId, invoiceDate, purchaseDate, remarks } = body;
    const items = body.items;
    const invoiceNumber = typeof body.invoiceNumber === 'string' || typeof body.invoiceNumber === 'number'
      ? String(body.invoiceNumber).trim()
      : '';

    if (!supplierId || !isObjectId(supplierId) || !invoiceNumber || !Array.isArray(items) || items.length === 0) {
      return sendError(
        res,
        'Supplier, Invoice Number, and at least one purchase item are required',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const paymentMethod = isBlank(body.paymentMethod) ? 'Cash' : String(body.paymentMethod);
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return sendError(res, `Invalid payment method. Allowed: ${PAYMENT_METHODS.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const invDate = isBlank(invoiceDate) ? new Date() : toDate(invoiceDate);
    const purDate = isBlank(purchaseDate) ? new Date() : toDate(purchaseDate);
    if (!invDate || !purDate) {
      return sendError(res, 'Invalid invoice or purchase date', null, HTTP_STATUS.BAD_REQUEST);
    }

    const supplier = await Supplier.findById(supplierId);
    if (!supplier) {
      return sendError(res, 'Selected Supplier not found', null, HTTP_STATUS.NOT_FOUND);
    }
    if (supplier.status && supplier.status !== 'Active') {
      return sendError(res, `Supplier "${supplier.supplierName}" is inactive. Reactivate the supplier before recording purchases.`, null, HTTP_STATUS.BAD_REQUEST);
    }

    // Duplicate invoice for the same supplier (exact, case-insensitive match); a cancelled
    // purchase does not block re-entering the corrected invoice.
    const duplicateInv = await Purchase.findOne({ supplierId, invoiceNumber: exactCI(invoiceNumber), status: { $ne: 'Cancelled' } }).select('_id');
    if (duplicateInv) {
      return sendError(
        res,
        `Duplicate Invoice Warning: Invoice "${invoiceNumber}" is already registered for supplier "${supplier.supplierName}"`,
        null,
        HTTP_STATUS.CONFLICT
      );
    }

    // 1. Validate all items
    const today = new Date();
    const validatedItems = [];
    const seenBatches = new Set();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] && typeof items[i] === 'object' ? items[i] : {};
      const label = `Item ${i + 1}`;
      const batchNumber =
        typeof item.batchNumber === 'string' || typeof item.batchNumber === 'number'
          ? String(item.batchNumber).trim()
          : '';

      if (!item.medicineId || !isObjectId(item.medicineId) || !batchNumber || isBlank(item.expiryDate) || isBlank(item.quantity) || isBlank(item.purchasePrice)) {
        return sendError(res, 'Each item requires Medicine, Batch Number, Expiry Date, Quantity, and Purchase Price', null, HTTP_STATUS.BAD_REQUEST);
      }

      const qty = toNumber(item.quantity);
      if (!Number.isInteger(qty) || qty <= 0) {
        return sendError(res, `${label}: quantity must be a positive whole number`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const freeQty = isBlank(item.freeQuantity) ? 0 : toNumber(item.freeQuantity);
      if (!Number.isInteger(freeQty) || freeQty < 0) {
        return sendError(res, `${label}: free quantity must be a whole number ≥ 0`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const pPrice = toNumber(item.purchasePrice);
      if (!Number.isFinite(pPrice) || pPrice <= 0) {
        return sendError(res, `${label}: purchase price must be greater than 0`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const mrpGiven = isBlank(item.mrp) ? null : toNumber(item.mrp);
      if (mrpGiven !== null && (!Number.isFinite(mrpGiven) || mrpGiven < 0)) {
        return sendError(res, `${label}: MRP must be a number ≥ 0`, null, HTTP_STATUS.BAD_REQUEST);
      }
      // Default selling price = cost + 30%, but never above the MRP.
      let sPrice = isBlank(item.sellingPrice) ? round2(pPrice * 1.3) : toNumber(item.sellingPrice);
      if (isBlank(item.sellingPrice) && mrpGiven > 0) sPrice = Math.min(sPrice, round2(mrpGiven));
      if (!Number.isFinite(sPrice) || sPrice < 0) {
        return sendError(res, `${label}: selling price must be a number ≥ 0`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const mrpPrice = mrpGiven === null ? sPrice : mrpGiven;
      if (mrpPrice > 0 && sPrice > mrpPrice) {
        return sendError(res, `${label}: selling price (₹${sPrice}) cannot exceed MRP (₹${mrpPrice}) for batch ${batchNumber}`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const gstPct = isBlank(item.gst) ? 0 : toNumber(item.gst);
      if (!Number.isFinite(gstPct) || gstPct < 0 || gstPct > 28) {
        return sendError(res, `${label}: GST must be between 0 and 28 percent`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const discPct = isBlank(item.discount) ? 0 : toNumber(item.discount);
      if (!Number.isFinite(discPct) || discPct < 0 || discPct > 100) {
        return sendError(res, `${label}: discount must be between 0 and 100 percent`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const expDate = toDate(item.expiryDate);
      if (!expDate) {
        return sendError(res, `${label}: invalid expiry date`, null, HTTP_STATUS.BAD_REQUEST);
      }
      if (expDate <= today) {
        return sendError(res, `${label}: batch ${batchNumber} is already expired`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const mfgDate = isBlank(item.manufacturingDate) ? null : toDate(item.manufacturingDate);
      if (!isBlank(item.manufacturingDate) && !mfgDate) {
        return sendError(res, `${label}: invalid manufacturing date`, null, HTTP_STATUS.BAD_REQUEST);
      }
      if (mfgDate && expDate <= mfgDate) {
        return sendError(res, `${label}: expiry date must be after manufacturing date`, null, HTTP_STATUS.BAD_REQUEST);
      }

      if (mrpPrice > 0 && pPrice > mrpPrice) {
        return sendError(res, `Validation Error: Purchase price (₹${pPrice}) cannot exceed MRP (₹${mrpPrice}) for batch ${batchNumber}`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const batchKey = `${String(item.medicineId)}::${batchNumber.toLowerCase()}`;
      if (seenBatches.has(batchKey)) {
        return sendError(res, `${label}: batch ${batchNumber} appears more than once for the same medicine`, null, HTTP_STATUS.BAD_REQUEST);
      }
      seenBatches.add(batchKey);

      const rawTotal = round2(qty * pPrice);
      const discVal = round2((rawTotal * discPct) / 100);
      const gstVal = round2(((rawTotal - discVal) * gstPct) / 100);
      const itemGrandTotal = round2(rawTotal - discVal + gstVal);

      validatedItems.push({
        medicineId: String(item.medicineId),
        batchNumber,
        manufacturingDate: mfgDate,
        expiryDate: expDate,
        quantity: qty,
        freeQuantity: freeQty,
        returnedQuantity: 0,
        purchasePrice: round2(pPrice),
        sellingPrice: round2(sPrice),
        mrp: round2(mrpPrice),
        _mrpGiven: mrpGiven !== null,
        gst: gstPct,
        discount: discPct,
        total: itemGrandTotal,
        _raw: rawTotal,
        _disc: discVal,
        _gst: gstVal,
      });
    }

    // Medicines must exist
    const medIds = [...new Set(validatedItems.map((v) => v.medicineId))];
    const medDocs = await Medicine.find({ _id: { $in: medIds } }).select('medicineName status mrp minimumStock').lean();
    if (medDocs.length !== medIds.length) {
      return sendError(res, 'One or more selected medicines were not found', null, HTTP_STATUS.BAD_REQUEST);
    }
    const inactiveMed = medDocs.find((m) => m.status && m.status !== 'Active');
    if (inactiveMed) {
      return sendError(res, `${inactiveMed.medicineName} is inactive (withdrawn/recalled); it cannot be purchased`, null, HTTP_STATUS.BAD_REQUEST);
    }
    // When the line has no MRP of its own, the catalogue MRP still caps the selling price.
    const medMrp = new Map(medDocs.map((m) => [String(m._id), Number(m.mrp) || 0]));
    const overMrp = validatedItems.find((v) => !v._mrpGiven && medMrp.get(String(v.medicineId)) > 0 && v.sellingPrice > medMrp.get(String(v.medicineId)));
    if (overMrp) {
      return sendError(res, `Selling price ₹${overMrp.sellingPrice} for batch ${overMrp.batchNumber} is above the catalogue MRP ₹${medMrp.get(String(overMrp.medicineId))}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    // Existing batches: merge only when the expiry matches; never overwrite expiry/prices
    for (const v of validatedItems) {
      const existing = await Inventory.findOne({ medicineId: v.medicineId, batchNumber: exactCI(v.batchNumber) });
      if (existing) {
        if (!sameDay(existing.expiryDate, v.expiryDate)) {
          return sendError(
            res,
            `Batch ${v.batchNumber} already exists for this medicine with a different expiry date (${new Date(existing.expiryDate).toISOString().slice(0, 10)}). Use a distinct batch number.`,
            null,
            HTTP_STATUS.BAD_REQUEST
          );
        }
        v._existingBatchId = existing._id;
      }
    }

    let subtotal = 0;
    let discountTotal = 0;
    let gstTotal = 0;
    for (const v of validatedItems) {
      subtotal += v._raw;
      discountTotal += v._disc;
      gstTotal += v._gst;
    }
    subtotal = round2(subtotal);
    discountTotal = round2(discountTotal);
    gstTotal = round2(gstTotal);
    const grandTotal = round2(subtotal - discountTotal + gstTotal);

    const paidRaw = isBlank(body.paidAmount) ? 0 : toNumber(body.paidAmount);
    if (!Number.isFinite(paidRaw) || paidRaw < 0) {
      return sendError(res, 'Paid amount must be a number greater than or equal to 0', null, HTTP_STATUS.BAD_REQUEST);
    }
    const paidNum = round2(paidRaw);
    if (paidNum > grandTotal) {
      return sendError(
        res,
        `Paid amount (₹${paidNum.toFixed(2)}) cannot exceed the invoice total (₹${grandTotal.toFixed(2)})`,
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }
    const balanceAmount = round2(grandTotal - paidNum);
    let paymentStatus = 'Pending';
    if (balanceAmount <= 0) paymentStatus = 'Paid';
    else if (paidNum > 0) paymentStatus = 'Partially Paid';

    purchaseNumber = await generatePurchaseNumber();

    // 2. Persist header
    purchaseHeader = await Purchase.create({
      purchaseNumber,
      supplierId,
      invoiceNumber,
      invoiceDate: invDate,
      purchaseDate: purDate,
      subtotal,
      discount: discountTotal,
      gst: gstTotal,
      grandTotal,
      returnAmount: 0,
      netAmount: grandTotal,
      paidAmount: paidNum,
      balanceAmount,
      paymentMethod,
      payments: paidNum > 0 ? [{ amount: paidNum, paymentMethod, reference: 'Paid at purchase entry', paidAt: new Date(), recordedBy: req.user.id }] : [],
      paymentStatus,
      status: 'Completed',
      remarks: isBlank(remarks) ? '' : String(remarks),
      createdBy: req.user.id,
      approvedBy: req.user.id,
    });

    // 3. Post stock to inventory (atomic $inc on existing batches)
    const itemDocsToCreate = [];
    const movements = [];
    for (const v of validatedItems) {
      const totalNewQty = v.quantity + v.freeQuantity;
      let batchId;

      if (v._existingBatchId) {
        const upd = await Inventory.findOneAndUpdate(
          { _id: v._existingBatchId },
          { $inc: { quantity: totalNewQty, availableQuantity: totalNewQty }, $set: { updatedBy: req.user.id } },
          { new: true }
        );
        if (!upd) throw new Error(`Inventory batch ${v.batchNumber} disappeared while posting the purchase`);
        posted.push({ inventoryId: upd._id, qty: totalNewQty, created: false });
        await refreshBatchStatus(upd._id);
        batchId = upd._id;
      } else {
        const created = await Inventory.create({
          medicineId: v.medicineId,
          batchNumber: v.batchNumber,
          manufacturingDate: v.manufacturingDate,
          expiryDate: v.expiryDate,
          purchasePrice: v.purchasePrice,
          sellingPrice: v.sellingPrice,
          quantity: totalNewQty,
          availableQuantity: totalNewQty,
          status: calculateBatchStatus(v.expiryDate, totalNewQty, medDocs.find((m) => String(m._id) === String(v.medicineId))?.minimumStock ?? 50),
          createdBy: req.user.id,
        });
        posted.push({ inventoryId: created._id, qty: totalNewQty, created: true });
        batchId = created._id;
      }

      const { _raw, _disc, _gst, _existingBatchId, _mrpGiven, ...itemFields } = v;
      itemDocsToCreate.push({ purchaseId: purchaseHeader._id, inventoryId: batchId, ...itemFields });
      movements.push({
        inventoryId: batchId,
        medicineId: v.medicineId,
        movementType: 'Purchase',
        quantity: totalNewQty,
        referenceType: 'Purchase Invoice',
        referenceId: purchaseNumber,
        remarks: `Procured via Invoice #${invoiceNumber} from ${supplier.supplierName}`,
        performedBy: req.user.id,
      });
    }

    const itemDocuments = await PurchaseItem.insertMany(itemDocsToCreate);
    await StockMovement.insertMany(movements);
    committed = true;

    await safeAudit({
      action: 'Purchase Created',
      performedBy: req.user.id,
      details: { purchaseNumber, supplierName: supplier.supplierName, grandTotal },
    });
    notify({ type: 'Purchase Completed', title: `Purchase ${purchaseNumber} recorded`, message: `Invoice #${invoiceNumber} from ${supplier.supplierName}: ${itemDocuments.length} item(s), ₹${grandTotal.toFixed(2)} posted to inventory.`, severity: 'success', audiencePermissions: ['purchases.view'], link: '/purchases', meta: { purchaseId: String(purchaseHeader._id) } });

    return sendSuccess(res, 'Purchase recorded and posted to Inventory', {
      purchase: purchaseHeader,
      items: itemDocuments,
    }, HTTP_STATUS.CREATED);
  } catch (error) {
    if (!committed) {
      for (const p of posted) {
        try {
          if (p.created) await Inventory.deleteOne({ _id: p.inventoryId });
          else await Inventory.updateOne({ _id: p.inventoryId }, { $inc: { quantity: -p.qty, availableQuantity: -p.qty } });
        } catch (e) {
          console.error(`[Purchases] CRITICAL: rollback of batch ${p.inventoryId} failed:`, e.message);
        }
      }
      try {
        if (purchaseHeader) {
          await PurchaseItem.deleteMany({ purchaseId: purchaseHeader._id });
          await Purchase.deleteOne({ _id: purchaseHeader._id });
        }
        if (purchaseNumber) {
          await StockMovement.deleteMany({ referenceType: 'Purchase Invoice', referenceId: purchaseNumber });
        }
      } catch (e) {
        console.error('[Purchases] Cleanup after failed purchase creation failed:', e.message);
      }
    }
    if (error && error.code === 11000 && !error.statusCode) {
      error.statusCode = HTTP_STATUS.CONFLICT;
      error.message = 'Duplicate invoice or batch detected. Please refresh and retry.';
    }
    next(error);
  }
};

// PUT /api/v1/purchases/:id — header-only edits; items are immutable once stock is posted
const updatePurchase = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Purchase invoice record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const body = req.body || {};
    if (body.items !== undefined) {
      return sendError(
        res,
        'Purchase items cannot be modified after stock has been posted. Use a purchase return, or cancel and re-create the purchase.',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const update = pickFields(body, ['paymentMethod', 'remarks']);
    if (update.paymentMethod !== undefined) {
      if (!PAYMENT_METHODS.includes(String(update.paymentMethod))) {
        return sendError(res, `Invalid payment method. Allowed: ${PAYMENT_METHODS.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
      }
      update.paymentMethod = String(update.paymentMethod);
    }
    if (update.remarks !== undefined) update.remarks = update.remarks === null ? '' : String(update.remarks);

    const purchase = await Purchase.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true });
    if (!purchase) {
      return sendError(res, 'Purchase invoice record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    await safeAudit({
      action: 'Purchase Updated',
      performedBy: req.user.id,
      details: { purchaseNumber: purchase.purchaseNumber },
    });

    return sendSuccess(res, 'Purchase invoice updated', purchase);
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/purchases/:id — reverse posted stock (refuse if consumed), then remove
const deletePurchase = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Atomically claim the purchase so concurrent deletes cannot both reverse stock.
    const previous = await Purchase.findOneAndUpdate(
      { _id: id, status: { $ne: 'Cancelled' } },
      { $set: { status: 'Cancelled' } },
      { new: false }
    );
    if (!previous) {
      const exists = await Purchase.exists({ _id: id });
      if (!exists) return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
      return sendError(res, 'Purchase invoice is already cancelled', null, HTTP_STATUS.BAD_REQUEST);
    }

    const restoreStatus = async () => {
      await Purchase.updateOne({ _id: id, status: 'Cancelled' }, { $set: { status: previous.status } });
    };

    const reversed = [];
    try {
      const items = await PurchaseItem.find({ purchaseId: id });
      for (const pItem of items) {
        const qty = (pItem.quantity || 0) + (pItem.freeQuantity || 0) - (pItem.returnedQuantity || 0);
        if (qty <= 0) continue;

        const batchId = await resolveBatchId(pItem);
        if (!batchId) {
          for (const r of reversed) await addBackToBatch(r.inventoryId, r.qty);
          await restoreStatus();
          return sendError(
            res,
            `Cannot cancel: inventory batch ${pItem.batchNumber} for this purchase no longer exists`,
            null,
            HTTP_STATUS.BAD_REQUEST
          );
        }

        const upd = await removeFromBatch(batchId, qty);
        if (!upd) {
          for (const r of reversed) await addBackToBatch(r.inventoryId, r.qty);
          await restoreStatus();
          const current = await Inventory.findById(batchId).select('availableQuantity').lean();
          return sendError(
            res,
            `Cannot cancel purchase: stock from batch ${pItem.batchNumber} has already been consumed (${current ? current.availableQuantity : 0} of ${qty} units remain)`,
            null,
            HTTP_STATUS.BAD_REQUEST
          );
        }
        reversed.push({ inventoryId: batchId, qty, medicineId: pItem.medicineId, batchNumber: pItem.batchNumber });
      }
    } catch (err) {
      for (const r of reversed) await addBackToBatch(r.inventoryId, r.qty);
      await restoreStatus();
      throw err;
    }

    // Stock is reversed — record movements and remove the purchase documents
    if (reversed.length) {
      await StockMovement.insertMany(
        reversed.map((r) => ({
          inventoryId: r.inventoryId,
          medicineId: r.medicineId,
          movementType: 'Returned',
          quantity: -r.qty,
          referenceType: 'Purchase Cancellation',
          referenceId: previous.purchaseNumber,
          remarks: `Reversed ${r.qty} units of batch ${r.batchNumber} due to cancellation of purchase #${previous.purchaseNumber}`,
          performedBy: req.user.id,
        }))
      );
    }
    // Keep the cancelled purchase on record (history, stock movements, supplier ledger).
    // Anything already paid to the supplier is now owed back as a credit.
    const creditDue = round2(previous.paidAmount || 0);
    await Purchase.updateOne(
      { _id: id },
      { $set: { status: 'Cancelled', balanceAmount: 0, supplierCreditDue: creditDue, cancelledAt: new Date() } }
    );

    await safeAudit({
      action: 'Purchase Cancelled',
      performedBy: req.user.id,
      details: {
        purchaseNumber: previous.purchaseNumber,
        reversedUnits: reversed.reduce((a, r) => a + r.qty, 0),
        paidAmount: previous.paidAmount,
      },
    });

    return sendSuccess(
      res,
      creditDue > 0
        ? `Purchase cancelled and stock reversed. ₹${creditDue.toFixed(2)} already paid is recorded as owed back by the supplier.`
        : 'Purchase cancelled and its stock reversed from inventory',
      { supplierCreditDue: creditDue }
    );
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/purchases/:id/payment
const recordPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const body = req.body || {};
    const rawVal = toNumber(body.paymentAmount);
    if (!Number.isFinite(rawVal) || rawVal <= 0 || round2(rawVal) <= 0) {
      return sendError(res, 'Payment amount must be greater than zero', null, HTTP_STATUS.BAD_REQUEST);
    }
    const payVal = round2(rawVal);
    if (!isBlank(body.paymentMethod) && !PAYMENT_METHODS.includes(String(body.paymentMethod))) {
      return sendError(res, `Invalid payment method. Allowed: ${PAYMENT_METHODS.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const purchase = await Purchase.findById(id).lean();
    if (!purchase) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }
    if (purchase.status === 'Cancelled') {
      return sendError(res, 'Cannot record a payment on a cancelled purchase', null, HTTP_STATUS.BAD_REQUEST);
    }

    const net = round2(Math.max(0, (purchase.grandTotal || 0) - (purchase.returnAmount || 0)));
    const balance = round2(Math.max(0, net - (purchase.paidAmount || 0)));
    if (balance <= 0) {
      return sendError(res, 'Purchase invoice is already fully paid', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (payVal > balance) {
      return sendError(
        res,
        `Payment (₹${payVal.toFixed(2)}) exceeds the outstanding balance (₹${balance.toFixed(2)})`,
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const set = { paidAmount: round2((purchase.paidAmount || 0) + payVal) };
    if (!isBlank(body.paymentMethod)) set.paymentMethod = String(body.paymentMethod);
    const claimed = await Purchase.findOneAndUpdate(
      {
        _id: id,
        paidAmount: purchase.paidAmount ?? null,
        returnAmount: purchase.returnAmount ?? null,
        status: { $ne: 'Cancelled' },
      },
      {
        $set: set,
        $push: {
          payments: {
            amount: payVal,
            paymentMethod: isBlank(body.paymentMethod) ? purchase.paymentMethod || 'Cash' : String(body.paymentMethod),
            reference: isBlank(body.reference || body.remarks) ? '' : String(body.reference || body.remarks).slice(0, 200),
            paidAt: new Date(),
            recordedBy: req.user.id,
          },
        },
      },
      { new: true }
    );
    if (!claimed) {
      return sendError(res, 'Purchase was modified by another request. Please refresh and retry.', null, HTTP_STATUS.CONFLICT);
    }

    await recalcPurchaseTotals(id);
    const updated = await Purchase.findById(id).populate('supplierId');

    await safeAudit({
      action: 'Payment Recorded',
      performedBy: req.user.id,
      details: {
        purchaseNumber: updated.purchaseNumber,
        paidInstallment: payVal,
        totalPaid: updated.paidAmount,
        remarks: isBlank(body.remarks) ? undefined : String(body.remarks),
      },
    });

    return sendSuccess(res, `Payment installment of ₹${payVal.toFixed(2)} recorded`, updated);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/purchases/:id/return — return items to supplier
const recordReturn = async (req, res, next) => {
  const claimed = []; // { itemId, qty }
  const removed = []; // { inventoryId, qty }
  let finished = false;

  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const { returnItems, remarks } = req.body || {};
    if (!Array.isArray(returnItems) || returnItems.length === 0) {
      return sendError(res, 'returnItems must be a non-empty array', null, HTTP_STATUS.BAD_REQUEST);
    }

    const purchase = await Purchase.findById(id);
    if (!purchase) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }
    if (purchase.status === 'Cancelled') {
      return sendError(res, 'Cannot return items on a cancelled purchase', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (purchase.status === 'Returned') {
      return sendError(res, 'All items on this purchase have already been returned', null, HTTP_STATUS.BAD_REQUEST);
    }

    const requested = new Map();
    for (const r of returnItems) {
      const itemId = r && r.itemId;
      if (!itemId || !isObjectId(itemId)) {
        return sendError(res, 'Each return entry needs a valid itemId', null, HTTP_STATUS.BAD_REQUEST);
      }
      const qty = toNumber(r.returnQuantity);
      if (!Number.isInteger(qty) || qty < 0) {
        return sendError(res, 'Return quantity must be a positive whole number', null, HTTP_STATUS.BAD_REQUEST);
      }
      if (qty === 0) continue;
      requested.set(String(itemId), (requested.get(String(itemId)) || 0) + qty);
    }
    if (requested.size === 0) {
      return sendError(res, 'Specify a return quantity for at least one item', null, HTTP_STATUS.BAD_REQUEST);
    }

    const pItems = await PurchaseItem.find({ _id: { $in: [...requested.keys()] }, purchaseId: id });
    const byId = new Map(pItems.map((p) => [String(p._id), p]));

    // Validate quantities and stock availability up front
    const perBatch = new Map(); // batchId -> total qty
    const plan = [];
    for (const [itemId, qty] of requested) {
      const pItem = byId.get(itemId);
      if (!pItem) {
        return sendError(res, `Item ${itemId} does not belong to this purchase`, null, HTTP_STATUS.BAD_REQUEST);
      }
      const received = (pItem.quantity || 0) + (pItem.freeQuantity || 0);
      const remaining = received - (pItem.returnedQuantity || 0);
      if (qty > remaining) {
        return sendError(
          res,
          `Cannot return ${qty} unit(s) of batch ${pItem.batchNumber}: only ${remaining} returnable (received ${received}, already returned ${pItem.returnedQuantity || 0})`,
          null,
          HTTP_STATUS.BAD_REQUEST
        );
      }
      const batchId = await resolveBatchId(pItem);
      if (!batchId) {
        return sendError(res, `Inventory batch ${pItem.batchNumber} no longer exists`, null, HTTP_STATUS.BAD_REQUEST);
      }
      perBatch.set(String(batchId), (perBatch.get(String(batchId)) || 0) + qty);
      plan.push({ pItem, qty, batchId });
    }
    for (const [batchId, qty] of perBatch) {
      const batch = await Inventory.findById(batchId).select('batchNumber availableQuantity').lean();
      if (!batch || batch.availableQuantity < qty) {
        return sendError(
          res,
          `Insufficient stock in batch ${batch ? batch.batchNumber : batchId} to return: requested ${qty}, available ${batch ? batch.availableQuantity : 0}`,
          null,
          HTTP_STATUS.BAD_REQUEST
        );
      }
    }

    // Claim returnedQuantity atomically
    let totalReturnValue = 0;
    for (const step of plan) {
      const upd = await PurchaseItem.findOneAndUpdate(
        {
          _id: step.pItem._id,
          purchaseId: id,
          $expr: {
            $lte: [
              { $add: [{ $ifNull: ['$returnedQuantity', 0] }, step.qty] },
              { $add: ['$quantity', { $ifNull: ['$freeQuantity', 0] }] },
            ],
          },
        },
        { $inc: { returnedQuantity: step.qty } },
        { new: true }
      );
      if (!upd) {
        throw Object.assign(new Error('Purchase items were modified by another request. Please refresh and retry.'), {
          statusCode: HTTP_STATUS.CONFLICT,
        });
      }
      claimed.push({ itemId: upd._id, qty: step.qty });
      // Paid units are returned first at their invoice value; free units carry no value.
      const paidQty = upd.quantity || 0;
      const after = Math.min(upd.returnedQuantity, paidQty);
      const before = Math.min(upd.returnedQuantity - step.qty, paidQty);
      if (paidQty > 0 && after > before) {
        totalReturnValue += round2(round2((upd.total * after) / paidQty) - round2((upd.total * before) / paidQty));
      }
    }
    totalReturnValue = round2(totalReturnValue);

    // Remove stock with guarded decrements
    for (const step of plan) {
      const upd = await removeFromBatch(step.batchId, step.qty);
      if (!upd) {
        throw Object.assign(
          new Error(`Insufficient stock in batch ${step.pItem.batchNumber} to return ${step.qty} unit(s)`),
          { statusCode: HTTP_STATUS.BAD_REQUEST }
        );
      }
      removed.push({ inventoryId: step.batchId, qty: step.qty });
    }

    await StockMovement.insertMany(
      plan.map((step) => ({
        inventoryId: step.batchId,
        medicineId: step.pItem.medicineId,
        movementType: 'Returned',
        quantity: -step.qty,
        referenceType: 'Purchase Return',
        referenceId: purchase.purchaseNumber,
        remarks: isBlank(remarks) ? `Returned ${step.qty} units to supplier` : String(remarks),
        performedBy: req.user.id,
      }))
    );

    const allItems = await PurchaseItem.find({ purchaseId: id }).lean();
    const fullyReturned = allItems.every(
      (p) => (p.returnedQuantity || 0) >= (p.quantity || 0) + (p.freeQuantity || 0)
    );

    const statusUpdated = await Purchase.findOneAndUpdate(
      { _id: id, status: { $ne: 'Cancelled' } },
      { $inc: { returnAmount: totalReturnValue }, $set: { status: fullyReturned ? 'Returned' : 'Partially Returned' } },
      { new: true }
    );
    if (!statusUpdated) {
      throw Object.assign(new Error('Purchase was cancelled while the return was being processed'), {
        statusCode: HTTP_STATUS.CONFLICT,
      });
    }
    finished = true;

    const updated = await recalcPurchaseTotals(id);

    await safeAudit({
      action: 'Purchase Returned',
      performedBy: req.user.id,
      details: { purchaseNumber: purchase.purchaseNumber, returnValue: totalReturnValue },
    });

    return sendSuccess(
      res,
      `Purchase items returned and inventory updated. Return value: ₹${totalReturnValue.toFixed(2)}`,
      updated
    );
  } catch (error) {
    if (!finished) {
      for (const r of removed) await addBackToBatch(r.inventoryId, r.qty);
      for (const c of claimed) {
        try {
          await PurchaseItem.updateOne({ _id: c.itemId }, { $inc: { returnedQuantity: -c.qty } });
        } catch (e) {
          console.error('[Purchases] Return rollback failed:', e.message);
        }
      }
    }
    if (error && error.statusCode && error.statusCode < 500) {
      return sendError(res, error.message, null, error.statusCode);
    }
    next(error);
  }
};

// GET /api/v1/purchases/:id/print
const getPrintInvoice = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const purchase = await Purchase.findById(id)
      .populate('supplierId')
      .populate('createdBy', 'name email');

    if (!purchase) {
      return sendError(res, 'Purchase invoice not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const items = await PurchaseItem.find({ purchaseId: id }).populate('medicineId');

    return sendSuccess(res, 'Purchase print receipt data ready', {
      hospital: await getHospitalProfile(),
      purchase,
      items,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getPurchases,
  getPurchaseById,
  createPurchase,
  updatePurchase,
  deletePurchase,
  recordPayment,
  recordReturn,
  getPrintInvoice,
};
