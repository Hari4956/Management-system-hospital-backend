/**
 * Short-lived named lock stored in the Counter collection (works without replica-set
 * transactions). Used to serialise "check then insert" sections such as booking a slot.
 *
 *   await withLock(`book-${doctorId}-${day}`, async () => { ...check...; ...insert... });
 *
 * A lock left behind by a crashed request expires after LOCK_TTL_MS.
 */
const Counter = require('../models/Counter');

const LOCK_TTL_MS = 10000;
const WAIT_STEP_MS = 40;
const MAX_WAIT_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tryAcquire = async (name) => {
  const now = Date.now();
  try {
    await Counter.findOneAndUpdate(
      { _id: name, seq: { $lt: now - LOCK_TTL_MS } },
      { $set: { seq: now } },
      { upsert: true, new: true }
    );
    return now;
  } catch (err) {
    if (err && err.code === 11000) return null; // held by another request
    throw err;
  }
};

const release = async (name, stamp) => {
  try {
    await Counter.updateOne({ _id: name, seq: stamp }, { $set: { seq: 0 } });
  } catch (e) {
    console.warn('[Mutex] release failed:', e.message);
  }
};

class LockTimeoutError extends Error {}

/** Run fn while holding the named lock (waits up to MAX_WAIT_MS for it). */
const withLock = async (name, fn) => {
  const started = Date.now();
  let stamp = await tryAcquire(name);
  while (!stamp) {
    if (Date.now() - started > MAX_WAIT_MS) {
      throw new LockTimeoutError('The system is busy with another booking for this doctor. Please try again.');
    }
    await sleep(WAIT_STEP_MS + Math.floor(Math.random() * WAIT_STEP_MS));
    stamp = await tryAcquire(name);
  }
  try {
    return await fn();
  } finally {
    await release(name, stamp);
  }
};

module.exports = { withLock, LockTimeoutError };
