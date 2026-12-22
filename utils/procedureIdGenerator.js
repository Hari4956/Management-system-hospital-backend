const Procedure = require('../models/Procedure');
const { nextSequence, maxFromField } = require('./sequence');

/**
 * Atomically generate the next PROC-000001 style id.
 * Uses a Counter document (seeded once from the highest existing id) so
 * concurrent requests can never receive the same number.
 */
const generateProcedureId = async () => {
  const num = await nextSequence('procedure', () => maxFromField(Procedure, 'procedureId', /^PROC-(\d+)$/));
  return `PROC-${String(num).padStart(6, '0')}`;
};

module.exports = generateProcedureId;
