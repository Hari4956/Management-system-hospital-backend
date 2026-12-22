const getHospitalProfile = require('../utils/hospitalProfile');
const mongoose = require('mongoose');
const Bill = require('../models/Bill');
const BillItem = require('../models/BillItem');
const Payment = require('../models/Payment');
const Patient = require('../models/Patient');
const Medicine = require('../models/Medicine');
const Procedure = require('../models/Procedure');
const Inventory = require('../models/Inventory');
const StockMovement = require('../models/StockMovement');
const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const generateBillNumber = require('../utils/billNumberGenerator');
const Consultation = require('../models/Consultation');
const Prescription = require('../models/Prescription');
const { refreshBatchStatus } = require('../utils/batchStatus');
const { syncPrescriptionDispense } = require('../utils/prescriptionDispense');
const { estimateDispenseQuantity } = require('../utils/dispenseQuantity');
const { getTaxSettings, roundToRupee } = require('../utils/taxSettings');
const { roundLegacyBill } = require('../utils/legacyRoundOff');
const { safeRegex, escapeRegex } = require('../utils/escapeRegex');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const PAYMENT_METHODS = Bill.schema.path('paymentMethod').enumValues;
const BILL_SORT_FIELDS = [
  'createdAt',
  'updatedAt',
  'billNumber',
  'grandTotal',
  'netAmount',
  'paidAmount',
  'balanceAmount',
  'status',
  'paymentStatus',
];
const PATIENT_SELECT = 'patientId firstName lastName phone gender bloodGroup';

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const isObjectId = (v) => typeof v !== 'object' && /^[a-f\d]{24}$/i.test(String(v)) && mongoose.Types.ObjectId.isValid(String(v));
const isBlank = (v) => v === undefined || v === null || v === '';
/** Strict numeric parse: rejects '', arrays, objects, '12abc'. */
const toNumber = (v) => {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || v.trim() === '') return NaN;
  return Number(v);
};
const patientDisplayName = (p) =>
  (p ? [p.firstName, p.lastName].filter(Boolean).join(' ').trim() : '') || 'Patient';

const safeAudit = async (entry) => {
  try {
    await AuditLog.create(entry);
  } catch (e) {
    console.error('[Billing] Audit log write failed:', e.message);
  }
};

/** Atomic guarded decrement of a non-expired batch. Returns updated doc or null. */
const deductBatch = async (inventoryId, qty, now) => {
  const doc = await Inventory.findOneAndUpdate(
    { _id: inventoryId, availableQuantity: { $gte: qty }, expiryDate: { $gt: now } },
    { $inc: { availableQuantity: -qty } },
    { new: true }
  );
  if (doc) await refreshBatchStatus(inventoryId);
  return doc;
};

/** Atomic re-increment of a batch. Returns updated doc or null if batch no longer exists. */
const restockBatch = async (inventoryId, qty) => {
  const doc = await Inventory.findOneAndUpdate(
    { _id: inventoryId },
    { $inc: { availableQuantity: qty } },
    { new: true }
  );
  // Recompute (an expired batch must stay "Expired" after a patient return).
  if (doc) await refreshBatchStatus(inventoryId);
  return doc;
};

/** Guarded decrement used by rollbacks: never pushes a batch below zero. */
const unrestockBatch = async (inventoryId, qty) => {
  const r = await Inventory.updateOne(
    { _id: inventoryId, availableQuantity: { $gte: qty } },
    { $inc: { availableQuantity: -qty } }
  );
  if (!r.modifiedCount) {
    console.error(`[Billing] Rollback could not remove ${qty} units from batch ${inventoryId} (already consumed)`);
  }
  await refreshBatchStatus(inventoryId);
};

/**
 * Hand money back to the patient: reduce paidAmount (compare-and-set), add to
 * refundedToPatient and write a 'Refund' payment row so collections stay correct.
 */
const refundToPatient = async ({ billId, amount, userId, reference, paymentMethod }) => {
  const amt = round2(amount);
  if (!(amt > 0)) return 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const b = await Bill.findById(billId).lean();
    if (!b) return 0;
    const give = round2(Math.min(amt, b.paidAmount || 0));
    if (!(give > 0)) return 0;
    const upd = await Bill.updateOne(
      { _id: billId, paidAmount: b.paidAmount },
      { $inc: { paidAmount: -give, refundedToPatient: give } }
    );
    if (upd.modifiedCount) {
      await Payment.create({
        billId,
        type: 'Refund',
        paymentMethod: paymentMethod || b.paymentMethod || 'Cash',
        amount: give,
        transactionReference: reference,
        receivedBy: userId,
      });
      return give;
    }
  }
  return 0;
};

const rollbackDeductions = async (deducted) => {
  for (const d of deducted) {
    try {
      await restockBatch(d.inventoryId, d.qty);
    } catch (e) {
      console.error(`[Billing] CRITICAL: failed to roll back ${d.qty} units on batch ${d.inventoryId}:`, e.message);
    }
  }
};

/**
 * Recompute derived money fields (netAmount, balanceAmount, paymentStatus) from
 * grandTotal / refundAmount / paidAmount using compare-and-set so concurrent
 * payments/returns cannot leave the bill inconsistent.
 */
const recalcBillTotals = async (billId) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const b = await Bill.findById(billId).lean();
    if (!b) return null;
    const net = round2(Math.max(0, (b.grandTotal || 0) - (b.refundAmount || 0)));
    const paid = round2(b.paidAmount || 0);
    const balance = round2(Math.max(0, net - paid));
    let paymentStatus = 'Pending';
    if (balance <= 0) paymentStatus = 'Paid';
    else if (paid > 0) paymentStatus = 'Partially Paid';

    const updated = await Bill.findOneAndUpdate(
      { _id: billId, paidAmount: b.paidAmount ?? null, refundAmount: b.refundAmount ?? null },
      { $set: { refundAmount: b.refundAmount || 0, netAmount: net, paidAmount: paid, balanceAmount: balance, paymentStatus } },
      { new: true }
    );
    if (updated) return updated;
  }
  return Bill.findById(billId);
};

