const Counter = require('../models/Counter');

const initialised = new Set();

/** Forget which sequences were seeded, so they re-sync from data (used after a restore). */
const resetSequenceCache = () => initialised.clear();

/**
 * Atomically get the next number in a named sequence.
 *
 * @param {string} name            sequence name, e.g. 'patient' or 'bill-20261203'
 * @param {() => Promise<number>} [getCurrentMax]  returns the highest number already used
 *        in existing data; called once per process so the counter never re-issues an
 *        existing number (safe for databases created before counters existed).
 */
const nextSequence = async (name, getCurrentMax) => {
  if (!initialised.has(name) && typeof getCurrentMax === 'function') {
    const currentMax = Number(await getCurrentMax()) || 0;
    // $max is atomic and idempotent: it only ever raises the counter.
    await Counter.updateOne({ _id: name }, { $max: { seq: currentMax } }, { upsert: true });
    initialised.add(name);
  }
  const doc = await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return doc.seq;
};

/**
 * Helper for "PREFIX-000123" style ids: finds the highest numeric suffix in `field`
 * of `Model` matching `regex` (whose first capture group is the number).
 */
const maxFromField = async (Model, field, regex, filter = {}) => {
  const docs = await Model.find({ ...filter, [field]: { $regex: regex } }).select(field).lean();
  let max = 0;
  for (const d of docs) {
    const m = String(d[field] || '').match(regex);
    const n = m ? parseInt(m[1], 10) : NaN;
    if (!isNaN(n) && n > max) max = n;
  }
  return max;
};

module.exports = { nextSequence, maxFromField, resetSequenceCache };
