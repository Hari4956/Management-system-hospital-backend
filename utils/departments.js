const Department = require('../models/Department');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const { escapeRegex } = require('./escapeRegex');

const { departmentKey } = Department;

// Offered on a new installation (and to an existing one the first time departments are managed).
const DEFAULT_DEPARTMENTS = [
  'Administration',
  'Reception & Billing',
  'General Medicine',
  'Pharmacy',
  'Pediatrics',
  'Emergency & ICU',
  'Cardiology',
  'Orthopedics',
  'Laboratory & Diagnostics',
];

/** Matches a stored department text equal to `name`, ignoring case and extra spaces. */
const departmentMatcher = (name) => {
  const words = departmentKey(name).split(' ').filter(Boolean).map(escapeRegex);
  return new RegExp(`^\\s*${words.join('\\s+')}\\s*$`, 'i');
};

/**
 * Check a department chosen for a staff member and return its canonical spelling.
 * `current` is the person's existing department: keeping it is allowed even if it is now Inactive.
 * Returns { name } or { error }.
 */
const resolveDepartment = async (value, { current } = {}) => {
  const key = departmentKey(value);
  if (!key) return { error: 'Department is required' };
  const dept = await Department.findOne({ nameKey: key }).select('name status').lean();
  if (!dept) {
    if (current !== undefined && departmentKey(current) === key) return { name: String(current).trim() };
    if ((await Department.estimatedDocumentCount()) === 0) return { name: String(value).trim() };
    return { error: `Department "${String(value).trim()}" does not exist. Add it under Departments first.` };
  }
  if (dept.status !== 'Active' && !(current !== undefined && departmentKey(current) === key)) {
    return { error: `Department "${dept.name}" is inactive. Choose another department or reactivate it.` };
  }
  return { name: dept.name };
};

/** Map of department key -> number of documents in `Model` using it. */
const usageByKey = async (Model) => {
  const rows = await Model.aggregate([
    { $match: { department: { $type: 'string', $ne: '' } } },
    { $group: { _id: { $toLower: { $trim: { input: '$department' } } }, n: { $sum: 1 } } },
  ]);
  const map = new Map();
  for (const r of rows) {
    const key = departmentKey(r._id);
    map.set(key, (map.get(key) || 0) + r.n);
  }
  return map;
};

/**
 * Startup sync (idempotent): on first run the list is filled with the defaults plus every
 * department already used by staff or appointments; afterwards any department a staff member
 * is in but the list lacks (e.g. added by an older version) is added, so nobody is orphaned.
 * Returns the number of departments created.
 */
const syncDepartments = async () => {
  const firstRun = (await Department.estimatedDocumentCount()) === 0;
  const names = new Map(); // key -> display name (first spelling seen wins)
  const add = (n) => {
    const key = departmentKey(n);
    if (key && !names.has(key)) names.set(key, String(n).trim().replace(/\s+/g, ' ').slice(0, 60));
  };
  if (firstRun) DEFAULT_DEPARTMENTS.forEach(add);
  (await User.distinct('department')).forEach(add);
  if (firstRun) (await Appointment.distinct('department')).forEach(add);

  let created = 0;
  for (const [key, name] of names) {
    const res = await Department.updateOne(
      { nameKey: key },
      { $setOnInsert: { name, nameKey: key, description: '', status: 'Active' } },
      { upsert: true }
    );
    if (res.upsertedCount) created += 1;
  }
  return created;
};

module.exports = { DEFAULT_DEPARTMENTS, departmentKey, departmentMatcher, resolveDepartment, usageByKey, syncDepartments };