const netOf = (bill) => round2(Math.max(0, (bill.grandTotal || 0) - (bill.refundAmount || 0)));

// ---------------------------------------------------------------------------
// GET /api/v1/bills
// ---------------------------------------------------------------------------
const getBills = async (req, res, next) => {
  try {
    const { search, patientId, paymentStatus, status, page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const query = {};

    if (patientId && String(patientId) !== 'all') {
      if (!isObjectId(patientId)) {
        return sendError(res, 'Invalid patientId filter', null, HTTP_STATUS.BAD_REQUEST);
      }
      query.patientId = String(patientId);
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
      const patientOr = [{ firstName: rx }, { lastName: rx }, { phone: rx }, { patientId: rx }];
      const parts = s.split(/\s+/);
      if (parts.length >= 2) {
        patientOr.push({ firstName: safeRegex(parts[0]), lastName: safeRegex(parts.slice(1).join(' ')) });
      }
      const [patients, doctors] = await Promise.all([
        Patient.find({ $or: patientOr }).select('_id').limit(1000).lean(),
        User.find({ name: rx }).select('_id').limit(200).lean(),
      ]);
      query.$or = [
        { billNumber: rx },
        { patientId: { $in: patients.map((p) => p._id) } },
        { doctorId: { $in: doctors.map((d) => d._id) } },
      ];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const sortField = BILL_SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'createdAt';
    const sortOption = { [sortField]: String(sortOrder) === 'asc' ? 1 : -1 };

    const [bills, total] = await Promise.all([
      Bill.find(query)
        .populate('patientId', PATIENT_SELECT)
        .populate('doctorId', 'name email employeeId')
        .populate('createdBy', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Bill.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Bills retrieved successfully', bills, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/bills/:id
const getBillById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const bill = await Bill.findById(id)
      .populate('patientId')
      .populate('doctorId', 'name email employeeId designation')
      .populate('createdBy', 'name email');

    if (!bill) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const [items, payments] = await Promise.all([
      BillItem.find({ billId: id }).populate('medicineId').populate('procedureId').populate('inventoryId'),
      Payment.find({ billId: id }).populate('receivedBy', 'name email').sort({ createdAt: -1 }),
    ]);

    return sendSuccess(res, 'Bill details fetched', {
      bill,
      items,
      payments,
    });
  } catch (error) {
    next(error);
  }
};

// ---------------------------------------------------------------------------
// POST /api/v1/bills
// Validate everything -> deduct stock atomically -> persist; roll back on failure.
// ---------------------------------------------------------------------------
const createBill = async (req, res, next) => {
  const deducted = []; // { inventoryId, qty } successfully decremented
  let billDoc = null;
  let billNumber = null;
  let committed = false;

  try {
    const body = req.body || {};
    const { patientId, consultationId, doctorId, remarks } = body;
    const items = body.items === undefined || body.items === null ? [] : body.items;
    const procedures = body.procedures === undefined || body.procedures === null ? [] : body.procedures;

    if (!Array.isArray(items)) {
      return sendError(res, 'items must be an array', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!Array.isArray(procedures)) {
      return sendError(res, 'procedures must be an array', null, HTTP_STATUS.BAD_REQUEST);
    }

    const paymentMethod = isBlank(body.paymentMethod) ? 'Cash' : String(body.paymentMethod);
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return sendError(res, `Invalid payment method. Allowed: ${PAYMENT_METHODS.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const feeRaw = isBlank(body.consultationFee) ? 0 : toNumber(body.consultationFee);
    if (!Number.isFinite(feeRaw) || feeRaw < 0) {
      return sendError(res, 'Consultation fee must be a number greater than or equal to 0', null, HTTP_STATUS.BAD_REQUEST);
    }
    const fee = round2(feeRaw);

    if (!patientId || !isObjectId(patientId) || (!items.length && !procedures.length && fee <= 0)) {
      return sendError(
        res,
        'Patient selection and at least one medicine, procedure, or consultation fee are required',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }
    if (!isBlank(consultationId) && !isObjectId(consultationId)) {
      return sendError(res, 'Invalid consultationId', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!isBlank(doctorId) && !isObjectId(doctorId)) {
      return sendError(res, 'Invalid doctorId', null, HTTP_STATUS.BAD_REQUEST);
    }

    const patient = await Patient.findById(patientId).select('patientId firstName lastName phone');
    if (!patient) {
      return sendError(res, 'Selected Patient not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const patientName = patientDisplayName(patient);

    // 1. Validate items & resolve medicines (exact id match only)
    const lines = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] && typeof items[i] === 'object' ? items[i] : {};
      const label = `Item ${i + 1}`;

      if (isBlank(item.medicineId) || typeof item.medicineId === 'object') {
        return sendError(res, `${label}: medicine is required`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const qty = toNumber(item.quantity);
      if (!Number.isInteger(qty) || qty <= 0) {
        return sendError(res, `${label}: quantity must be a positive whole number`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const disc = isBlank(item.discount) ? 0 : toNumber(item.discount);
      if (!Number.isFinite(disc) || disc < 0 || disc > 100) {
        return sendError(res, `${label}: discount must be between 0 and 100 percent`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const medKey = String(item.medicineId);
      let medicine = null;
      if (isObjectId(medKey)) medicine = await Medicine.findById(medKey);
      if (!medicine) medicine = await Medicine.findOne({ medicineId: medKey });
      if (!medicine) {
        return sendError(res, `${label}: medicine "${medKey}" not found`, null, HTTP_STATUS.BAD_REQUEST);
      }
      if (medicine.status && medicine.status !== 'Active') {
        return sendError(res, `${label}: ${medicine.medicineName} is inactive (withdrawn/recalled) and cannot be dispensed`, null, HTTP_STATUS.BAD_REQUEST);
      }

      let gst;
      if (!isBlank(item.gst)) {
        gst = toNumber(item.gst);
        if (!Number.isFinite(gst) || gst < 0 || gst > 28) {
          return sendError(res, `${label}: GST must be between 0 and 28 percent`, null, HTTP_STATUS.BAD_REQUEST);
        }
      } else {
        gst = medicine.gst ?? 12;
      }

      lines.push({ medicine, qty, disc, gst });
    }

    // 1b. Validate procedure lines & resolve from Procedure catalog
    const procLines = [];
    for (let i = 0; i < procedures.length; i += 1) {
      const pItem = procedures[i] && typeof procedures[i] === 'object' ? procedures[i] : {};
      const label = `Procedure ${i + 1}`;
      if (isBlank(pItem.procedureId) || typeof pItem.procedureId === 'object') {
        return sendError(res, `${label}: procedure is required`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const qty = isBlank(pItem.quantity) ? 1 : toNumber(pItem.quantity);
      if (!Number.isInteger(qty) || qty <= 0) {
        return sendError(res, `${label}: quantity must be a positive whole number`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const disc = isBlank(pItem.discount) ? 0 : toNumber(pItem.discount);
      if (!Number.isFinite(disc) || disc < 0 || disc > 100) {
        return sendError(res, `${label}: discount must be between 0 and 100 percent`, null, HTTP_STATUS.BAD_REQUEST);
      }

      const procKey = String(pItem.procedureId);
      let proc = null;
      if (isObjectId(procKey)) proc = await Procedure.findById(procKey);
      if (!proc) proc = await Procedure.findOne({ procedureId: procKey });
      if (!proc) {
        return sendError(res, `${label}: procedure "${procKey}" not found`, null, HTTP_STATUS.BAD_REQUEST);
      }
      if (proc.status && proc.status !== 'Active') {
        return sendError(res, `${label}: ${proc.procedureName} is inactive and cannot be billed`, null, HTTP_STATUS.BAD_REQUEST);
      }

      let gst;
      if (!isBlank(pItem.gst)) {
        gst = toNumber(pItem.gst);
        if (!Number.isFinite(gst) || gst < 0 || gst > 28) {
          return sendError(res, `${label}: GST must be between 0 and 28 percent`, null, HTTP_STATUS.BAD_REQUEST);
        }
      } else {
        gst = proc.gst ?? 18;
      }

      procLines.push({ proc, qty, disc, gst });
    }

    // 2. Plan FIFO (earliest expiry first) allocation across non-expired batches, in memory
    const now = new Date();
    const batchCache = new Map();
    for (const line of lines) {
      const key = String(line.medicine._id);
      if (!batchCache.has(key)) {
        const batches = await Inventory.find({
          medicineId: line.medicine._id,
          availableQuantity: { $gt: 0 },
          expiryDate: { $gt: now },
        })
          .sort({ expiryDate: 1, createdAt: 1 })
          .lean();
        batchCache.set(key, batches.map((b) => ({ ...b, remaining: b.availableQuantity })));
      }
      const batches = batchCache.get(key);
      const available = batches.reduce((acc, b) => acc + b.remaining, 0);
      if (available < line.qty) {
        return sendError(
          res,
          `Insufficient stock for ${line.medicine.medicineName}: requested ${line.qty}, available ${available}`,
          { medicineId: line.medicine._id, medicineName: line.medicine.medicineName, requested: line.qty, available },
          HTTP_STATUS.BAD_REQUEST
        );
      }
      let need = line.qty;
      line.allocations = [];
      for (const b of batches) {
        if (need <= 0) break;
        const take = Math.min(b.remaining, need);
        if (take <= 0) continue;
        b.remaining -= take;
        need -= take;
        line.allocations.push({ batch: b, take });
      }
    }

    // 3. Compute amounts (server-side prices, 2-dp rounding per line and in totals)
    let subtotal = 0;
    let discountTotal = 0;
    let gstTotal = 0;
    const validatedItems = [];

    if (fee > 0) {
      subtotal += fee;
      validatedItems.push({
        itemType: 'ConsultationFee',
        description: 'Doctor Consultation & Outpatient Fee',
        quantity: 1,
        unitPrice: fee,
        discount: 0,
        gst: 0,
        total: fee,
      });
    }

    for (const line of lines) {
      for (const { batch, take } of line.allocations) {
        const batchPrice = Number(batch.sellingPrice);
        const unitPrice = round2(batchPrice > 0 ? batchPrice : Number(line.medicine.sellingPrice) || 0);
        const lineRaw = round2(take * unitPrice);
        const lineDisc = round2((lineRaw * line.disc) / 100);
        const lineGst = round2(((lineRaw - lineDisc) * line.gst) / 100);
        const lineTotal = round2(lineRaw - lineDisc + lineGst);

        subtotal += lineRaw;
        discountTotal += lineDisc;
        gstTotal += lineGst;

        validatedItems.push({
          medicineId: line.medicine._id,
          inventoryId: batch._id,
          batchNumber: batch.batchNumber,
          itemType: 'Medicine',
          description: `${line.medicine.medicineName} (${batch.batchNumber})`,
          quantity: take,
          returnedQuantity: 0,
          unitPrice,
          discount: line.disc,
          gst: line.gst,
          total: lineTotal,
        });
      }
    }

    for (const pLine of procLines) {
      const unitPrice = round2(Number(pLine.proc.price) || 0);
      const lineRaw = round2(pLine.qty * unitPrice);
      const lineDisc = round2((lineRaw * pLine.disc) / 100);
      const lineGst = round2(((lineRaw - lineDisc) * pLine.gst) / 100);
      const lineTotal = round2(lineRaw - lineDisc + lineGst);

      subtotal += lineRaw;
      discountTotal += lineDisc;
      gstTotal += lineGst;

      validatedItems.push({
        procedureId: pLine.proc._id,
        itemType: 'Procedure',
        description: pLine.proc.procedureName,
        quantity: pLine.qty,
        returnedQuantity: 0,
        unitPrice,
        discount: pLine.disc,
        gst: pLine.gst,
        total: lineTotal,
      });
    }

    subtotal = round2(subtotal);
    discountTotal = round2(discountTotal);
    gstTotal = round2(gstTotal);
    const exactTotal = round2(subtotal - discountTotal + gstTotal);
    if (!(exactTotal >= 0)) {
      return sendError(res, 'Bill total cannot be negative', null, HTTP_STATUS.BAD_REQUEST);
    }
    // Settings → Tax → Round off: bill the nearest whole rupee (shown as a "Round Off" line).
    const tax = await getTaxSettings();
    const rounded = tax.roundOff ? roundToRupee(exactTotal) : { total: exactTotal, roundOff: 0 };
    const grandTotal = rounded.total;
    const roundOff = rounded.roundOff;

    const paidRaw = isBlank(body.paidAmount) ? 0 : toNumber(body.paidAmount);
    if (!Number.isFinite(paidRaw) || paidRaw < 0) {
      return sendError(res, 'Paid amount must be a number greater than or equal to 0', null, HTTP_STATUS.BAD_REQUEST);
    }
    const paidNum = round2(paidRaw);
    if (paidNum > grandTotal) {
      return sendError(
        res,
        `Paid amount (₹${paidNum.toFixed(2)}) cannot exceed the bill total (₹${grandTotal.toFixed(2)})`,
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }
    const balanceAmount = round2(grandTotal - paidNum);
    let paymentStatus = 'Pending';
    if (balanceAmount <= 0) paymentStatus = 'Paid';
    else if (paidNum > 0) paymentStatus = 'Partially Paid';

    billNumber = await generateBillNumber();

    // 4. Deduct stock with atomic guarded decrements
    for (const line of lines) {
      for (const alloc of line.allocations) {
        const updated = await deductBatch(alloc.batch._id, alloc.take, now);
        if (!updated) {
          await rollbackDeductions(deducted);
          deducted.length = 0;
          return sendError(
            res,
            `Stock for ${line.medicine.medicineName} (batch ${alloc.batch.batchNumber}) changed while the bill was being created. Please retry.`,
            null,
            HTTP_STATUS.CONFLICT
          );
        }
        deducted.push({ inventoryId: alloc.batch._id, qty: alloc.take });
      }
    }

    // 5. Persist bill, items, payment and stock movements
    billDoc = await Bill.create({
      billNumber,
      patientId,
      consultationId: consultationId || null,
      doctorId: doctorId || null,
      subtotal,
      discount: discountTotal,
      gst: gstTotal,
      grandTotal,
      roundOff,
      roundOffApplied: Boolean(tax.roundOff),
      refundAmount: 0,
      netAmount: grandTotal,
      paidAmount: paidNum,
      balanceAmount,
      paymentMethod,
      paymentStatus,
      status: 'Completed',
      remarks: isBlank(remarks) ? '' : String(remarks),
      createdBy: req.user.id,
    });

    const createdBillItems = await BillItem.insertMany(
      validatedItems.map((v) => ({ billId: billDoc._id, ...v }))
    );

    if (paidNum > 0) {
      await Payment.create({
        billId: billDoc._id,
        paymentMethod,
        amount: paidNum,
        transactionReference: `Initial Payment for ${billNumber}`,
        receivedBy: req.user.id,
      });
    }

    const movements = createdBillItems
      .filter((bi) => bi.itemType === 'Medicine')
      .map((bi) => ({
        inventoryId: bi.inventoryId,
        medicineId: bi.medicineId,
        movementType: consultationId ? 'Prescription Dispense' : 'Sale',
        quantity: -bi.quantity,
        referenceType: 'Patient Bill',
        referenceId: billNumber,
        remarks: `Dispensed to ${patientName} (${patient.patientId}) via Bill #${billNumber}`,
        performedBy: req.user.id,
      }));
    if (movements.length) await StockMovement.insertMany(movements);

    committed = true;

    // Pharmacy queue: billing a consultation's medicines dispenses its prescription.
    let prescription = null;
    if (consultationId && movements.length) {
      prescription = await syncPrescriptionDispense(consultationId, req.user.id);
    }

    await safeAudit({
      action: 'Bill Created',
      performedBy: req.user.id,
      details: { billNumber, patientName, grandTotal },
    });

    return sendSuccess(
      res,
      'Bill generated, FIFO inventory deducted, and stock movement logged',
      {
        bill: billDoc,
        items: createdBillItems,
        dispenseStatus: prescription ? prescription.dispenseStatus : null,
      },
      HTTP_STATUS.CREATED
    );
  } catch (error) {
    if (!committed) {
      await rollbackDeductions(deducted);
      try {
        if (billDoc) {
          await BillItem.deleteMany({ billId: billDoc._id });
          await Payment.deleteMany({ billId: billDoc._id });
          await Bill.deleteOne({ _id: billDoc._id });
        }
        if (billNumber) {
          await StockMovement.deleteMany({ referenceType: 'Patient Bill', referenceId: billNumber });
        }
      } catch (cleanupErr) {
        console.error('[Billing] Cleanup after failed bill creation failed:', cleanupErr.message);
      }
    }
    next(error);
  }
};

// PUT /api/v1/bills/:id  (only remarks / paymentMethod are editable)
const updateBill = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const { remarks, paymentMethod } = req.body || {};

    const update = {};
    if (!isBlank(paymentMethod)) {
      if (!PAYMENT_METHODS.includes(String(paymentMethod))) {
        return sendError(res, `Invalid payment method. Allowed: ${PAYMENT_METHODS.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
      }
      update.paymentMethod = String(paymentMethod);
    }
    if (remarks !== undefined) update.remarks = remarks === null ? '' : String(remarks);

    const bill = await Bill.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true });
    if (!bill) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    return sendSuccess(res, 'Bill details updated', bill);
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/bills/:id (Cancel Bill & Restore Stock) — idempotent
const deleteBill = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Atomic status transition: only one request can move a bill into Cancelled.
    let bill = await Bill.findOneAndUpdate(
      { _id: id, status: { $ne: 'Cancelled' } },
      { $set: { status: 'Cancelled' } },
      { new: true }
    );
    let resumed = false;

    if (!bill) {
      bill = await Bill.findById(id);
      if (!bill) return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
      // Already cancelled: finish any restock/refund a previous attempt left undone (retry-safe).
      const pending = await BillItem.exists({ billId: id, itemType: 'Medicine', restockedOnCancel: { $ne: true } });
      if (!pending && !(bill.paidAmount > 0)) {
        return sendError(res, 'Bill is already cancelled', null, HTTP_STATUS.BAD_REQUEST);
      }
      resumed = true;
    }

    const items = await BillItem.find({ billId: id, itemType: 'Medicine' }).select('_id');
    let restoredUnits = 0;

    for (const { _id: itemId } of items) {
      // Claim the item for cancellation-restock atomically (serialises with returns).
      const item = await BillItem.findOneAndUpdate(
        { _id: itemId, restockedOnCancel: { $ne: true } },
        { $set: { restockedOnCancel: true } },
        { new: true }
      );
      if (!item || !item.inventoryId) continue;
      const qty = (item.quantity || 0) - (item.returnedQuantity || 0);
      if (qty <= 0) continue;

      let invBatch = null;
      try {
        invBatch = await restockBatch(item.inventoryId, qty);
      } catch (e) {
        invBatch = null;
      }
      if (!invBatch) {
        // Release the claim so a retry can restock this line instead of losing the units.
        await BillItem.updateOne({ _id: item._id }, { $set: { restockedOnCancel: false } });
        throw Object.assign(new Error(`Could not restore stock for "${item.description}". Please retry the cancellation.`), {
          statusCode: HTTP_STATUS.CONFLICT,
        });
      }
      restoredUnits += qty;

      await StockMovement.create({
        inventoryId: invBatch._id,
        medicineId: item.medicineId,
        movementType: 'Returned',
        quantity: qty,
        referenceType: 'Bill Cancellation',
        referenceId: bill.billNumber,
        remarks: `Restored ${qty} units due to cancellation of Bill #${bill.billNumber}`,
        performedBy: req.user.id,
      });
    }

    // Money the patient had paid is handed back and recorded as a refund.
    const refunded = await refundToPatient({
      billId: bill._id,
      amount: bill.paidAmount || 0,
      userId: req.user.id,
      reference: `Refund on cancellation of ${bill.billNumber}`,
    });
    const finalBill = await Bill.findOneAndUpdate(
      { _id: bill._id },
      { $set: { balanceAmount: 0, paymentStatus: (bill.refundedToPatient || 0) + refunded > 0 ? 'Refunded' : 'Pending' } },
      { new: true }
    );

    // The medicines came back, so the prescription returns to the pharmacy queue.
    if (bill.consultationId) await syncPrescriptionDispense(bill.consultationId);

    await safeAudit({
      action: resumed ? 'Bill Cancellation Completed' : 'Bill Cancelled',
      performedBy: req.user.id,
      details: { billNumber: bill.billNumber, restoredUnits, refundedToPatient: refunded },
    });

    const msg = refunded > 0
      ? `Bill cancelled, stock restored and ₹${refunded.toFixed(2)} recorded as refunded to the patient`
      : 'Bill cancelled and medicine stock restored to inventory';
    return sendSuccess(res, msg, { bill: finalBill, restoredUnits, refundedToPatient: refunded });
  } catch (error) {
    if (error && error.statusCode && error.statusCode < 500) {
      return sendError(res, error.message, null, error.statusCode);
    }
    next(error);
  }
};

// POST /api/v1/bills/:id/payment
const recordPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const { amount, transactionReference } = req.body || {};
    const paymentMethod = isBlank((req.body || {}).paymentMethod) ? 'Cash' : String(req.body.paymentMethod);
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return sendError(res, `Invalid payment method. Allowed: ${PAYMENT_METHODS.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const rawVal = toNumber(amount);
    if (!Number.isFinite(rawVal) || rawVal <= 0) {
      return sendError(res, 'Payment amount must be greater than zero', null, HTTP_STATUS.BAD_REQUEST);
    }
    const payVal = round2(rawVal);
    if (payVal <= 0) {
      return sendError(res, 'Payment amount must be greater than zero', null, HTTP_STATUS.BAD_REQUEST);
    }

    // lean(): we need the raw stored values for the compare-and-set below (no schema defaults)
    const bill = await Bill.findById(id).lean();
    if (!bill) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    if (bill.status === 'Cancelled' || bill.status === 'Returned') {
      return sendError(res, `Cannot record a payment on a ${bill.status.toLowerCase()} bill`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const balance = round2(Math.max(0, netOf(bill) - (bill.paidAmount || 0)));
    if (balance <= 0) {
      return sendError(res, 'Bill is already fully paid', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (payVal > balance) {
      return sendError(
        res,
        `Payment (₹${payVal.toFixed(2)}) exceeds the outstanding balance (₹${balance.toFixed(2)})`,
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // Compare-and-set on paidAmount/refundAmount so concurrent payments can't overpay.
    const newPaid = round2((bill.paidAmount || 0) + payVal);
    const claimed = await Bill.findOneAndUpdate(
      {
        _id: bill._id,
        paidAmount: bill.paidAmount ?? null,
        refundAmount: bill.refundAmount ?? null,
        status: { $nin: ['Cancelled', 'Returned'] },
      },
      { $set: { paidAmount: newPaid } },
      { new: true }
    );
    if (!claimed) {
      return sendError(res, 'Bill was modified by another request. Please refresh and retry.', null, HTTP_STATUS.CONFLICT);
    }

    let paymentRecord;
    try {
      paymentRecord = await Payment.create({
        billId: bill._id,
        paymentMethod,
        amount: payVal,
        transactionReference: isBlank(transactionReference)
          ? `Payment for ${bill.billNumber}`
          : String(transactionReference),
        receivedBy: req.user.id,
      });
    } catch (err) {
      await Bill.updateOne({ _id: bill._id, paidAmount: newPaid }, { $inc: { paidAmount: -payVal } });
      await recalcBillTotals(bill._id);
      throw err;
    }

    let updatedBill = await recalcBillTotals(bill._id);
    // A bill saved before round-off was applied: round it now so no paise balance is left.
    if (updatedBill && !updatedBill.roundOffApplied && (await getTaxSettings()).roundOff) {
      updatedBill = (await roundLegacyBill(await Bill.findById(bill._id).lean())) || updatedBill;
    }

    await safeAudit({
      action: 'Payment Recorded',
      performedBy: req.user.id,
      details: { billNumber: bill.billNumber, paidAmount: payVal },
    });

    return sendSuccess(res, `Payment installment of ₹${payVal.toFixed(2)} recorded`, {
      bill: updatedBill,
      payment: paymentRecord,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/bills/:id/return (Medicine Return & Stock Restore)
const recordReturn = async (req, res, next) => {
  const claimed = []; // { itemId, qty } returnedQuantity increments
  const restocked = []; // { inventoryId, qty }
  let finished = false;

  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const { returnItems, remarks } = req.body || {};

    if (!Array.isArray(returnItems) || returnItems.length === 0) {
      return sendError(res, 'returnItems must be a non-empty array', null, HTTP_STATUS.BAD_REQUEST);
    }

    const bill = await Bill.findById(id);
    if (!bill) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    if (bill.status === 'Cancelled') {
      return sendError(res, 'Cannot return items on a cancelled bill', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (bill.status === 'Returned') {
      return sendError(res, 'All items on this bill have already been returned', null, HTTP_STATUS.BAD_REQUEST);
    }

    // Aggregate requested quantities per bill item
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

    const billItems = await BillItem.find({ _id: { $in: [...requested.keys()] }, billId: bill._id });
    const byId = new Map(billItems.map((bi) => [String(bi._id), bi]));

    // Validate every line before touching anything
    for (const [itemId, qty] of requested) {
      const bi = byId.get(itemId);
      if (!bi) {
        return sendError(res, `Item ${itemId} does not belong to this bill`, null, HTTP_STATUS.BAD_REQUEST);
      }
      if (bi.itemType !== 'Medicine') {
        return sendError(res, `"${bi.description}" is not a returnable medicine item`, null, HTTP_STATUS.BAD_REQUEST);
      }
      if (bi.restockedOnCancel) {
        return sendError(res, 'Cannot return items on a cancelled bill', null, HTTP_STATUS.BAD_REQUEST);
      }
      const remaining = (bi.quantity || 0) - (bi.returnedQuantity || 0);
      if (qty > remaining) {
        return sendError(
          res,
          `Cannot return ${qty} unit(s) of "${bi.description}": only ${remaining} returnable (purchased ${bi.quantity}, already returned ${bi.returnedQuantity || 0})`,
          null,
          HTTP_STATUS.BAD_REQUEST
        );
      }
    }

    // Atomically claim each return (guards against concurrent returns / cancellation)
    let totalRefund = 0;
    const processed = [];
    for (const [itemId, qty] of requested) {
      const upd = await BillItem.findOneAndUpdate(
        {
          _id: itemId,
          billId: bill._id,
          restockedOnCancel: { $ne: true },
          $expr: { $lte: [{ $add: [{ $ifNull: ['$returnedQuantity', 0] }, qty] }, '$quantity'] },
        },
        { $inc: { returnedQuantity: qty } },
        { new: true }
      );
      if (!upd) {
        for (const c of claimed) {
          await BillItem.updateOne({ _id: c.itemId }, { $inc: { returnedQuantity: -c.qty } });
        }
        claimed.length = 0;
        return sendError(res, 'Bill items were modified by another request. Please refresh and retry.', null, HTTP_STATUS.CONFLICT);
      }
      claimed.push({ itemId: upd._id, qty });

      // Refund computed cumulatively so rounding residue never accumulates
      const after = upd.returnedQuantity;
      const before = after - qty;
      const refund = round2(
        round2((upd.total * after) / upd.quantity) - round2((upd.total * before) / upd.quantity)
      );
      totalRefund += refund;
      processed.push({ item: upd, qty, refund });
    }
    totalRefund = round2(totalRefund);

    // Restock original batches
    for (const { item, qty } of processed) {
      if (!item.inventoryId) continue;
      const invBatch = await restockBatch(item.inventoryId, qty);
      if (!invBatch) continue;
      restocked.push({ inventoryId: invBatch._id, qty });
      await StockMovement.create({
        inventoryId: invBatch._id,
        medicineId: item.medicineId,
        movementType: 'Returned',
        quantity: qty,
        referenceType: 'Medicine Return',
        referenceId: bill.billNumber,
        remarks: isBlank(remarks)
          ? `Patient returned ${qty} units from Bill #${bill.billNumber}`
          : String(remarks),
        performedBy: req.user.id,
      });
    }

    // Determine new bill status
    const allItems = await BillItem.find({ billId: bill._id }).lean();
    const fullyReturned =
      allItems.length > 0 &&
      allItems.every((bi) => bi.itemType === 'Medicine' && (bi.returnedQuantity || 0) >= bi.quantity);
    const newStatus = fullyReturned ? 'Returned' : 'Partially Returned';

    let statusUpdated;
    if (!bill.roundOffApplied) {
      statusUpdated = await Bill.findOneAndUpdate(
        { _id: bill._id, status: { $ne: 'Cancelled' } },
        { $inc: { refundAmount: totalRefund }, $set: { status: newStatus } },
        { new: true }
      );
    } else {
      // Rounded bill: what the patient keeps paying for is the rounded value of the lines not
      // returned, so refundAmount = grandTotal - that. Recomputed from the items (compare-and-set,
      // retried) so concurrent returns always end at the right figure.
      for (let attempt = 0; attempt < 5 && !statusUpdated; attempt += 1) {
        const [cur, items] = await Promise.all([
          Bill.findById(bill._id).select('grandTotal roundOff refundAmount status').lean(),
          BillItem.find({ billId: bill._id }).select('total quantity returnedQuantity').lean(),
        ]);
        if (!cur || cur.status === 'Cancelled') break;
        const returnedValue = items.reduce(
          (sum, it) => sum + (it.quantity ? round2(((it.total || 0) * (it.returnedQuantity || 0)) / it.quantity) : 0),
          0
        );
        const exactRemaining = round2((cur.grandTotal || 0) - (cur.roundOff || 0) - returnedValue);
        const keep = Math.max(0, Math.round(exactRemaining));
        const target = round2(Math.max(0, (cur.grandTotal || 0) - keep));
        statusUpdated = await Bill.findOneAndUpdate(
          { _id: bill._id, status: { $ne: 'Cancelled' }, refundAmount: cur.refundAmount ?? null },
          { $set: { refundAmount: target, status: newStatus } },
          { new: true }
        );
        if (statusUpdated) totalRefund = round2(target - (cur.refundAmount || 0));
      }
    }
    if (!statusUpdated) {
      throw Object.assign(new Error('Bill was cancelled while the return was being processed'), {
        statusCode: HTTP_STATUS.CONFLICT,
      });
    }
    finished = true;

    let updatedBill = await recalcBillTotals(bill._id);
    // If the patient had already paid more than the new net amount, hand back the difference.
    const refundDueToPatient = round2(
      Math.max(0, (updatedBill.paidAmount || 0) - (updatedBill.netAmount || 0))
    );
    if (refundDueToPatient > 0) {
      await refundToPatient({
        billId: bill._id,
        amount: refundDueToPatient,
        userId: req.user.id,
        reference: `Refund for medicines returned on ${bill.billNumber}`,
      });
      updatedBill = await recalcBillTotals(bill._id);
    }

    await safeAudit({
      action: 'Medicine Returned',
      performedBy: req.user.id,
      details: { billNumber: bill.billNumber, refundAmount: totalRefund },
    });

    return sendSuccess(res, `Medicine return processed. Return value: ₹${totalRefund.toFixed(2)}${refundDueToPatient > 0 ? `; ₹${refundDueToPatient.toFixed(2)} refunded to the patient` : ''}`, {
      bill: updatedBill,
      refundAmount: totalRefund,
      refundDueToPatient,
    });
  } catch (error) {
    if (!finished) {
      for (const r of restocked) {
        try {
          // If a concurrent cancellation already restocked this line, its units stay in stock.
          const cancelled = await Bill.exists({ _id: req.params.id, status: 'Cancelled' });
          if (!cancelled) await unrestockBatch(r.inventoryId, r.qty);
        } catch (e) {
          console.error('[Billing] Return rollback (inventory) failed:', e.message);
        }
      }
      for (const c of claimed) {
        try {
          await BillItem.updateOne({ _id: c.itemId }, { $inc: { returnedQuantity: -c.qty } });
        } catch (e) {
          console.error('[Billing] Return rollback (bill item) failed:', e.message);
        }
      }
    }
    if (error && error.statusCode && error.statusCode < 500) {
      return sendError(res, error.message, null, error.statusCode);
    }
    next(error);
  }
};

