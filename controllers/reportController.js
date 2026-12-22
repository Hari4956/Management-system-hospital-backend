const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const Consultation = require('../models/Consultation');
const Medicine = require('../models/Medicine');
const Inventory = require('../models/Inventory');
const Supplier = require('../models/Supplier');
const Purchase = require('../models/Purchase');
const Bill = require('../models/Bill');
const BillItem = require('../models/BillItem');
const Payment = require('../models/Payment');
const User = require('../models/User');
const Role = require('../models/Role');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const mongoose = require('mongoose');

/* ------------------------------------------------------------------ *
 * Date range handling
 *
 * Every report endpoint accepts:
 *   startDate=YYYY-MM-DD (or ISO)   inclusive, from 00:00 local
 *   endDate=YYYY-MM-DD   (or ISO)   inclusive, until 23:59:59.999 local
 *   preset | range = today | yesterday | last7 | last30 | thisMonth | lastMonth | thisYear | all
 * Explicit startDate/endDate take precedence over a preset. No params = all time
 * (dashboard charts then default to the last 7 days / last 8 months).
 * ------------------------------------------------------------------ */

const PRESETS = ['today', 'yesterday', 'last7', 'last30', 'thisMonth', 'lastMonth', 'thisYear', 'all'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Bills that never produced revenue.
const NON_REVENUE_BILL_STATUSES = ['Cancelled', 'Draft'];

class ReportParamError extends Error {}

const startOfDay = (d) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};
const endOfDay = (d) => {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
};
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};

const presetRange = (preset) => {
  const now = new Date();
  switch (preset) {
    case 'today':
      return { start: startOfDay(now), end: endOfDay(now) };
    case 'yesterday': {
      const y = addDays(now, -1);
      return { start: startOfDay(y), end: endOfDay(y) };
    }
    case 'last7':
      return { start: startOfDay(addDays(now, -6)), end: endOfDay(now) };
    case 'last30':
      return { start: startOfDay(addDays(now, -29)), end: endOfDay(now) };
    case 'thisMonth':
      return { start: new Date(now.getFullYear(), now.getMonth(), 1), end: endOfDay(now) };
    case 'lastMonth':
      return {
        start: new Date(now.getFullYear(), now.getMonth() - 1, 1),
        end: endOfDay(new Date(now.getFullYear(), now.getMonth(), 0)),
      };
    case 'thisYear':
      return { start: new Date(now.getFullYear(), 0, 1), end: endOfDay(now) };
    default:
      return null;
  }
};

const parseDateParam = (value, name) => {
  const raw = String(value).trim();
  // Date-only strings are interpreted as local dates (not UTC midnight).
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(raw);
  if (isNaN(d.getTime())) throw new ReportParamError(`Invalid ${name}. Use YYYY-MM-DD.`);
  return d;
};

/** Returns { start, end } (either may be null) or null for "all time". Throws ReportParamError. */
const parseRange = (query = {}) => {
  const { startDate, endDate } = query;
  const preset = query.preset || query.range;
  if (startDate || endDate) {
    const start = startDate ? startOfDay(parseDateParam(startDate, 'startDate')) : null;
    const end = endDate ? endOfDay(parseDateParam(endDate, 'endDate')) : null;
    if (start && end && start > end) throw new ReportParamError('startDate must be on or before endDate');
    return { start, end };
  }
  if (preset) {
    const p = String(preset);
    if (!PRESETS.includes(p)) throw new ReportParamError(`Invalid preset. Use one of: ${PRESETS.join(', ')}`);
    return presetRange(p);
  }
  return null;
};

/** Mongo condition for a date field, or {} when no range. */
const rangeMatch = (range, field) => {
  if (!range || (!range.start && !range.end)) return {};
  const cond = {};
  if (range.start) cond.$gte = range.start;
  if (range.end) cond.$lte = range.end;
  return { [field]: cond };
};

const rangeMeta = (range) => ({
  startDate: range && range.start ? range.start.toISOString() : null,
  endDate: range && range.end ? range.end.toISOString() : null,
});

/* ------------------------------------------------------------------ *
 * Revenue expressions
 *   net revenue of a bill = grandTotal - refund
 *   refund = refundAmount if present, else full grandTotal for status 'Returned', else 0
 * ------------------------------------------------------------------ */
const REFUND_EXPR = {
  $ifNull: ['$refundAmount', { $cond: [{ $eq: ['$status', 'Returned'] }, { $ifNull: ['$grandTotal', 0] }, 0] }],
};
const NET_REVENUE_EXPR = { $max: [0, { $subtract: [{ $ifNull: ['$grandTotal', 0] }, REFUND_EXPR] }] };
// Outstanding balance only matters on live (non-cancelled, non-fully-returned) bills.
const PENDING_EXPR = {
  $cond: [{ $in: ['$status', ['Cancelled', 'Returned', 'Draft']] }, 0, { $ifNull: ['$balanceAmount', 0] }],
};

const revenueBillMatch = (range) => ({
  status: { $nin: NON_REVENUE_BILL_STATUSES },
  ...rangeMatch(range, 'createdAt'),
});

const billRefund = (b) => {
  if (typeof b.refundAmount === 'number') return b.refundAmount;
  return b.status === 'Returned' ? b.grandTotal || 0 : 0;
};
const billNet = (b) => (NON_REVENUE_BILL_STATUSES.includes(b.status) ? 0 : Math.max(0, (b.grandTotal || 0) - billRefund(b)));

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Refund rows (money handed back to patients) count negative in every collections figure.
const SIGNED_PAYMENT_EXPR = {
  $cond: [{ $eq: ['$type', 'Refund'] }, { $multiply: [-1, { $ifNull: ['$amount', 0] }] }, { $ifNull: ['$amount', 0] }],
};
const signedAmount = (p) => (p && p.type === 'Refund' ? -1 : 1) * (Number(p && p.amount) || 0);

