const Supplier = require('../models/Supplier');
const { nextSequence, maxFromField } = require('./sequence');

/**
 * Atomically generate the next SUP-000001 style id.
 * Uses a Counter document (seeded once from the highest existing id) so
 * concurrent requests can never receive the same number.
 */
const generateSupplierId = async () => {
  const num = await nextSequence('supplier', () => maxFromField(Supplier, 'supplierId', /^SUP-(\d+)$/));
  return `SUP-${String(num).padStart(6, '0')}`;
};

module.exports = generateSupplierId;
