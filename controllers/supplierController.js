const Supplier = require('../models/Supplier');
const AuditLog = require('../models/AuditLog');
const generateSupplierId = require('../utils/supplierIdGenerator');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const mongoose = require('mongoose');
const Purchase = require('../models/Purchase');
const PurchaseItem = require('../models/PurchaseItem');
const { safeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');

const PAYMENT_TERMS = ['Cash', '7 Days', '15 Days', '30 Days', '45 Days', '60 Days'];
const STATUSES = ['Active', 'Inactive'];
const SORT_FIELDS = ['createdAt', 'updatedAt', 'supplierId', 'supplierName', 'companyName', 'city', 'creditLimit', 'status'];

// supplierId / createdBy / updatedBy are never client-editable.
const EDITABLE_FIELDS = [
  'supplierName',
  'companyName',
  'contactPerson',
  'phone',
  'alternativePhone',
  'email',
  'gstNumber',
  'drugLicenseNumber',
  'panNumber',
  'address',
  'city',
  'state',
  'postalCode',
  'country',
  'paymentTerms',
  'creditLimit',
  'bankName',
  'accountNumber',
  'ifscCode',
  'remarks',
  'status',
];
const UPPERCASE_FIELDS = ['gstNumber', 'drugLicenseNumber', 'panNumber', 'ifscCode'];

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const str = (v) => (v === undefined || v === null ? '' : String(v));

const validateSupplierFields = (fields) => {
  if (fields.paymentTerms !== undefined && !PAYMENT_TERMS.includes(fields.paymentTerms)) {
    return `Invalid payment terms. Must be one of: ${PAYMENT_TERMS.join(', ')}`;
  }
  if (fields.status !== undefined && !STATUSES.includes(fields.status)) {
    return `Invalid status. Must be one of: ${STATUSES.join(', ')}`;
  }
  if (fields.creditLimit !== undefined && fields.creditLimit !== '' && fields.creditLimit !== null) {
    const n = Number.parseFloat(fields.creditLimit);
    if (!Number.isFinite(n) || n < 0) return 'Credit limit must be a number of 0 or more';
  }
  return null;
};

// GET /api/v1/suppliers
const getSuppliers = async (req, res, next) => {
  try {
    const { search, paymentTerms, status, page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const query = {};

    if (search) {
      const rx = safeRegex(search);
      query.$or = [{ supplierId: rx }, { supplierName: rx }, { companyName: rx }, { gstNumber: rx }, { city: rx }, { phone: rx }];
    }

    if (paymentTerms && paymentTerms !== 'all') {
      query.paymentTerms = String(paymentTerms);
    }

    if (status && status !== 'all') {
      query.status = String(status);
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 500);
    const skip = (pageNum - 1) * limitNum;

    const sortField = SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'createdAt';
    const sortOption = { [sortField]: sortOrder === 'asc' ? 1 : -1 };

    const [suppliers, total] = await Promise.all([
      Supplier.find(query)
        .populate('createdBy updatedBy', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Supplier.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Suppliers retrieved successfully', suppliers, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/suppliers/:id
const getSupplierById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const supplier = await Supplier.findById(id).populate('createdBy updatedBy', 'name email');

    if (!supplier) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    return sendSuccess(res, 'Supplier details fetched', supplier);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/suppliers
const createSupplier = async (req, res, next) => {
  try {
    const {
      supplierName,
      companyName,
      contactPerson,
      phone,
      alternativePhone,
      email,
      gstNumber,
      drugLicenseNumber,
      panNumber,
      address,
      city,
      state,
      postalCode,
      country,
      paymentTerms,
      creditLimit,
      bankName,
      accountNumber,
      ifscCode,
      remarks,
      status,
    } = req.body;

    if (!str(supplierName).trim() || !str(phone).trim()) {
      return sendError(res, 'Supplier Name and Mobile Number are required', null, HTTP_STATUS.BAD_REQUEST);
    }

    const validationError = validateSupplierFields({
      paymentTerms: paymentTerms || undefined,
      status: status || undefined,
      creditLimit,
    });
    if (validationError) {
      return sendError(res, validationError, null, HTTP_STATUS.BAD_REQUEST);
    }

    // Unique GST Check if provided
    if (str(gstNumber).trim()) {
      const existingGst = await Supplier.findOne({ gstNumber: str(gstNumber).trim().toUpperCase() });
      if (existingGst) {
        return sendError(
          res,
          `GST Number ${str(gstNumber).trim().toUpperCase()} is already registered with supplier "${existingGst.supplierName}"`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
    }

    // Unique Drug License Check if provided
    if (str(drugLicenseNumber).trim()) {
      const existingDl = await Supplier.findOne({ drugLicenseNumber: str(drugLicenseNumber).trim().toUpperCase() });
      if (existingDl) {
        return sendError(
          res,
          `Drug License Number ${str(drugLicenseNumber).trim().toUpperCase()} is already registered with supplier "${existingDl.supplierName}"`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
    }

    const supplierId = await generateSupplierId();

    const newSupplier = await Supplier.create({
      supplierId,
      supplierName: str(supplierName).trim(),
      companyName: str(companyName).trim(),
      contactPerson: str(contactPerson).trim(),
      phone: str(phone).trim(),
      alternativePhone: str(alternativePhone).trim(),
      email: str(email).toLowerCase().trim(),
      gstNumber: str(gstNumber).toUpperCase().trim(),
      drugLicenseNumber: str(drugLicenseNumber).toUpperCase().trim(),
      panNumber: str(panNumber).toUpperCase().trim(),
      address: str(address).trim(),
      city: str(city).trim(),
      state: str(state).trim(),
      postalCode: str(postalCode).trim(),
      country: str(country).trim() || 'India',
      paymentTerms: paymentTerms || '30 Days',
      creditLimit: creditLimit !== undefined && creditLimit !== '' && creditLimit !== null ? parseFloat(creditLimit) : 100000,
      bankName: str(bankName).trim(),
      accountNumber: str(accountNumber).trim(),
      ifscCode: str(ifscCode).toUpperCase().trim(),
      remarks: str(remarks).trim(),
      status: status || 'Active',
      createdBy: req.user.id,
    });

    await AuditLog.create({
      action: 'Supplier Created',
      performedBy: req.user.id,
      details: { supplierId, supplierName: newSupplier.supplierName },
    });

    return sendSuccess(res, 'Supplier registered successfully', newSupplier, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/suppliers/:id
const updateSupplier = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const updateFields = pickFields(req.body, EDITABLE_FIELDS);

    const validationError = validateSupplierFields(updateFields);
    if (validationError) {
      return sendError(res, validationError, null, HTTP_STATUS.BAD_REQUEST);
    }
    if (updateFields.creditLimit === '' || updateFields.creditLimit === null) delete updateFields.creditLimit;
    if (updateFields.creditLimit !== undefined) updateFields.creditLimit = parseFloat(updateFields.creditLimit);

    for (const key of Object.keys(updateFields)) {
      if (key === 'creditLimit') continue;
      updateFields[key] = str(updateFields[key]).trim();
      if (UPPERCASE_FIELDS.includes(key)) updateFields[key] = updateFields[key].toUpperCase();
      if (key === 'email') updateFields[key] = updateFields[key].toLowerCase();
    }
    if (updateFields.supplierName !== undefined && !updateFields.supplierName) {
      return sendError(res, 'Supplier Name cannot be empty', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (updateFields.phone !== undefined && !updateFields.phone) {
      return sendError(res, 'Mobile Number cannot be empty', null, HTTP_STATUS.BAD_REQUEST);
    }

    const supplier = await Supplier.findById(id);
    if (!supplier) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Check unique GST / Drug License if changed (excluding this supplier)
    if (updateFields.gstNumber && updateFields.gstNumber !== supplier.gstNumber) {
      const existingGst = await Supplier.findOne({ _id: { $ne: supplier._id }, gstNumber: updateFields.gstNumber });
      if (existingGst) {
        return sendError(
          res,
          `GST Number ${updateFields.gstNumber} is already registered with another supplier`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
    }
    if (updateFields.drugLicenseNumber && updateFields.drugLicenseNumber !== supplier.drugLicenseNumber) {
      const existingDl = await Supplier.findOne({ _id: { $ne: supplier._id }, drugLicenseNumber: updateFields.drugLicenseNumber });
      if (existingDl) {
        return sendError(
          res,
          `Drug License Number ${updateFields.drugLicenseNumber} is already registered with another supplier`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
    }

    Object.assign(supplier, updateFields);
    supplier.updatedBy = req.user.id;
    await supplier.save();

    await AuditLog.create({
      action: 'Supplier Updated',
      performedBy: req.user.id,
      details: { supplierId: supplier.supplierId },
    });

    return sendSuccess(res, 'Supplier details updated successfully', supplier);
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/suppliers/:id
const deleteSupplier = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const supplier = await Supplier.findById(id);
    if (!supplier) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Suppliers referenced by purchases cannot be removed; deactivate them instead.
    const purchaseCount = await Purchase.countDocuments({ supplierId: supplier._id });
    if (purchaseCount > 0) {
      return sendError(
        res,
        `Cannot delete supplier ${supplier.supplierName}: ${purchaseCount} purchase record(s) reference it. Set its status to Inactive instead.`,
        { purchases: purchaseCount },
        HTTP_STATUS.BAD_REQUEST
      );
    }

    await Supplier.findByIdAndDelete(id);

    await AuditLog.create({
      action: 'Supplier Deleted',
      performedBy: req.user.id,
      details: { deletedSupplierId: supplier.supplierId, name: supplier.supplierName },
    });

    return sendSuccess(res, 'Supplier record deleted successfully');
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/suppliers/:id/purchases?page=1&limit=10
const getSupplierPurchases = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const supplier = await Supplier.findById(id);

    if (!supplier) {
      return sendError(res, 'Supplier record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const skip = (pageNum - 1) * limitNum;

    const query = { supplierId: supplier._id };
    // Totals exclude cancelled purchases.
    const totalsMatch = { supplierId: supplier._id, status: { $ne: 'Cancelled' } };

    const [purchases, totalInvoices, totalsAgg] = await Promise.all([
      Purchase.find(query).sort({ purchaseDate: -1, createdAt: -1 }).skip(skip).limit(limitNum).lean(),
      Purchase.countDocuments(query),
      Purchase.aggregate([
        { $match: totalsMatch },
        {
          $group: {
            _id: null,
            // Net of returns, so total − paid = outstanding.
            totalAmount: { $sum: { $ifNull: ['$netAmount', { $ifNull: ['$grandTotal', 0] }] } },
            totalPaid: { $sum: { $ifNull: ['$paidAmount', 0] } },
            totalBalance: { $sum: { $ifNull: ['$balanceAmount', 0] } },
          },
        },
      ]),
    ]);

    const purchaseIds = purchases.map((p) => p._id);
    const itemCounts = purchaseIds.length
      ? await PurchaseItem.aggregate([
          { $match: { purchaseId: { $in: purchaseIds } } },
          { $group: { _id: '$purchaseId', count: { $sum: 1 } } },
        ])
      : [];
    const countMap = new Map(itemCounts.map((c) => [String(c._id), c.count]));

    const totals = totalsAgg[0] || { totalAmount: 0, totalPaid: 0, totalBalance: 0 };
    // Paid on purchases that were later cancelled: the supplier owes this back.
    const creditAgg = await Purchase.aggregate([
      { $match: { supplierId: supplier._id, status: 'Cancelled', supplierCreditDue: { $gt: 0 } } },
      { $group: { _id: null, due: { $sum: '$supplierCreditDue' } } },
    ]);
    totals.creditDueFromSupplier = creditAgg[0] ? Math.round(creditAgg[0].due * 100) / 100 : 0;

    return sendSuccess(
      res,
      'Supplier purchase history fetched',
      {
        supplierId: supplier.supplierId,
        totalPurchasesAmount: totals.totalAmount,
        creditDueFromSupplier: totals.creditDueFromSupplier,
        totalPaidAmount: totals.totalPaid,
        totalOutstanding: totals.totalBalance,
        totalInvoices,
        purchases: purchases.map((p) => ({
          _id: p._id,
          purchaseNumber: p.purchaseNumber,
          invoiceId: p.invoiceNumber,
          invoiceNumber: p.invoiceNumber,
          date: p.purchaseDate || p.invoiceDate || p.createdAt,
          itemsCount: countMap.get(String(p._id)) || 0,
          totalAmount: p.grandTotal || 0,
          paidAmount: p.paidAmount || 0,
          balanceAmount: p.balanceAmount || 0,
          status: p.status,
          paymentStatus: p.paymentStatus,
        })),
      },
      HTTP_STATUS.OK,
      {
        total: totalInvoices,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(totalInvoices / limitNum) || 1,
      }
    );
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getSuppliers,
  getSupplierById,
  createSupplier,
  updateSupplier,
  deleteSupplier,
  getSupplierPurchases,
};
