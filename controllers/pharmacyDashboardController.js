/**
 * Pharmacy dashboard (GET /api/v1/reports/pharmacy-dashboard)
 *
 * The landing page for pharmacists: stock health, expiry risk, medicine sales and
 * supplier payables. Hospital-wide figures (patients, consultations, total revenue)
 * are deliberately left out. The purchases/payables block is only returned when the
 * caller can view purchases.
 */
const Medicine = require('../models/Medicine');
const Inventory = require('../models/Inventory');
const StockMovement = require('../models/StockMovement');
const Bill = require('../models/Bill');
const BillItem = require('../models/BillItem');
const Purchase = require('../models/Purchase');
const { hasAnyPermission } = require('../middlewares/authMiddleware');
const { sendSuccess } = require('../utils/apiResponse');

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRY_WINDOW_DAYS = 30; // same window as the expiry notifications
const SALES_TREND_DAYS = 14;
const TOP_SELLING_DAYS = 30;
const LIST_LIMIT = 8;
const SALE_EXCLUDED_BILL_STATUSES = ['Cancelled', 'Draft', 'Returned'];

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const startOfDay = (d) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const tzOffset = () => {
  const off = -new Date().getTimezoneOffset();
  const abs = Math.abs(off);
  return `${off >= 0 ? '+' : '-'}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`;
};
const medLabel = (m) => (m ? [m.medicineName, m.strength].filter(Boolean).join(' ') : 'Unknown medicine');
const daysUntil = (date, now) => Math.ceil((new Date(date).getTime() - now.getTime()) / DAY_MS);

/** Medicine sale lines (net of returns) joined to their bill, from `since` onwards. */
const salesPipeline = (since) => [
  { $match: { itemType: 'Medicine', medicineId: { $ne: null } } },
  { $lookup: { from: Bill.collection.name, localField: 'billId', foreignField: '_id', as: 'bill' } },
  { $unwind: '$bill' },
  { $match: { 'bill.status': { $nin: SALE_EXCLUDED_BILL_STATUSES }, 'bill.createdAt': { $gte: since } } },
  {
    $addFields: {
      netQty: { $max: [0, { $subtract: ['$quantity', { $ifNull: ['$returnedQuantity', 0] }] }] },
    },
  },
  {
    $addFields: {
      netAmount: {
        $cond: [
          { $gt: ['$quantity', 0] },
          { $multiply: [{ $ifNull: ['$total', 0] }, { $divide: ['$netQty', '$quantity'] }] },
          0,
        ],
      },
    },
  },
];

