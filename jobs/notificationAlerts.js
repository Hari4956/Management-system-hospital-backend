/**
 * Periodic alert generation (low stock, expiry, pending payments, follow-ups).
 * Runs once right after the DB connects, then every 30 minutes. Each alert carries a
 * per-day dedupeKey, so re-runs (and restarts) refresh content instead of duplicating.
 */
const mongoose = require('mongoose');
const Medicine = require('../models/Medicine');
const Inventory = require('../models/Inventory');
const Bill = require('../models/Bill');
const Consultation = require('../models/Consultation');
const Patient = require('../models/Patient');
const { notifyMany, DAY_MS } = require('../utils/notificationService');
const { refreshAllBatchStatuses } = require('../utils/batchStatus');

const INTERVAL_MS = 30 * 60 * 1000;
const EXPIRY_WINDOW_DAYS = 30;
const MAX_ITEM_ALERTS = 50; // per category per run; the rest are rolled into one summary
// Alerts go to anyone whose role holds the permission for that work (Admin sees all), so a
// custom role such as "Receptionist & Pharmacist" gets both the stock and the billing alerts.
const STOCK_AUDIENCE = ['inventory.view'];
const BILLING_AUDIENCE = ['payments.view'];
const FRONT_DESK_AUDIENCE = ['appointments.create'];

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const startOfDay = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const fmtDate = (d) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
const inr = (n) => `₹${(Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const medLabel = (m) => [m.medicineName, m.strength].filter(Boolean).join(' ');

const isConnected = () => mongoose.connection.readyState === 1;

// ─── Low stock ──────────────────────────────────────────────
const buildLowStockAlerts = async (now, today) => {
  const rows = await Medicine.aggregate([
    { $match: { status: 'Active' } },
    {
      $lookup: {
        from: Inventory.collection.name,
        let: { mid: '$_id' },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$medicineId', '$$mid'] }, { $gt: ['$expiryDate', now] }] } } },
          { $group: { _id: null, qty: { $sum: '$availableQuantity' } } },
        ],
        as: 'stockAgg',
      },
    },
    { $addFields: { stock: { $ifNull: [{ $arrayElemAt: ['$stockAgg.qty', 0] }, 0] }, minimumStock: { $ifNull: ['$minimumStock', 0] } } },
    { $match: { $expr: { $lte: ['$stock', '$minimumStock'] } } },
    { $sort: { stock: 1, medicineName: 1 } },
    { $project: { medicineName: 1, strength: 1, unit: 1, minimumStock: 1, stock: 1 } },
  ]);

  // Each alert is regenerated daily under a new per-day key, so it must expire at the end of
  // its own day — otherwise yesterday's copy shows next to today's.
  const expiresAt = new Date(startOfDay(now).getTime() + DAY_MS);
  const alerts = rows.slice(0, MAX_ITEM_ALERTS).map((m) => {
    const out = m.stock <= 0;
    return {
      type: 'Low Stock Alert',
      title: out ? `Out of stock: ${medLabel(m)}` : `Low stock: ${medLabel(m)}`,
      message: out
        ? `${medLabel(m)} has no usable stock left (reorder level ${m.minimumStock}).`
        : `${medLabel(m)} has ${m.stock} ${m.unit || 'units'} available, at or below the reorder level of ${m.minimumStock}.`,
      severity: out ? 'critical' : 'warning',
      link: '/inventory',
      audiencePermissions: STOCK_AUDIENCE,
      dedupeKey: `lowstock:${m._id}:${today}`,
      expiresAt,
      meta: { medicineId: String(m._id), stock: m.stock, reorderLevel: m.minimumStock },
    };
  });
  if (rows.length > MAX_ITEM_ALERTS) {
    alerts.push({
      type: 'Low Stock Alert',
      title: `${rows.length} medicines are low on stock`,
      message: `${rows.length - MAX_ITEM_ALERTS} more medicines are at or below their reorder level. Review the inventory.`,
      severity: 'warning',
      link: '/inventory',
      audiencePermissions: STOCK_AUDIENCE,
      dedupeKey: `lowstock:summary:${today}`,
      expiresAt,
      meta: { count: rows.length },
    });
  }
  return alerts;
};

// ─── Expiry ─────────────────────────────────────────────────
const buildExpiryAlerts = async (now, today) => {
  const horizon = new Date(now.getTime() + EXPIRY_WINDOW_DAYS * DAY_MS);
  const match = { availableQuantity: { $gt: 0 }, expiryDate: { $lte: horizon } };
  const [batches, total] = await Promise.all([
    Inventory.find(match)
      .sort({ expiryDate: 1 })
      .limit(MAX_ITEM_ALERTS)
      .populate('medicineId', 'medicineName strength')
      .select('medicineId batchNumber expiryDate availableQuantity')
      .lean(),
    Inventory.countDocuments(match),
  ]);

  // Each alert is regenerated daily under a new per-day key, so it must expire at the end of
  // its own day — otherwise yesterday's copy shows next to today's.
  const expiresAt = new Date(startOfDay(now).getTime() + DAY_MS);
  const alerts = batches.map((b) => {
    const med = b.medicineId && typeof b.medicineId === 'object' ? medLabel(b.medicineId) : 'Unknown medicine';
    const daysLeft = Math.ceil((new Date(b.expiryDate).getTime() - now.getTime()) / DAY_MS);
    const expired = daysLeft <= 0;
    let title;
    if (expired) title = `Expired batch in stock: ${med}`;
    else if (daysLeft === 1) title = `${med} expires tomorrow`;
    else title = `${med} expires in ${daysLeft} days`;
    return {
      type: 'Medicine Expiry Alert',
      title,
      message: expired
        ? `Batch ${b.batchNumber} expired on ${fmtDate(b.expiryDate)} and still has ${b.availableQuantity} units in stock. Remove or return it.`
        : `Batch ${b.batchNumber} (${b.availableQuantity} units) expires on ${fmtDate(b.expiryDate)}.`,
      severity: expired || daysLeft <= 7 ? 'critical' : 'warning',
      link: '/inventory',
      audiencePermissions: STOCK_AUDIENCE,
      dedupeKey: `expiry:${b._id}:${today}`,
      expiresAt,
      meta: { inventoryId: String(b._id), batchNumber: b.batchNumber, expiryDate: b.expiryDate, daysLeft },
    };
  });
  if (total > MAX_ITEM_ALERTS) {
    alerts.push({
      type: 'Medicine Expiry Alert',
      title: `${total} batches expire within ${EXPIRY_WINDOW_DAYS} days`,
      message: `${total - MAX_ITEM_ALERTS} more batches with stock are expired or expiring soon. Review the inventory.`,
      severity: 'warning',
      link: '/inventory',
      audiencePermissions: STOCK_AUDIENCE,
      dedupeKey: `expiry:summary:${today}`,
      expiresAt,
      meta: { count: total },
    });
  }
  return alerts;
};

// ─── Pending payments ───────────────────────────────────────
const buildPendingPaymentAlerts = async (now, today) => {
  const [agg] = await Bill.aggregate([
    { $match: { balanceAmount: { $gt: 0 }, status: { $nin: ['Cancelled', 'Draft', 'Returned'] } } },
    { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$balanceAmount' }, oldest: { $min: '$createdAt' } } },
  ]);
  if (!agg || !agg.count) return [];
  return [
    {
      type: 'Pending Payments',
      title: `${agg.count} bill${agg.count === 1 ? '' : 's'} with pending payment`,
      message: `${inr(agg.total)} is outstanding across ${agg.count} bill${agg.count === 1 ? '' : 's'}${agg.oldest ? ` (oldest from ${fmtDate(agg.oldest)})` : ''}.`,
      severity: 'warning',
      link: '/billing',
      audiencePermissions: BILLING_AUDIENCE,
      dedupeKey: `pendingpay:${today}`,
      expiresAt: new Date(startOfDay(now).getTime() + DAY_MS),
      meta: { count: agg.count, total: Math.round(agg.total * 100) / 100 },
    },
  ];
};

// ─── Follow-up reminders ────────────────────────────────────
const buildFollowUpAlerts = async (now, today) => {
  const todayStart = startOfDay(now);
  const tomorrowStart = new Date(todayStart.getTime() + DAY_MS);
  const windowEnd = new Date(todayStart.getTime() + 2 * DAY_MS);

  const consultations = await Consultation.find({ 'followUp.date': { $gte: todayStart, $lt: windowEnd } })
    .sort({ 'followUp.date': 1 })
    .limit(500)
    .select('patientId doctorId followUp')
    .populate({ path: 'patientId', model: Patient, select: 'firstName lastName patientId' })
    .lean();
  if (!consultations.length) return [];

  const name = (p) => (p && typeof p === 'object' ? [p.firstName, p.lastName].filter(Boolean).join(' ') || 'A patient' : 'A patient');
  const when = (d) => (new Date(d) < tomorrowStart ? 'today' : 'tomorrow');

  const alerts = consultations
    .filter((c) => c.doctorId)
    .map((c) => ({
      type: 'Follow-up Reminder',
      title: `Follow-up ${when(c.followUp.date)}: ${name(c.patientId)}`,
      message: `${name(c.patientId)} is due for a follow-up visit ${when(c.followUp.date)} (${fmtDate(c.followUp.date)}).${c.followUp.remarks ? ` Note: ${c.followUp.remarks}` : ''}`,
      severity: when(c.followUp.date) === 'today' ? 'warning' : 'info',
      link: '/appointments',
      createdFor: c.doctorId,
      dedupeKey: `followup:${c._id}:${today}`,
      expiresAt: new Date(todayStart.getTime() + DAY_MS),
      meta: { consultationId: String(c._id), followUpDate: c.followUp.date },
    }));

  // One daily summary for the front desk instead of one broadcast per patient.
  const dueToday = consultations.filter((c) => when(c.followUp.date) === 'today');
  const dueTomorrow = consultations.length - dueToday.length;
  const names = consultations.slice(0, 5).map((c) => `${name(c.patientId)} (${when(c.followUp.date)})`);
  alerts.push({
    type: 'Follow-up Reminder',
    title: `${consultations.length} follow-up visit${consultations.length === 1 ? '' : 's'} due`,
    message: `${dueToday.length} due today, ${dueTomorrow} due tomorrow: ${names.join(', ')}${consultations.length > 5 ? ', …' : ''}. Book appointments if not already scheduled.`,
    severity: dueToday.length ? 'warning' : 'info',
    link: '/appointments',
    audiencePermissions: FRONT_DESK_AUDIENCE,
    dedupeKey: `followup:summary:${today}`,
    expiresAt: new Date(todayStart.getTime() + DAY_MS),
    meta: { today: dueToday.length, tomorrow: dueTomorrow },
  });
  return alerts;
};

let running = false;

/** Run every alert check once. Skips silently when the DB is not connected. */
const runAlertChecks = async () => {
  if (running || !isConnected()) return null;
  running = true;
  const now = new Date();
  const today = dayKey(now);
  const summary = {};
  try {
    // Batches become "Expiring"/"Expired" with time alone: keep stored statuses current.
    try {
      summary.batchStatusesUpdated = await refreshAllBatchStatuses();
    } catch (e) {
      console.warn('[Alerts] batch status refresh failed:', e.message);
    }
    const builders = {
      lowStock: buildLowStockAlerts,
      expiry: buildExpiryAlerts,
      pendingPayments: buildPendingPaymentAlerts,
      followUps: buildFollowUpAlerts,
    };
    for (const [key, build] of Object.entries(builders)) {
      try {
        const alerts = await build(now, today);
        summary[key] = { alerts: alerts.length, ...(await notifyMany(alerts)) };
      } catch (err) {
        summary[key] = { error: err.message };
        console.error(`[Notifications] ${key} check failed: ${err.message}`);
      }
    }
    console.log(`[Notifications] Alert checks done: ${JSON.stringify(summary)}`);
    return summary;
  } finally {
    running = false;
  }
};

let timer = null;

/** Start the job: one run now, then every 30 minutes (timer does not keep the process alive). */
const startNotificationAlertJob = () => {
  if (timer) return;
  runAlertChecks().catch((err) => console.error(`[Notifications] alert job failed: ${err.message}`));
  timer = setInterval(() => {
    runAlertChecks().catch((err) => console.error(`[Notifications] alert job failed: ${err.message}`));
  }, INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
};

const stopNotificationAlertJob = () => {
  if (timer) clearInterval(timer);
  timer = null;
};

module.exports = { runAlertChecks, startNotificationAlertJob, stopNotificationAlertJob };
