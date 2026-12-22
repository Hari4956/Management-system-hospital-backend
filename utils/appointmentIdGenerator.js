const Appointment = require('../models/Appointment');
const { nextSequence, maxFromField } = require('./sequence');

/**
 * Atomically generate the next APT-000001 style id.
 * Uses a Counter document (seeded once from the highest existing id) so
 * concurrent requests can never receive the same number.
 */
const generateAppointmentId = async () => {
  const num = await nextSequence('appointment', () => maxFromField(Appointment, 'appointmentId', /^APT-(\d+)$/));
  return `APT-${String(num).padStart(6, '0')}`;
};

module.exports = generateAppointmentId;
