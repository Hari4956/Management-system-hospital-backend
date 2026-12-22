/**
 * Prescription → pharmacy hand-off.
 *
 * A prescription's dispense status is derived from the (non-cancelled) bills raised against
 * its consultation: if every prescribed medicine has been billed it is "Dispensed", if only
 * some have it is "Partially Dispensed", and if none have it falls back to "Pending" (or stays
 * "Not Collected" when the pharmacist closed it that way).
 *
 * Prescriptions are free text while bills reference the catalogue, so medicines are compared
 * by name (case and spacing insensitive). A substituted brand therefore shows as "Partially
 * Dispensed"; the pharmacist can close it by hand from the queue.
 */
const Prescription = require('../models/Prescription');
const Bill = require('../models/Bill');
const BillItem = require('../models/BillItem');

const normName = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Recompute and store the dispense status of the prescription attached to a consultation.
 * Never throws (billing must not fail because of this bookkeeping); returns the updated
 * prescription (lean) or null.
 */
const syncPrescriptionDispense = async (consultationId, userId = null) => {
  try {
    if (!consultationId) return null;
    const rx = await Prescription.findOne({ consultationId }).select('medicines dispenseStatus dispensedAt dispensedBy').lean();
    if (!rx || !Array.isArray(rx.medicines) || rx.medicines.length === 0) return null;

    const bills = await Bill.find({ consultationId, status: { $ne: 'Cancelled' } })
      .select('_id createdAt createdBy')
      .sort({ createdAt: 1 })
      .lean();
    const items = bills.length
      ? await BillItem.find({ billId: { $in: bills.map((b) => b._id) }, itemType: 'Medicine', quantity: { $gt: 0 } })
          .populate('medicineId', 'medicineName')
          .select('medicineId billId')
          .lean()
      : [];

    const dispensedNames = new Set(items.filter((i) => i.medicineId).map((i) => normName(i.medicineId.medicineName)));
    const prescribed = [...new Set(rx.medicines.map((m) => normName(m.medicineName)).filter(Boolean))];
    const covered = prescribed.filter((n) => dispensedNames.has(n)).length;

    let set;
    if (items.length === 0) {
      // Nothing billed (yet, or any more after a cancellation).
      if (rx.dispenseStatus === 'Not Collected') return rx;
      set = { dispenseStatus: 'Pending', dispensedAt: null, dispensedBy: null };
    } else {
      const firstBill = bills.find((b) => items.some((i) => String(i.billId) === String(b._id))) || bills[0];
      set = {
        dispenseStatus: prescribed.length > 0 && covered === prescribed.length ? 'Dispensed' : 'Partially Dispensed',
        dispensedAt: firstBill.createdAt,
        dispensedBy: firstBill.createdBy || userId || null,
        dispenseNote: '',
      };
    }

    return await Prescription.findOneAndUpdate({ _id: rx._id }, { $set: set }, { new: true }).lean();
  } catch (err) {
    console.error('[Prescriptions] Could not update dispense status:', err.message);
    return null;
  }
};

module.exports = { syncPrescriptionDispense, normName };
