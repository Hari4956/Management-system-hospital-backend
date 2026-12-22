/**
 * Small idempotent schema migrations run at startup (safe to run on every boot).
 */
const Purchase = require('../models/Purchase');
const Prescription = require('../models/Prescription');
const Bill = require('../models/Bill');
const { syncPrescriptionDispense } = require('../utils/prescriptionDispense');
const { roundLegacyBills } = require('../utils/legacyRoundOff');
const { syncDepartments } = require('../utils/departments');

const OLD_PURCHASE_INVOICE_INDEX = 'supplierId_1_invoiceNumber_1';

const runMigrations = async () => {
  // Purchases: the old unique index (supplier + invoice) blocked re-entering an invoice after
  // its purchase was cancelled. Replace it with the index that includes cancelledAt.
  try {
    const indexes = await Purchase.collection.indexes();
    if (indexes.some((i) => i.name === OLD_PURCHASE_INVOICE_INDEX)) {
      await Purchase.createIndexes(); // build the new index first, then drop the old one
      await Purchase.collection.dropIndex(OLD_PURCHASE_INVOICE_INDEX);
      console.log('[Migrations] Purchase invoice index updated (cancelled purchases no longer block invoice numbers)');
    }
  } catch (err) {
    console.warn('[Migrations] Purchase invoice index update skipped:', err.message);
  }

  // Prescriptions written before the pharmacy queue existed have no dispenseStatus. Older ones
  // are closed (Dispensed if they were billed, otherwise Not Collected) so the queue does not
  // fill with history; today's are worked out from their bills like any new prescription.
  try {
    const legacy = await Prescription.find({ dispenseStatus: { $exists: false } }).select('_id consultationId createdAt').lean();
    if (legacy.length) {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const firstBill = new Map(
        (
          await Bill.aggregate([
            { $match: { consultationId: { $in: legacy.map((p) => p.consultationId) }, status: { $ne: 'Cancelled' } } },
            { $sort: { createdAt: 1 } },
            { $group: { _id: '$consultationId', createdAt: { $first: '$createdAt' }, createdBy: { $first: '$createdBy' } } },
          ])
        ).map((b) => [String(b._id), b])
      );
      const counts = { dispensed: 0, notCollected: 0, recent: 0 };
      for (const p of legacy) {
        const bill = firstBill.get(String(p.consultationId));
        if (p.createdAt >= startOfToday) {
          await Prescription.updateOne({ _id: p._id, dispenseStatus: { $exists: false } }, { $set: { dispenseStatus: 'Pending' } });
          await syncPrescriptionDispense(p.consultationId);
          counts.recent += 1;
        } else if (bill) {
          await Prescription.updateOne(
            { _id: p._id, dispenseStatus: { $exists: false } },
            { $set: { dispenseStatus: 'Dispensed', dispensedAt: bill.createdAt, dispensedBy: bill.createdBy || null } }
          );
          counts.dispensed += 1;
        } else {
          await Prescription.updateOne(
            { _id: p._id, dispenseStatus: { $exists: false } },
            { $set: { dispenseStatus: 'Not Collected', dispenseNote: 'Written before the pharmacy queue was enabled' } }
          );
          counts.notCollected += 1;
        }
      }
      console.log(
        `[Migrations] Pharmacy queue: ${legacy.length} existing prescription(s) classified ` +
          `(${counts.dispensed} dispensed, ${counts.notCollected} not collected, ${counts.recent} from today)`
      );
    }
  } catch (err) {
    console.warn('[Migrations] Prescription dispense status backfill skipped:', err.message);
  }

  // Open bills saved before round-off was applied: round them so no paise balance (₹0.20) remains.
  try {
    const n = await roundLegacyBills();
    if (n) console.log(`[Migrations] Round off: ${n} open bill(s) rounded to the nearest rupee`);
  } catch (err) {
    console.warn('[Migrations] Bill round-off skipped:', err.message);
  }

  // Departments became a managed list: fill it from the defaults and the departments in use.
  try {
    const n = await syncDepartments();
    if (n) console.log(`[Migrations] Departments: ${n} department(s) added to the managed list`);
  } catch (err) {
    console.warn('[Migrations] Department sync skipped:', err.message);
  }
};

module.exports = runMigrations;
