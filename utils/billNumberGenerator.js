const Bill = require('../models/Bill');
const { nextSequence, maxFromField } = require('./sequence');

// Format: INV-000001 (global, atomic counter seeded from the highest existing number).
const generateBillNumber = async () => {
  const seq = await nextSequence('billNumber', () => maxFromField(Bill, 'billNumber', /^INV-(\d+)$/));
  return `INV-${String(seq).padStart(6, '0')}`;
};

module.exports = generateBillNumber;
