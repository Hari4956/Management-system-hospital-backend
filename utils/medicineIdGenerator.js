const Medicine = require('../models/Medicine');
const { nextSequence, maxFromField } = require('./sequence');

/**
 * Atomically generate the next MED-000001 style id.
 * Uses a Counter document (seeded once from the highest existing id) so
 * concurrent requests can never receive the same number.
 */
const generateMedicineId = async () => {
  const num = await nextSequence('medicine', () => maxFromField(Medicine, 'medicineId', /^MED-(\d+)$/));
  return `MED-${String(num).padStart(6, '0')}`;
};

module.exports = generateMedicineId;
