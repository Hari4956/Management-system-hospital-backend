const Patient = require('../models/Patient');
const { nextSequence, maxFromField } = require('./sequence');

/**
 * Atomically generate the next PAT-000001 style id.
 * Uses a Counter document (seeded once from the highest existing id) so
 * concurrent requests can never receive the same number.
 */
const generatePatientId = async () => {
  const num = await nextSequence('patient', () => maxFromField(Patient, 'patientId', /^PAT-(\d+)$/));
  return `PAT-${String(num).padStart(6, '0')}`;
};

module.exports = generatePatientId;