const buildPharmacyDashboard = async (user) => {
  const now = new Date();
  const todayStart = startOfDay(now);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const trendStart = startOfDay(new Date(now.getTime() - (SALES_TREND_DAYS - 1) * DAY_MS));
  const topStart = startOfDay(new Date(now.getTime() - (TOP_SELLING_DAYS - 1) * DAY_MS));
  const salesSince = [monthStart, trendStart, topStart].reduce((a, b) => (a < b ? a : b));
  const expiryHorizon = new Date(now.getTime() + EXPIRY_WINDOW_DAYS * DAY_MS);
  const canSeePurchases = hasAnyPermission(user, ['purchases.view']);

  const [medicines, batches, salesLines, movements, purchaseData] = await Promise.all([
    Medicine.find({ status: 'Active' })
      .select('medicineId medicineName strength unit minimumStock sellingPrice category')
      .lean(),
    Inventory.find({ availableQuantity: { $gt: 0 } })
      .select('medicineId batchNumber expiryDate availableQuantity purchasePrice sellingPrice rackNumber')
      .lean(),
    BillItem.aggregate([
      ...salesPipeline(salesSince),
      { $project: { medicineId: 1, netQty: 1, netAmount: 1, billId: 1, billDate: '$bill.createdAt' } },
    ]),
    StockMovement.find()
      .sort({ createdAt: -1 })
      .limit(LIST_LIMIT)
      .populate('medicineId', 'medicineName strength')
      .populate('performedBy', 'name')
      .lean(),
    canSeePurchases
      ? Promise.all([
          Purchase.find({ status: { $ne: 'Cancelled' }, balanceAmount: { $gt: 0 } })
            .select('purchaseNumber invoiceNumber purchaseDate grandTotal paidAmount balanceAmount paymentStatus supplierId')
            .populate('supplierId', 'supplierName companyName')
            .sort({ purchaseDate: 1 })
            .lean(),
          Purchase.aggregate([
            { $match: { status: { $ne: 'Cancelled' }, purchaseDate: { $gte: monthStart } } },
            { $group: { _id: null, count: { $sum: 1 }, value: { $sum: { $ifNull: ['$netAmount', '$grandTotal'] } } } },
          ]),
        ])
      : Promise.resolve(null),
  ]);

  /* ---------------- Stock levels per medicine (usable = not expired) ---------------- */
  const usableStock = new Map();
  for (const b of batches) {
    if (b.expiryDate && new Date(b.expiryDate) <= now) continue;
    const key = String(b.medicineId);
    usableStock.set(key, (usableStock.get(key) || 0) + (b.availableQuantity || 0));
  }

  const outOfStock = [];
  const lowStock = [];
  let inStockCount = 0;
  for (const m of medicines) {
    const stock = usableStock.get(String(m._id)) || 0;
    const reorderLevel = m.minimumStock || 0;
    const row = {
      _id: m._id,
      medicineId: m.medicineId,
      name: medLabel(m),
      unit: m.unit,
      stock,
      reorderLevel,
      shortBy: Math.max(0, reorderLevel - stock),
    };
    if (stock <= 0) outOfStock.push(row);
    else if (stock <= reorderLevel) lowStock.push(row);
    else inStockCount += 1;
  }
  // Most urgent first: out of stock, then lowest stock relative to reorder level.
  const reorderList = [
    ...outOfStock.sort((a, b) => b.reorderLevel - a.reorderLevel),
    ...lowStock.sort((a, b) => a.stock / (a.reorderLevel || 1) - b.stock / (b.reorderLevel || 1)),
  ];

  /* ---------------- Expiry ---------------- */
  const medById = new Map(medicines.map((m) => [String(m._id), m]));
  const missingIds = [...new Set(batches.map((b) => String(b.medicineId)))].filter((id) => !medById.has(id));
  if (missingIds.length) {
    // Inactive medicines can still have stock on the shelf.
    const extra = await Medicine.find({ _id: { $in: missingIds } }).select('medicineName strength unit').lean();
    extra.forEach((m) => medById.set(String(m._id), m));
  }

  const expiryBuckets = [
    { key: 'expired', label: 'Expired', batches: 0, units: 0, value: 0 },
    { key: 'd30', label: '≤ 30 days', batches: 0, units: 0, value: 0 },
    { key: 'd60', label: '31–60 days', batches: 0, units: 0, value: 0 },
    { key: 'd90', label: '61–90 days', batches: 0, units: 0, value: 0 },
    { key: 'later', label: '> 90 days', batches: 0, units: 0, value: 0 },
  ];
  const expiringBatches = [];
  const expiredBatches = [];
  let stockCostValue = 0;
  let stockSaleValue = 0;

  for (const b of batches) {
    const qty = b.availableQuantity || 0;
    const cost = qty * (b.purchasePrice || 0);
    const days = b.expiryDate ? daysUntil(b.expiryDate, now) : null;
    const expired = b.expiryDate && new Date(b.expiryDate) <= now;
    if (!expired) {
      stockCostValue += cost;
      stockSaleValue += qty * (b.sellingPrice || 0);
    }
    let bucket = expiryBuckets[4];
    if (expired) bucket = expiryBuckets[0];
    else if (days !== null && days <= 30) bucket = expiryBuckets[1];
    else if (days !== null && days <= 60) bucket = expiryBuckets[2];
    else if (days !== null && days <= 90) bucket = expiryBuckets[3];
    bucket.batches += 1;
    bucket.units += qty;
    bucket.value += cost;

    const row = {
      _id: b._id,
      medicineId: b.medicineId,
      name: medLabel(medById.get(String(b.medicineId))),
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      daysLeft: days,
      quantity: qty,
      value: round2(cost),
      rackNumber: b.rackNumber || '',
    };
    if (expired) expiredBatches.push(row);
    else if (b.expiryDate && new Date(b.expiryDate) <= expiryHorizon) expiringBatches.push(row);
  }
  expiringBatches.sort((a, b) => new Date(a.expiryDate) - new Date(b.expiryDate));
  expiredBatches.sort((a, b) => b.value - a.value);
  expiryBuckets.forEach((x) => (x.value = round2(x.value)));

  /* ---------------- Sales ---------------- */
  const trendMap = new Map();
  for (let i = 0; i < SALES_TREND_DAYS; i += 1) {
    const d = new Date(trendStart.getTime() + i * DAY_MS);
    trendMap.set(ymd(d), { date: ymd(d), label: d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }), amount: 0, units: 0 });
  }
  const today = { amount: 0, units: 0, bills: new Set() };
  const month = { amount: 0, units: 0, bills: new Set() };
  const topMap = new Map();

  for (const line of salesLines) {
    const when = new Date(line.billDate);
    const amount = line.netAmount || 0;
    const units = line.netQty || 0;
    if (when >= todayStart) {
      today.amount += amount;
      today.units += units;
      today.bills.add(String(line.billId));
    }
    if (when >= monthStart) {
      month.amount += amount;
      month.units += units;
      month.bills.add(String(line.billId));
    }
    if (when >= trendStart) {
      const slot = trendMap.get(ymd(when));
      if (slot) {
        slot.amount += amount;
        slot.units += units;
      }
    }
    if (when >= topStart) {
      const key = String(line.medicineId);
      const t = topMap.get(key) || { medicineId: line.medicineId, units: 0, amount: 0 };
      t.units += units;
      t.amount += amount;
      topMap.set(key, t);
    }
  }
  const salesTrend = [...trendMap.values()].map((d) => ({ ...d, amount: round2(d.amount) }));
  const topSelling = [...topMap.values()]
    .filter((t) => t.units > 0)
    .sort((a, b) => b.units - a.units)
    .slice(0, 5)
    .map((t) => {
      const m = medById.get(String(t.medicineId));
      return {
        medicineId: t.medicineId,
        name: medLabel(m),
        units: t.units,
        amount: round2(t.amount),
        stock: usableStock.get(String(t.medicineId)) || 0,
      };
    });

  /* ---------------- Purchases / payables ---------------- */
  let purchases = null;
  if (purchaseData) {
    const [unpaid, monthAgg] = purchaseData;
    const bySupplier = new Map();
    for (const p of unpaid) {
      const s = p.supplierId || {};
      const key = String(s._id || 'unknown');
      const row = bySupplier.get(key) || {
        supplierId: s._id || null,
        name: s.companyName || s.supplierName || 'Unknown supplier',
        balance: 0,
        invoices: 0,
        oldestDate: p.purchaseDate,
      };
      row.balance += p.balanceAmount || 0;
      row.invoices += 1;
      if (p.purchaseDate && (!row.oldestDate || p.purchaseDate < row.oldestDate)) row.oldestDate = p.purchaseDate;
      bySupplier.set(key, row);
    }
    purchases = {
      thisMonthCount: monthAgg[0] ? monthAgg[0].count : 0,
      thisMonthValue: round2(monthAgg[0] ? monthAgg[0].value : 0),
      totalPayable: round2(unpaid.reduce((acc, p) => acc + (p.balanceAmount || 0), 0)),
      unpaidInvoices: unpaid.length,
      supplierDues: [...bySupplier.values()]
        .map((r) => ({ ...r, balance: round2(r.balance) }))
        .sort((a, b) => b.balance - a.balance)
        .slice(0, 5),
    };
  }

  return {
    generatedAt: now.toISOString(),
    expiryWindowDays: EXPIRY_WINDOW_DAYS,
    cards: {
      activeMedicines: medicines.length,
      outOfStock: outOfStock.length,
      lowStock: lowStock.length,
      expiringBatches: expiringBatches.length,
      expiredBatches: expiredBatches.length,
      expiredValue: round2(expiredBatches.reduce((acc, b) => acc + b.value, 0)),
      stockCostValue: round2(stockCostValue),
      stockSaleValue: round2(stockSaleValue),
      todaySales: round2(today.amount),
      todayUnits: today.units,
      todayBills: today.bills.size,
      monthSales: round2(month.amount),
      monthUnits: month.units,
      monthBills: month.bills.size,
    },
    stockStatus: [
      { key: 'in', label: 'In stock', count: inStockCount },
      { key: 'low', label: 'Low stock', count: lowStock.length },
      { key: 'out', label: 'Out of stock', count: outOfStock.length },
    ],
    expiryBuckets,
    salesTrend,
    topSelling,
    reorderList: reorderList.slice(0, LIST_LIMIT),
    reorderTotal: reorderList.length,
    expiringBatches: expiringBatches.slice(0, LIST_LIMIT),
    expiredBatches: expiredBatches.slice(0, LIST_LIMIT),
    recentMovements: movements.map((mv) => ({
      _id: mv._id,
      type: mv.movementType,
      quantity: mv.quantity,
      name: medLabel(mv.medicineId),
      by: mv.performedBy ? mv.performedBy.name : '',
      remarks: mv.remarks || '',
      at: mv.createdAt,
    })),
    purchases,
  };
};

// GET /api/v1/reports/pharmacy-dashboard
const getPharmacyDashboard = async (req, res, next) => {
  try {
    const data = await buildPharmacyDashboard(req.user);
    return sendSuccess(res, 'Pharmacy dashboard loaded', data);
  } catch (error) {
    return next(error);
  }
};

module.exports = { getPharmacyDashboard, buildPharmacyDashboard };