const safeAudit = async (req, action, details) => {
  try {
    await AuditLog.create({
      action,
      performedBy: mongoose.Types.ObjectId.isValid(String(req.user && req.user.id)) ? req.user.id : null,
      details,
    });
  } catch (e) {
    console.warn('[AuditLog Warn]', e.message);
  }
};

/* ------------------------------------------------------------------ *
 * Time-series helpers
 * ------------------------------------------------------------------ */

/** Build day buckets between start and end (max 92 days). */
const dayBuckets = (start, end) => {
  const buckets = [];
  let cursor = startOfDay(start);
  const last = startOfDay(end);
  while (cursor <= last && buckets.length < 92) {
    buckets.push(new Date(cursor));
    cursor = addDays(cursor, 1);
  }
  return buckets;
};

/** Build month buckets (first day of each month) between start and end (max 24). */
const monthBuckets = (start, end) => {
  const buckets = [];
  let cursor = new Date(start.getFullYear(), start.getMonth(), 1);
  const last = new Date(end.getFullYear(), end.getMonth(), 1);
  while (cursor <= last && buckets.length < 24) {
    buckets.push(new Date(cursor));
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
  }
  return buckets.slice(-24);
};

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ym = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

// Server-local timezone for $dateToString grouping, so buckets line up with local day boundaries.
const tzOffset = () => {
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`;
};

/** Aggregate a collection into { 'YYYY-MM-DD' | 'YYYY-MM': value } */
const groupByPeriod = async (Model, { match, dateField, format, valueExpr }) => {
  const rows = await Model.aggregate([
    { $match: match },
    {
      $group: {
        _id: { $dateToString: { format, date: `$${dateField}`, timezone: tzOffset() } },
        value: { $sum: valueExpr },
      },
    },
  ]);
  return new Map(rows.map((r) => [r._id, r.value]));
};

/* ------------------------------------------------------------------ *
 * Report data builders (shared by JSON endpoints and CSV export)
 * ------------------------------------------------------------------ */

const getDoctorUserIds = async () => {
  const doctorRole = await Role.findOne({ roleName: 'Doctor' }).select('_id').lean();
  if (!doctorRole) return null;
  return User.find({ roleId: doctorRole._id }).distinct('_id');
};

const buildRevenueReport = async (range, query = {}) => {
  const listMatch = { ...rangeMatch(range, 'createdAt') };
  if (query.status && query.status !== 'all') listMatch.status = String(query.status);

  const bills = await Bill.find(listMatch)
    .populate('patientId', 'firstName lastName patientId')
    .populate('doctorId', 'name')
    .sort({ createdAt: -1 });

  let totalGrand = 0;
  let totalPaid = 0;
  let totalPending = 0;
  let totalRefunded = 0;
  let cancelledBills = 0;
  for (const b of bills) {
    if (NON_REVENUE_BILL_STATUSES.includes(b.status)) {
      if (b.status === 'Cancelled') cancelledBills += 1;
      continue;
    }
    const refund = billRefund(b);
    totalRefunded += refund;
    totalGrand += billNet(b);
    // paidAmount is net of cash handed back; cap at the bill's net for legacy records.
    totalPaid += Math.min(Math.max(0, b.paidAmount || 0), billNet(b));
    if (b.status !== 'Returned') totalPending += b.balanceAmount || 0;
  }

  return {
    totalBills: bills.length,
    cancelledBills,
    totalGrand: round2(totalGrand),
    totalPaid: round2(totalPaid),
    totalPending: round2(totalPending),
    totalRefunded: round2(totalRefunded),
    range: rangeMeta(range),
    bills,
  };
};

const buildPatientReport = async (range) => {
  const match = rangeMatch(range, 'createdAt');
  const [patients, byGender, byBloodGroup, byStatus] = await Promise.all([
    Patient.find(match).sort({ createdAt: -1 }),
    Patient.aggregate([{ $match: match }, { $group: { _id: '$gender', count: { $sum: 1 } } }]),
    Patient.aggregate([{ $match: match }, { $group: { _id: '$bloodGroup', count: { $sum: 1 } } }]),
    Patient.aggregate([{ $match: match }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);
  const toObj = (rows) => rows.reduce((acc, r) => ({ ...acc, [r._id || 'Unknown']: r.count }), {});
  return {
    totalPatients: patients.length,
    byGender: toObj(byGender),
    byBloodGroup: toObj(byBloodGroup),
    byStatus: toObj(byStatus),
    range: rangeMeta(range),
    patients,
  };
};

/** Array of { doctorId, name, specialty, department, consultations, appointments, completedAppointments, cancelledAppointments, noShows, revenue } */
const buildDoctorReport = async (range) => {
  const [doctorIds, consultAgg, apptAgg, revenueAgg] = await Promise.all([
    getDoctorUserIds(),
    Consultation.aggregate([
      { $match: rangeMatch(range, 'createdAt') },
      { $group: { _id: '$doctorId', consultations: { $sum: 1 } } },
    ]),
    Appointment.aggregate([
      { $match: rangeMatch(range, 'appointmentDate') },
      {
        $group: {
          _id: '$doctorId',
          appointments: { $sum: { $cond: [{ $ne: ['$status', 'Cancelled'] }, 1, 0] } },
          completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $eq: ['$status', 'Cancelled'] }, 1, 0] } },
          noShows: { $sum: { $cond: [{ $eq: ['$status', 'No Show'] }, 1, 0] } },
        },
      },
    ]),
    Bill.aggregate([
      { $match: { ...revenueBillMatch(range), doctorId: { $ne: null } } },
      { $group: { _id: '$doctorId', revenue: { $sum: NET_REVENUE_EXPR } } },
    ]),
  ]);

  const stats = new Map();
  const touch = (id) => {
    const key = String(id);
    if (!stats.has(key)) {
      stats.set(key, { consultations: 0, appointments: 0, completedAppointments: 0, cancelledAppointments: 0, noShows: 0, revenue: 0 });
    }
    return stats.get(key);
  };
  (doctorIds || []).forEach((id) => touch(id));
  consultAgg.forEach((r) => r._id && (touch(r._id).consultations = r.consultations));
  apptAgg.forEach((r) => {
    if (!r._id) return;
    const s = touch(r._id);
    s.appointments = r.appointments;
    s.completedAppointments = r.completed;
    s.cancelledAppointments = r.cancelled;
    s.noShows = r.noShows;
  });
  revenueAgg.forEach((r) => r._id && (touch(r._id).revenue = round2(r.revenue)));

  const users = await User.find({ _id: { $in: [...stats.keys()] } })
    .select('name department specialization')
    .lean();
  const userMap = new Map(users.map((u) => [String(u._id), u]));

  return [...stats.entries()]
    .map(([id, s]) => {
      const u = userMap.get(id) || {};
      return {
        doctorId: id,
        name: u.name || 'Unknown Doctor',
        specialty: u.specialization || u.department || '',
        department: u.department || '',
        ...s,
      };
    })
    .sort((a, b) => b.consultations - a.consultations || b.revenue - a.revenue);
};

/** Catalog with sales in range: each medicine gets quantitySold & salesAmount. */
const buildMedicineReport = async (range) => {
  const [medicines, salesAgg] = await Promise.all([
    Medicine.find().sort({ createdAt: -1 }).lean(),
    BillItem.aggregate([
      { $match: { medicineId: { $ne: null } } },
      { $lookup: { from: Bill.collection.name, localField: 'billId', foreignField: '_id', as: 'bill' } },
      { $unwind: '$bill' },
      {
        $match: {
          'bill.status': { $nin: [...NON_REVENUE_BILL_STATUSES, 'Returned'] },
          ...rangeMatch(range, 'bill.createdAt'),
        },
      },
      { $group: { _id: '$medicineId', quantitySold: { $sum: '$quantity' }, salesAmount: { $sum: '$total' } } },
    ]),
  ]);
  const salesMap = new Map(salesAgg.map((s) => [String(s._id), s]));
  return medicines.map((m) => {
    const s = salesMap.get(String(m._id));
    return { ...m, quantitySold: s ? s.quantitySold : 0, salesAmount: s ? round2(s.salesAmount) : 0 };
  });
};

const buildInventoryReport = async (range) => {
  const inventory = await Inventory.find(rangeMatch(range, 'createdAt')).populate('medicineId').sort({ expiryDate: 1 });
  const totalValuation = inventory.reduce((acc, i) => acc + (i.availableQuantity || 0) * (i.purchasePrice || 0), 0);
  return {
    totalBatches: inventory.length,
    totalValuation: round2(totalValuation),
    range: rangeMeta(range),
    inventory,
  };
};

const buildPurchaseReport = async (range) => {
  const purchases = await Purchase.find(rangeMatch(range, 'purchaseDate')).populate('supplierId').sort({ purchaseDate: -1, createdAt: -1 });
  const live = purchases.filter((p) => p.status !== 'Cancelled');
  return {
    totalPurchases: purchases.length,
    totalPurchaseValue: round2(live.reduce((acc, p) => acc + (p.grandTotal || 0), 0)),
    totalPaid: round2(live.reduce((acc, p) => acc + (p.paidAmount || 0), 0)),
    totalOutstanding: round2(live.reduce((acc, p) => acc + (p.balanceAmount || 0), 0)),
    range: rangeMeta(range),
    purchases,
  };
};

const buildPaymentReport = async (range) => {
  const payments = await Payment.find(rangeMatch(range, 'paymentDate')).populate('billId').sort({ paymentDate: -1, createdAt: -1 });
  const totalCollections = payments.reduce((acc, p) => acc + signedAmount(p), 0);
  const totalRefunds = payments.filter((p) => p.type === 'Refund').reduce((acc, p) => acc + (p.amount || 0), 0);
  const byMethod = payments.reduce((acc, p) => {
    const k = p.paymentMethod || 'Other';
    acc[k] = round2((acc[k] || 0) + signedAmount(p));
    return acc;
  }, {});
  return {
    totalTransactions: payments.length,
    totalCollections: round2(totalCollections),
    totalRefunds: round2(totalRefunds),
    byMethod,
    range: rangeMeta(range),
    payments,
  };
};

/* ------------------------------------------------------------------ *
 * Extra dashboard analytics ("insights")
 * ------------------------------------------------------------------ */

/** The period of equal length immediately before `range` (null for open/all-time ranges). */
const previousRange = (range) => {
  if (!range || !range.start || !range.end) return null;
  const len = range.end.getTime() - range.start.getTime();
  const end = new Date(range.start.getTime() - 1);
  return { start: new Date(end.getTime() - len), end };
};

/** Headline totals for one period; used for the current vs previous comparison. */
const periodTotals = async (range) => {
  const [billAgg, newPatients, appointments, payAgg] = await Promise.all([
    Bill.aggregate([
      { $match: revenueBillMatch(range) },
      { $group: { _id: null, revenue: { $sum: NET_REVENUE_EXPR }, bills: { $sum: 1 } } },
    ]),
    Patient.countDocuments(rangeMatch(range, 'createdAt')),
    Appointment.countDocuments({ status: { $ne: 'Cancelled' }, ...rangeMatch(range, 'appointmentDate') }),
    Payment.aggregate([
      { $match: rangeMatch(range, 'paymentDate') },
      { $group: { _id: null, total: { $sum: SIGNED_PAYMENT_EXPR } } },
    ]),
  ]);
  const revenue = round2(billAgg[0] ? billAgg[0].revenue : 0);
  const bills = billAgg[0] ? billAgg[0].bills : 0;
  return {
    revenue,
    bills,
    avgBillValue: bills ? round2(revenue / bills) : 0,
    newPatients,
    appointments,
    collections: round2(payAgg[0] ? payAgg[0].total : 0),
  };
};

/** "10:30 AM" / "14:00" -> 10 / 14; null when unparseable. */
const hourOf = (time) => {
  const m = String(time || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([AaPp][Mm])?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const ap = m[3] ? m[3].toUpperCase() : null;
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return h >= 0 && h < 24 ? h : null;
};

const AGE_BANDS = [
  { label: '0-17', min: 0, max: 17 },
  { label: '18-30', min: 18, max: 30 },
  { label: '31-45', min: 31, max: 45 },
  { label: '46-60', min: 46, max: 60 },
  { label: '60+', min: 61, max: 200 },
];

const buildInsights = async (range, { includeActivity = false } = {}) => {
  const prev = previousRange(range);
  const apptMatch = rangeMatch(range, 'appointmentDate');

  const [
    current,
    previous,
    statusAgg,
    visitTypeAgg,
    slotAgg,
    methodAgg,
    topMedAgg,
    genderAgg,
    ageAgg,
    billedAgg,
    activity,
  ] = await Promise.all([
    periodTotals(range),
    prev ? periodTotals(prev) : Promise.resolve(null),
    Appointment.aggregate([{ $match: apptMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Appointment.aggregate([
      { $match: { ...apptMatch, status: { $ne: 'Cancelled' } } },
      { $group: { _id: '$visitType', count: { $sum: 1 } } },
    ]),
    Appointment.aggregate([
      { $match: { ...apptMatch, status: { $nin: ['Cancelled'] } } },
      {
        $group: {
          _id: { dow: { $dayOfWeek: { date: '$appointmentDate', timezone: tzOffset() } }, time: '$appointmentTime' },
          count: { $sum: 1 },
        },
      },
    ]),
    Payment.aggregate([
      { $match: rangeMatch(range, 'paymentDate') },
      { $group: { _id: '$paymentMethod', amount: { $sum: SIGNED_PAYMENT_EXPR }, count: { $sum: { $cond: [{ $eq: ['$type', 'Refund'] }, 0, 1] } } } },
      { $sort: { amount: -1 } },
    ]),
    BillItem.aggregate([
      { $match: { medicineId: { $ne: null } } },
      { $lookup: { from: Bill.collection.name, localField: 'billId', foreignField: '_id', as: 'bill' } },
      { $unwind: '$bill' },
      { $match: { 'bill.status': { $nin: [...NON_REVENUE_BILL_STATUSES, 'Returned'] }, ...rangeMatch(range, 'bill.createdAt') } },
      {
        $group: {
          _id: '$medicineId',
          quantity: { $sum: { $subtract: [{ $ifNull: ['$quantity', 0] }, { $ifNull: ['$returnedQuantity', 0] }] } },
          amount: { $sum: { $ifNull: ['$total', 0] } },
        },
      },
      { $sort: { amount: -1 } },
      { $limit: 5 },
      { $lookup: { from: Medicine.collection.name, localField: '_id', foreignField: '_id', as: 'medicine' } },
      { $unwind: { path: '$medicine', preserveNullAndEmptyArrays: true } },
    ]),
    Patient.aggregate([{ $match: rangeMatch(range, 'createdAt') }, { $group: { _id: '$gender', count: { $sum: 1 } } }]),
    Patient.aggregate([
      { $match: { ...rangeMatch(range, 'createdAt'), age: { $type: 'number' } } },
      {
        $group: {
          _id: {
            $switch: {
              branches: AGE_BANDS.map((b) => ({ case: { $lte: ['$age', b.max] }, then: b.label })),
              default: '60+',
            },
          },
          count: { $sum: 1 },
        },
      },
    ]),
    Bill.aggregate([
      { $match: revenueBillMatch(range) },
      {
        $group: {
          _id: null,
          billed: { $sum: NET_REVENUE_EXPR },
          outstanding: { $sum: PENDING_EXPR },
          unpaidBills: { $sum: { $cond: [{ $gt: [PENDING_EXPR, 0] }, 1, 0] } },
        },
      },
    ]),
    includeActivity
      ? AuditLog.find().sort({ createdAt: -1 }).limit(8).populate('performedBy', 'name').select('action performedBy createdAt').lean()
      : Promise.resolve(null),
  ]);

  // Period comparison (% change; null when there is no previous period or it was zero).
  const pct = (cur, old) => (old ? round2(((cur - old) / old) * 100) : null);
  const comparison = {
    current,
    previous,
    change: previous
      ? Object.fromEntries(Object.keys(current).map((k) => [k, pct(current[k], previous[k])]))
      : null,
    previousRange: prev ? rangeMeta(prev) : null,
  };

  const STATUS_ORDER = ['Completed', 'In Consultation', 'Waiting', 'No Show', 'Cancelled'];
  const statusMap = new Map(statusAgg.map((r) => [r._id, r.count]));
  const appointmentStatus = STATUS_ORDER.map((status) => ({ status, count: statusMap.get(status) || 0 }));

  const visitMap = new Map(visitTypeAgg.map((r) => [r._id || 'New', r.count]));
  const visitTypes = [
    { type: 'New', count: visitMap.get('New') || 0 },
    { type: 'Follow-up', count: visitMap.get('Follow-up') || 0 },
  ];

  // Weekday x hour grid (Mon..Sun rows, only hours that have any appointment).
  const grid = new Map();
  const hours = new Set();
  slotAgg.forEach((r) => {
    const h = hourOf(r._id.time);
    if (h === null) return;
    hours.add(h);
    const key = `${r._id.dow}-${h}`;
    grid.set(key, (grid.get(key) || 0) + r.count);
  });
  const hourList = [...hours].sort((a, b) => a - b);
  const DOW_ORDER = [2, 3, 4, 5, 6, 7, 1]; // Mongo: 1 = Sunday
  const peakHours = {
    hours: hourList,
    rows: DOW_ORDER.map((dow) => ({
      day: WEEKDAYS[dow - 1],
      counts: hourList.map((h) => grid.get(`${dow}-${h}`) || 0),
    })),
  };

  const paymentMethods = methodAgg.map((r) => ({ method: r._id || 'Other', amount: round2(r.amount), count: r.count }));

  const topMedicines = topMedAgg.map((r) => ({
    name: r.medicine ? [r.medicine.medicineName, r.medicine.strength].filter(Boolean).join(' ') : 'Unknown medicine',
    quantity: r.quantity,
    amount: round2(r.amount),
  }));

  const genderMap = new Map(genderAgg.map((r) => [r._id || 'Other', r.count]));
  const ageMap = new Map(ageAgg.map((r) => [r._id, r.count]));
  const demographics = {
    gender: ['Female', 'Male', 'Other'].map((g) => ({ gender: g, count: genderMap.get(g) || 0 })),
    ageBands: AGE_BANDS.map((b) => ({ band: b.label, count: ageMap.get(b.label) || 0 })),
  };

  const billed = round2(billedAgg[0] ? billedAgg[0].billed : 0);
  const outstanding = round2(billedAgg[0] ? billedAgg[0].outstanding : 0);
  const collected = round2(Math.max(0, billed - outstanding));
  const collection = {
    billed,
    collected,
    outstanding,
    unpaidBills: billedAgg[0] ? billedAgg[0].unpaidBills : 0,
    rate: billed > 0 ? round2((collected / billed) * 100) : null,
  };

  const recentActivity = activity
    ? activity.map((a) => ({
        id: String(a._id),
        action: a.action,
        user: a.performedBy && a.performedBy.name ? a.performedBy.name : 'System',
        at: a.createdAt,
      }))
    : null;

  return { comparison, appointmentStatus, visitTypes, peakHours, paymentMethods, topMedicines, demographics, collection, recentActivity };
};

const buildDashboard = async (range, options = {}) => {
  const now = new Date();
  const todayStart = startOfDay(now);
  const todayEnd = endOfDay(now);
  const todayRange = { start: todayStart, end: todayEnd };

  const doctorIds = await getDoctorUserIds();

  const [
    totalPatients,
    todayPatients,
    todayAppointments,
    completedConsultations,
    totalMedicines,
    lowStockMedicines,
    expiringMedicines,
    totalSuppliers,
    todayPurchasesAgg,
    todayRevenueAgg,
    totalsAgg,
    inventoryAgg,
  ] = await Promise.all([
    Patient.countDocuments(rangeMatch(range, 'createdAt')),
    Patient.countDocuments({ createdAt: { $gte: todayStart, $lte: todayEnd } }),
    Appointment.countDocuments({ appointmentDate: { $gte: todayStart, $lte: todayEnd }, status: { $ne: 'Cancelled' } }),
    Consultation.countDocuments({ status: 'Completed', ...rangeMatch(range, 'createdAt') }),
    Medicine.countDocuments(),
    Inventory.countDocuments({ status: 'Low Stock' }),
    Inventory.countDocuments({ status: 'Expiring' }),
    Supplier.countDocuments(),
    Purchase.aggregate([
      { $match: { status: { $ne: 'Cancelled' }, purchaseDate: { $gte: todayStart, $lte: todayEnd } } },
      { $group: { _id: null, total: { $sum: { $ifNull: ['$grandTotal', 0] } } } },
    ]),
    Bill.aggregate([{ $match: revenueBillMatch(todayRange) }, { $group: { _id: null, total: { $sum: NET_REVENUE_EXPR } } }]),
    Bill.aggregate([
      { $match: revenueBillMatch(range) },
      { $group: { _id: null, revenue: { $sum: NET_REVENUE_EXPR }, pending: { $sum: PENDING_EXPR } } },
    ]),
    Inventory.aggregate([
      { $group: { _id: null, value: { $sum: { $multiply: [{ $ifNull: ['$availableQuantity', 0] }, { $ifNull: ['$purchasePrice', 0] }] } } } },
    ]),
  ]);

  const todayRevenue = round2(todayRevenueAgg[0] ? todayRevenueAgg[0].total : 0);
  const totalRevenue = round2(totalsAgg[0] ? totalsAgg[0].revenue : 0);
  const pendingPayments = round2(totalsAgg[0] ? totalsAgg[0].pending : 0);
  const todayPurchasesValue = round2(todayPurchasesAgg[0] ? todayPurchasesAgg[0].total : 0);
  const currentInventoryValue = round2(inventoryAgg[0] ? inventoryAgg[0].value : 0);

  /* ---- charts ---- */
  // Daily revenue: the selected range (max 92 days) or the last 7 days.
  const dayStart = range && range.start ? range.start : startOfDay(addDays(now, -6));
  const dayEnd = range && range.end ? range.end : todayEnd;
  const days = dayBuckets(dayStart, dayEnd);
  const dailyRevenue = days.length
    ? await groupByPeriod(Bill, {
        match: revenueBillMatch({ start: days[0], end: endOfDay(days[days.length - 1]) }),
        dateField: 'createdAt',
        format: '%Y-%m-%d',
        valueExpr: NET_REVENUE_EXPR,
      })
    : new Map();
  const shortRange = days.length <= 7;
  const revenueTrend = days.map((d) => ({
    day: shortRange ? WEEKDAYS[d.getDay()] : `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]}`,
    date: ymd(d),
    revenue: round2(dailyRevenue.get(ymd(d)) || 0),
  }));

  // Monthly series: months in the selected range or the last 8 months.
  const monthStart = range && range.start ? range.start : new Date(now.getFullYear(), now.getMonth() - 7, 1);
  const monthEnd = range && range.end ? range.end : todayEnd;
  const months = monthBuckets(monthStart, monthEnd);
  const monthRange = months.length
    ? { start: months[0], end: endOfDay(new Date(months[months.length - 1].getFullYear(), months[months.length - 1].getMonth() + 1, 0)) }
    : null;
  const clip = () => ({
    start: range && range.start && monthRange && range.start > monthRange.start ? range.start : monthRange && monthRange.start,
    end: range && range.end && monthRange && range.end < monthRange.end ? range.end : monthRange && monthRange.end,
  });

  const [monthlySales, monthlyPurchases, monthlyVisits] = monthRange
    ? await Promise.all([
        groupByPeriod(Bill, { match: revenueBillMatch(clip()), dateField: 'createdAt', format: '%Y-%m', valueExpr: NET_REVENUE_EXPR }),
        groupByPeriod(Purchase, {
          match: { status: { $ne: 'Cancelled' }, ...rangeMatch(clip(), 'purchaseDate') },
          dateField: 'purchaseDate',
          format: '%Y-%m',
          valueExpr: { $ifNull: ['$grandTotal', 0] },
        }),
        groupByPeriod(Appointment, {
          match: { status: { $nin: ['Cancelled', 'No Show'] }, ...rangeMatch(clip(), 'appointmentDate') },
          dateField: 'appointmentDate',
          format: '%Y-%m',
          valueExpr: 1,
        }),
      ])
    : [new Map(), new Map(), new Map()];

  const monthLabel = (d) => (months.length > 12 || d.getFullYear() !== now.getFullYear() ? `${MONTHS[d.getMonth()]} ${String(d.getFullYear()).slice(2)}` : MONTHS[d.getMonth()]);
  const monthlyRevenue = months.map((d) => ({ month: monthLabel(d), revenue: round2(monthlySales.get(ym(d)) || 0) }));
  const patientVisits = months.map((d) => ({ month: monthLabel(d), visits: monthlyVisits.get(ym(d)) || 0 }));
  const purchaseVsSales = months.map((d) => ({
    month: monthLabel(d),
    purchases: round2(monthlyPurchases.get(ym(d)) || 0),
    sales: round2(monthlySales.get(ym(d)) || 0),
  }));

  // Medicine sales share by category (percentage of medicine sales value in range).
  const categoryAgg = await BillItem.aggregate([
    { $match: { itemType: 'Medicine', medicineId: { $ne: null } } },
    { $lookup: { from: Bill.collection.name, localField: 'billId', foreignField: '_id', as: 'bill' } },
    { $unwind: '$bill' },
    { $match: { 'bill.status': { $nin: [...NON_REVENUE_BILL_STATUSES, 'Returned'] }, ...rangeMatch(range, 'bill.createdAt') } },
    { $lookup: { from: Medicine.collection.name, localField: 'medicineId', foreignField: '_id', as: 'medicine' } },
    { $unwind: { path: '$medicine', preserveNullAndEmptyArrays: true } },
    { $group: { _id: { $ifNull: ['$medicine.category', 'Uncategorized'] }, amount: { $sum: '$total' } } },
    { $sort: { amount: -1 } },
  ]);
  const categoryTotal = categoryAgg.reduce((acc, c) => acc + c.amount, 0);
  let medicineSales = categoryAgg.slice(0, 5).map((c) => ({ name: c._id, amount: round2(c.amount) }));
  if (categoryAgg.length > 5) {
    medicineSales.push({ name: 'Others', amount: round2(categoryAgg.slice(5).reduce((acc, c) => acc + c.amount, 0)) });
  }
  medicineSales = medicineSales.map((c) => ({ ...c, value: categoryTotal > 0 ? round2((c.amount / categoryTotal) * 100) : 0 }));

  const [doctorReport, insights] = await Promise.all([
    buildDoctorReport(range),
    buildInsights(range, { includeActivity: Boolean(options.includeActivity) }),
  ]);
  const doctorConsultations = doctorReport.slice(0, 10).map((d) => ({
    doctorId: d.doctorId,
    doctor: d.name,
    specialty: d.specialty,
    consultations: d.consultations,
    appointments: d.appointments,
    completedAppointments: d.completedAppointments,
    noShows: d.noShows,
    revenue: d.revenue,
  }));

  return {
    cards: {
      totalPatients,
      todayPatients,
      todayAppointments,
      completedConsultations,
      totalDoctors: doctorIds ? doctorIds.length : 0,
      totalMedicines,
      lowStockMedicines,
      expiringMedicines,
      totalSuppliers,
      todayRevenue,
      totalRevenue,
      pendingPayments,
      todayPurchasesValue,
      currentInventoryValue,
    },
    charts: {
      revenueTrend,
      monthlyRevenue,
      medicineSales,
      doctorConsultations,
      patientVisits,
      purchaseVsSales,
    },
    insights,
    range: rangeMeta(range),
  };
};

/* ------------------------------------------------------------------ *
 * Route handlers
 * ------------------------------------------------------------------ */

const withRange = (handler) => async (req, res, next) => {
  let range;
  try {
    range = parseRange(req.query);
  } catch (err) {
    if (err instanceof ReportParamError) return sendError(res, err.message, null, HTTP_STATUS.BAD_REQUEST);
    return next(err);
  }
  try {
    return await handler(req, res, range);
  } catch (error) {
    return next(error);
  }
};

// GET /api/v1/reports/dashboard
const getDashboardAnalytics = withRange(async (req, res, range) => {
  // The recent-activity feed (audit log) is only for full administrators.
  const isAdmin = Array.isArray(req.user && req.user.permissions) && req.user.permissions.includes('*');
  const data = await buildDashboard(range, { includeActivity: isAdmin });
  await safeAudit(req, 'Dashboard Viewed', { viewDate: new Date().toISOString(), ...rangeMeta(range) });
  return sendSuccess(res, 'Executive dashboard analytics aggregated successfully', data);
});

// GET /api/v1/reports/revenue
const getRevenueReport = withRange(async (req, res, range) => {
  return sendSuccess(res, 'Revenue report aggregated', await buildRevenueReport(range, req.query));
});

// GET /api/v1/reports/patients
const getPatientReport = withRange(async (req, res, range) => {
  return sendSuccess(res, 'Patient analytics report generated', await buildPatientReport(range));
});

// GET /api/v1/reports/doctors
const getDoctorReport = withRange(async (req, res, range) => {
  return sendSuccess(res, 'Doctor performance report generated', await buildDoctorReport(range));
});

// GET /api/v1/reports/medicines
const getMedicineReport = withRange(async (req, res, range) => {
  return sendSuccess(res, 'Medicine sales & catalog report generated', await buildMedicineReport(range));
});

// GET /api/v1/reports/inventory
const getInventoryReport = withRange(async (req, res, range) => {
  return sendSuccess(res, 'Inventory valuation report generated', await buildInventoryReport(range));
});

// GET /api/v1/reports/purchases
const getPurchaseReport = withRange(async (req, res, range) => {
  return sendSuccess(res, 'Purchase procurement report generated', await buildPurchaseReport(range));
});

// GET /api/v1/reports/payments
const getPaymentReport = withRange(async (req, res, range) => {
  return sendSuccess(res, 'Payment collections report generated', await buildPaymentReport(range));
});

/* ------------------------------------------------------------------ *
 * Export
 * ------------------------------------------------------------------ */

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
const personName = (p) => (p && typeof p === 'object' ? [p.firstName, p.lastName].filter(Boolean).join(' ') : '');

const EXPORTERS = {
  revenue: async (range, query) => {
    const r = await buildRevenueReport(range, query);
    return {
      headers: ['Bill Number', 'Date', 'Patient ID', 'Patient Name', 'Doctor', 'Status', 'Payment Status', 'Payment Method', 'Subtotal', 'Discount', 'GST', 'Grand Total', 'Refunded', 'Net Revenue', 'Paid', 'Balance'],
      rows: r.bills.map((b) => [
        b.billNumber,
        fmtDate(b.createdAt),
        b.patientId && b.patientId.patientId,
        personName(b.patientId),
        b.doctorId && b.doctorId.name,
        b.status,
        b.paymentStatus,
        b.paymentMethod,
        b.subtotal,
        b.discount,
        b.gst,
        b.grandTotal,
        NON_REVENUE_BILL_STATUSES.includes(b.status) ? 0 : billRefund(b),
        billNet(b),
        b.paidAmount,
        b.balanceAmount,
      ]),
      summary: [
        ['Total Bills', r.totalBills],
        ['Cancelled Bills', r.cancelledBills],
        ['Net Revenue', r.totalGrand],
        ['Total Refunded', r.totalRefunded],
        ['Total Paid', r.totalPaid],
        ['Total Pending', r.totalPending],
      ],
    };
  },
  patients: async (range) => {
    const r = await buildPatientReport(range);
    return {
      headers: ['Patient ID', 'First Name', 'Last Name', 'Gender', 'Age', 'Blood Group', 'Phone', 'Email', 'Status', 'Registered On'],
      rows: r.patients.map((p) => [p.patientId, p.firstName, p.lastName, p.gender, p.age, p.bloodGroup, p.phone, p.email, p.status, fmtDate(p.createdAt)]),
      summary: [['Total Patients', r.totalPatients]],
    };
  },
  doctors: async (range) => {
    const r = await buildDoctorReport(range);
    return {
      headers: ['Doctor', 'Specialty', 'Department', 'Consultations', 'Appointments', 'Completed', 'Cancelled', 'No Shows', 'Revenue'],
      rows: r.map((d) => [d.name, d.specialty, d.department, d.consultations, d.appointments, d.completedAppointments, d.cancelledAppointments, d.noShows, d.revenue]),
      summary: [['Doctors', r.length]],
    };
  },
  medicines: async (range) => {
    const r = await buildMedicineReport(range);
    return {
      headers: ['Medicine ID', 'Name', 'Generic Name', 'Category', 'Manufacturer', 'Type', 'Strength', 'GST %', 'Purchase Price', 'Selling Price', 'MRP', 'Status', 'Qty Sold', 'Sales Amount'],
      rows: r.map((m) => [m.medicineId, m.medicineName, m.genericName, m.category, m.manufacturer, m.medicineType, m.strength, m.gst, m.purchasePrice, m.sellingPrice, m.mrp, m.status, m.quantitySold, m.salesAmount]),
      summary: [['Medicines', r.length]],
    };
  },
  inventory: async (range) => {
    const r = await buildInventoryReport(range);
    return {
      headers: ['Medicine', 'Batch', 'Expiry Date', 'Purchase Price', 'Selling Price', 'Quantity', 'Available', 'Valuation', 'Rack', 'Status'],
      rows: r.inventory.map((i) => [
        i.medicineId && i.medicineId.medicineName,
        i.batchNumber,
        fmtDate(i.expiryDate),
        i.purchasePrice,
        i.sellingPrice,
        i.quantity,
        i.availableQuantity,
        round2((i.availableQuantity || 0) * (i.purchasePrice || 0)),
        i.rackNumber,
        i.status,
      ]),
      summary: [
        ['Total Batches', r.totalBatches],
        ['Total Valuation', r.totalValuation],
      ],
    };
  },
  purchases: async (range) => {
    const r = await buildPurchaseReport(range);
    return {
      headers: ['Purchase Number', 'Invoice Number', 'Purchase Date', 'Supplier', 'Status', 'Payment Status', 'Grand Total', 'Paid', 'Balance'],
      rows: r.purchases.map((p) => [
        p.purchaseNumber,
        p.invoiceNumber,
        fmtDate(p.purchaseDate),
        p.supplierId && p.supplierId.supplierName,
        p.status,
        p.paymentStatus,
        p.grandTotal,
        p.paidAmount,
        p.balanceAmount,
      ]),
      summary: [
        ['Total Purchases', r.totalPurchases],
        ['Total Purchase Value (excl. cancelled)', r.totalPurchaseValue],
      ],
    };
  },
  payments: async (range) => {
    const r = await buildPaymentReport(range);
    return {
      headers: ['Payment Date', 'Bill Number', 'Type', 'Method', 'Amount', 'Reference'],
      rows: r.payments.map((p) => [fmtDate(p.paymentDate), p.billId && p.billId.billNumber, p.type || 'Payment', p.paymentMethod, round2(signedAmount(p)), p.transactionReference]),
      summary: [
        ['Total Transactions', r.totalTransactions],
        ['Total Refunds', r.totalRefunds],
        ['Net Collections', r.totalCollections],
      ],
    };
  },
  overview: async (range) => {
    const d = await buildDashboard(range);
    return {
      headers: ['Metric', 'Value'],
      rows: Object.entries(d.cards),
      summary: [],
    };
  },
};
EXPORTERS.dashboard = EXPORTERS.overview;

// Neutralise spreadsheet formula injection and quote per RFC 4180.
const csvCell = (value) => {
  if (value === null || value === undefined) return '';
  let s = value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvLine = (cells) => cells.map(csvCell).join(',');

// GET /api/v1/reports/export
// Query: reportType (alias: type) = revenue|patients|doctors|medicines|inventory|purchases|payments|overview
//        format = csv | excel | xlsx  (excel/xlsx are served as CSV with a .csv filename) ; pdf -> 400
//        startDate, endDate, preset|range (same as other report endpoints); status (revenue only)
const exportReport = withRange(async (req, res, range) => {
  const reportType = String(req.query.reportType || req.query.type || 'revenue');
  const format = String(req.query.format || 'csv').toLowerCase();

  if (!['csv', 'excel', 'xlsx'].includes(format)) {
    if (format === 'pdf') return sendError(res, 'PDF export not supported. Use format=csv.', null, HTTP_STATUS.BAD_REQUEST);
    return sendError(res, `Unsupported export format "${format}". Use csv or excel.`, null, HTTP_STATUS.BAD_REQUEST);
  }

  const exporter = Object.prototype.hasOwnProperty.call(EXPORTERS, reportType) ? EXPORTERS[reportType] : null;
  if (!exporter) {
    return sendError(
      res,
      `Unknown reportType "${reportType}". Use one of: ${Object.keys(EXPORTERS).join(', ')}`,
      null,
      HTTP_STATUS.BAD_REQUEST
    );
  }

  const { headers, rows, summary } = await exporter(range, req.query);

  const meta = rangeMeta(range);
  const lines = [
    csvLine(['Report Type', reportType]),
    csvLine(['Generated At', new Date().toISOString()]),
    csvLine(['Period Start', meta.startDate || 'All time']),
    csvLine(['Period End', meta.endDate || 'All time']),
    ...summary.map((s) => csvLine(s)),
    '',
    csvLine(headers),
    ...rows.map((r) => csvLine(r)),
  ];
  // BOM so Excel opens UTF-8 (e.g. names, ₹) correctly.
  const csvContent = `﻿${lines.join('\r\n')}\r\n`;

  await safeAudit(req, 'Report Exported', { reportType, format, rows: rows.length, ...meta });

  const stamp = ymd(new Date());
  const safeType = reportType.replace(/[^a-z0-9_-]/gi, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="Cosmoplanet_${safeType}_Report_${stamp}.csv"`);
  return res.status(HTTP_STATUS.OK).send(csvContent);
});

module.exports = {
  getDashboardAnalytics,
  getRevenueReport,
  getPatientReport,
  getDoctorReport,
  getMedicineReport,
  getInventoryReport,
  getPurchaseReport,
  getPaymentReport,
  exportReport,
};
