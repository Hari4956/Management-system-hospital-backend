const Purchase = require('../models/Purchase');
const { nextSequence, maxFromField } = require('./sequence');

// Format: PUR-000001 (global, atomic counter seeded from the highest existing number).
const generatePurchaseNumber = async () => {
  const seq = await nextSequence('purchaseNumber', () =>
    maxFromField(Purchase, 'purchaseNumber', /^PUR-(\d+)$/)
  );
  return `PUR-${String(seq).padStart(6, '0')}`;
};

module.exports = generatePurchaseNumber;