// GET /api/v1/bills/lookup/consultations?patientId=
// Consultations a receptionist can bill: date, doctor, whether a prescription exists and
// whether it was already billed. No diagnosis or clinical notes.
const getBillableConsultations = async (req, res, next) => {
  try {
    const { patientId } = req.query;
    if (!patientId || !isObjectId(patientId)) return sendError(res, 'patientId is required', null, HTTP_STATUS.BAD_REQUEST);
    const consults = await Consultation.find({ patientId: String(patientId) })
      .sort({ createdAt: -1 })
      .limit(30)
      .populate('doctorId', 'name department')
      .select('createdAt doctorId appointmentId procedures')
      .lean();
    const ids = consults.map((c) => c._id);
    const [rxs, billed] = await Promise.all([
      Prescription.find({ consultationId: { $in: ids } }).select('consultationId medicines').lean(),
      Bill.find({ consultationId: { $in: ids }, status: { $ne: 'Cancelled' } }).select('consultationId billNumber').lean(),
    ]);
    const rxCount = new Map(rxs.map((r) => [String(r.consultationId), (r.medicines || []).length]));
    const billedMap = new Map(billed.map((b) => [String(b.consultationId), b.billNumber]));
    return sendSuccess(
      res,
      'Billable consultations',
      consults.map((c) => ({
        _id: c._id,
        createdAt: c.createdAt,
        doctorId: c.doctorId ? { _id: c.doctorId._id, name: c.doctorId.name, department: c.doctorId.department } : null,
        prescribedCount: rxCount.get(String(c._id)) || 0,
        proceduresCount: (c.procedures || []).length,
        billedAs: billedMap.get(String(c._id)) || null,
      }))
    );
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/bills/lookup/consultations/:id/prescription
// Prescribed medicines matched to the catalogue, for dispensing. No clinical notes.
const getPrescriptionForBilling = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) return sendError(res, 'Consultation not found', null, HTTP_STATUS.NOT_FOUND);
    const consult = await Consultation.findById(id).populate('doctorId', 'name').select('createdAt doctorId patientId procedures').lean();
    if (!consult) return sendError(res, 'Consultation not found', null, HTTP_STATUS.NOT_FOUND);
    const rx = await Prescription.findOne({ consultationId: id }).lean();
    const meds = rx ? rx.medicines || [] : [];
    const names = [...new Set(meds.map((m) => String(m.medicineName || '').trim()).filter(Boolean))];
    const linkedIds = meds.map((m) => m.medicineId).filter(Boolean);
    const or = [
      ...names.map((n) => ({ medicineName: new RegExp(`^${escapeRegex(n)}$`, 'i') })),
      ...(linkedIds.length ? [{ _id: { $in: linkedIds } }] : []),
    ];
    const consultProcs = consult.procedures || [];
    const procNames = [...new Set(consultProcs.map((p) => String(p.procedureName || '').trim()).filter(Boolean))];
    const procLinkedIds = consultProcs.map((p) => p.procedureId).filter(Boolean);
    const procOr = [
      ...procNames.map((n) => ({ procedureName: new RegExp(`^${escapeRegex(n)}$`, 'i') })),
      ...(procLinkedIds.length ? [{ _id: { $in: procLinkedIds } }] : []),
    ];
    const [catalogue, procCatalogue] = await Promise.all([
      or.length
        ? Medicine.find({ status: 'Active', $or: or })
            .select('medicineId medicineName strength sellingPrice gst medicineType')
            .lean()
        : [],
      procOr.length
        ? Procedure.find({ status: 'Active', $or: procOr })
            .select('procedureId procedureName category price gst durationMinutes')
            .lean()
        : [],
    ]);
    const pick = (m) => {
      // Picked from the catalogue when prescribing: exact link, no name guessing.
      if (m.medicineId) {
        const linked = catalogue.find((c) => String(c._id) === String(m.medicineId));
        if (linked) return linked;
      }
      const same = catalogue.filter((c) => c.medicineName.trim().toLowerCase() === String(m.medicineName || '').trim().toLowerCase());
      return same.find((c) => m.strength && c.strength === m.strength) || same[0] || null;
    };
    const pickProc = (p) => {
      if (p.procedureId) {
        const linked = procCatalogue.find((c) => String(c._id) === String(p.procedureId));
        if (linked) return linked;
      }
      const target = String(p.procedureName || '').trim().toLowerCase();
      return procCatalogue.find((c) => c.procedureName.trim().toLowerCase() === target) || null;
    };
    return sendSuccess(res, 'Prescription for billing', {
      consultation: { _id: consult._id, createdAt: consult.createdAt, doctorId: consult.doctorId, patientId: consult.patientId },
      prescription: {
        medicines: meds.map((m) => {
          const linked = pick(m);
          // Suggested quantity to dispense (dose x times/day x days) for tablets/capsules.
          const est = estimateDispenseQuantity(m, linked ? linked.medicineType : '');
          return {
            medicineName: m.medicineName,
            strength: m.strength || '',
            dosage: m.dosage || '',
            frequency: m.frequency || '',
            duration: m.duration || '',
            morning: Boolean(m.morning),
            afternoon: Boolean(m.afternoon),
            night: Boolean(m.night),
            medicineId: linked,
            quantity: est.quantity,
            quantityBasis: est.basis,
            quantityMissing: est.missing,
          };
        }),
      },
      procedures: consultProcs.map((p) => ({
        procedureName: p.procedureName,
        notes: p.notes || '',
        procedure: pickProc(p),
      })),
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/bills/lookup/config
// Billing options the bill form needs (staff who bill cannot open Settings).
const getBillingConfig = async (req, res, next) => {
  try {
    const tax = await getTaxSettings();
    return sendSuccess(res, 'Billing configuration', { roundOff: tax.roundOff, defaultGstPercent: tax.defaultGstPercent });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/payments
const getPayments = async (req, res, next) => {
  try {
    const payments = await Payment.find()
      .populate('billId', 'billNumber grandTotal netAmount paidAmount balanceAmount')
      .populate('receivedBy', 'name email')
      .sort({ createdAt: -1 })
      .limit(50);

    return sendSuccess(res, 'Payments history log retrieved', payments);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/bills/:id/print
const getPrintInvoice = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isObjectId(id)) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const bill = await Bill.findById(id)
      .populate('patientId')
      .populate('doctorId', 'name email employeeId designation')
      .populate('createdBy', 'name email');

    if (!bill) {
      return sendError(res, 'Bill record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const items = await BillItem.find({ billId: id }).populate('medicineId').populate('procedureId');

    return sendSuccess(res, 'Print receipt payload ready', {
      hospital: await getHospitalProfile(),
      bill,
      items,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getBills,
  getBillById,
  createBill,
  updateBill,
  deleteBill,
  recordPayment,
  recordReturn,
  getPayments,
  getPrintInvoice,
  getBillableConsultations,
  getPrescriptionForBilling,
  getBillingConfig,
};
