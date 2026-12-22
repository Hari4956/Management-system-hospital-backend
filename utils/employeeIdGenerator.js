const User = require('../models/User');
const { nextSequence, maxFromField } = require('./sequence');

const EMPLOYEE_ID_REGEX = /^EMP-(\d+)$/;

/**
 * Atomically generate the next employee id (EMP-1001, EMP-1002, ...).
 * The counter is initialised from the highest existing id so numbers are never reused.
 */
const generateEmployeeId = async () => {
  const seq = await nextSequence('employee', async () => {
    const max = await maxFromField(User, 'employeeId', EMPLOYEE_ID_REGEX);
    return Math.max(max, 1000); // first id issued is EMP-1001
  });
  return `EMP-${seq}`;
};

module.exports = generateEmployeeId;
