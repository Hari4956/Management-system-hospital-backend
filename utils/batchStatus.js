/**
 * Batch status (Active / Low Stock / Expiring / Expired / Out of Stock) is derived from
 * quantity, expiry date and the medicine's minimum stock. It is stored on the batch so lists
 * can filter by it, so it must be recomputed whenever quantity changes and periodically for
 * the passage of time (a batch becomes "Expiring" or "Expired" without any write).
 */
const Inventory = require('../models/Inventory');

const DAY_MS = 24 * 60 * 60 * 1000;

const calculateBatchStatus = (expiryDate, availableQty, minStock = 50) => {
  if ((Number(availableQty) || 0) <= 0) return 'Out of Stock';
  const now = Date.now();
  const exp = new Date(expiryDate).getTime();
  if (Number.isFinite(exp) && exp < now) return 'Expired';
  if (Number.isFinite(exp) && Math.ceil((exp - now) / DAY_MS) <= 30) return 'Expiring';
  if (availableQty < (Number.isFinite(Number(minStock)) ? Number(minStock) : 50)) return 'Low Stock';
  return 'Active';
};

/** Recompute and store the status of one batch. Never touches quantities. */
const refreshBatchStatus = async (inventoryId) => {
  try {
    const batch = await Inventory.findById(inventoryId).populate('medicineId', 'minimumStock').lean();
    if (!batch) return null;
    const status = calculateBatchStatus(batch.expiryDate, batch.availableQuantity, batch.medicineId?.minimumStock ?? 50);
    if (status !== batch.status) await Inventory.updateOne({ _id: batch._id }, { $set: { status } });
    return status;
  } catch (err) {
    console.warn('[BatchStatus] refresh failed:', err.message);
    return null;
  }
};

/** Recompute every batch (used by reports and the periodic job). Returns number changed. */
const refreshAllBatchStatuses = async () => {
  const batches = await Inventory.find({}, 'expiryDate availableQuantity status medicineId')
    .populate('medicineId', 'minimumStock')
    .lean();
  const ops = [];
  for (const b of batches) {
    const status = calculateBatchStatus(b.expiryDate, b.availableQuantity, b.medicineId?.minimumStock ?? 50);
    if (status !== b.status) ops.push({ updateOne: { filter: { _id: b._id }, update: { $set: { status } } } });
  }
  if (ops.length) await Inventory.bulkWrite(ops, { ordered: false });
  return ops.length;
};

module.exports = { calculateBatchStatus, refreshBatchStatus, refreshAllBatchStatuses };
