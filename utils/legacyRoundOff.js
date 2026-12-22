/**
 * Bills saved before round-off was applied (roundOffApplied false) can be left with a paise
 * balance, e.g. total ₹1235.20, paid ₹1235, due ₹0.20. An open bill of that kind is rounded to
 * the nearest rupee, exactly as a new bill would be, when Settings → Tax "Round off" is on.
 *
 * Left as they are: fully paid bills, cancelled/returned bills, bills with returns, and bills
 * where the patient has already paid more than the rounded total (rounding would owe them money).
 */
const Bill = require('../models/Bill');
const AuditLog = require('../models/AuditLog');
const { getTaxSettings, roundToRupee } = require('./taxSettings');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const CLOSED = ['Cancelled', 'Returned'];

/** Round one bill (a lean object as stored). Returns the updated bill, or null if left alone. */
const roundLegacyBill = async (b) => {
  if (!b || b.roundOffApplied || CLOSED.includes(b.status)) return null;
  if ((b.refundAmount || 0) !== 0) return null;
  const exact = round2(b.grandTotal || 0);
  const { total, roundOff } = roundToRupee(exact);
  if (roundOff === 0) return null;
  const paid = round2(b.paidAmount || 0);
  if (!(paid < exact) || paid > total) return null;

  const balance = round2(total - paid);
  const paymentStatus = balance <= 0 ? 'Paid' : paid > 0 ? 'Partially Paid' : 'Pending';
  // Compare-and-set: skip if a payment, return or cancellation changed the bill meanwhile.
  return Bill.findOneAndUpdate(
    {
      _id: b._id,
      roundOffApplied: { $ne: true },
      grandTotal: b.grandTotal,
      paidAmount: b.paidAmount ?? null,
      refundAmount: b.refundAmount ?? null,
      status: { $nin: CLOSED },
    },
    { $set: { grandTotal: total, roundOff, roundOffApplied: true, netAmount: total, balanceAmount: balance, paymentStatus } },
    { new: true }
  );
};

/** Round every open legacy bill (startup). Does nothing while round-off is switched off. */
const roundLegacyBills = async () => {
  const tax = await getTaxSettings();
  if (!tax.roundOff) return 0;
  const candidates = await Bill.find({
    roundOffApplied: { $ne: true },
    status: { $nin: CLOSED },
    balanceAmount: { $gt: 0 },
  }).lean();
  const changed = [];
  for (const b of candidates) {
    const updated = await roundLegacyBill(b);
    if (updated) changed.push({ billNumber: b.billNumber, from: b.grandTotal, to: updated.grandTotal });
  }
  if (changed.length) {
    try {
      await AuditLog.create({ action: 'Bills Rounded Off', details: { reason: 'Round off enabled in Tax Settings', bills: changed } });
    } catch (e) {
      console.error('[RoundOff] Audit log write failed:', e.message);
    }
  }
  return changed.length;
};

module.exports = { roundLegacyBill, roundLegacyBills };
