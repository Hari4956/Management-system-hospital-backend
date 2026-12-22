const mongoose = require('mongoose');
const Appointment = require('../models/Appointment');
const Counter = require('../models/Counter');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');

const PATIENT_FIELDS = 'patientId firstName lastName phone age bloodGroup';
const DOCTOR_FIELDS = 'name department';
const LOCK_TTL_MS = 15000;

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));

const dayBounds = (input) => {
  const d = input ? new Date(input) : new Date();
  if (isNaN(d.getTime())) return null;
  const start = new Date(d);
  start.setHours(0, 0, 0, 0);
  const end = new Date(d);
  end.setHours(23, 59, 59, 999);
  return { start, end };
};

const dayKey = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

/**
 * Resolve whose queue is being operated on. Doctors always operate on their own queue;
 * other roles must name a doctor for queue mutations (tokens are per doctor per day).
 * Returns { doctorId } or { error }.
 */
const resolveDoctor = (req, rawDoctorId, required) => {
  if (req.user.role === 'Doctor') return { doctorId: String(req.user.id) };
  if (rawDoctorId === undefined || rawDoctorId === null || rawDoctorId === '' || rawDoctorId === 'all') {
    return required ? { error: 'doctorId is required to manage a token queue' } : { doctorId: null };
  }
  if (!isValidId(rawDoctorId)) return { error: 'Invalid doctorId' };
  return { doctorId: String(rawDoctorId) };
};

/**
 * Short-lived per-queue mutex stored in the Counter collection so concurrent
 * "next" calls for the same doctor/day are serialised (no skipped or double-called tokens).
 */
const acquireQueueLock = async (name) => {
  const now = Date.now();
  try {
    await Counter.findOneAndUpdate(
      { _id: name, seq: { $lt: now - LOCK_TTL_MS } },
      { $set: { seq: now } },
      { upsert: true, new: true }
    );
    return now;
  } catch (err) {
    if (err && err.code === 11000) return null; // lock held by another request
    throw err;
  }
};

const releaseQueueLock = async (name, stamp) => {
  try {
    await Counter.updateOne({ _id: name, seq: stamp }, { $set: { seq: 0 } });
  } catch (e) {
    console.warn('[TokenQueue] lock release failed:', e.message);
  }
};

// GET /api/v1/tokens/current
const getCurrentToken = async (req, res, next) => {
  try {
    const { doctorId: rawDoctorId, date } = req.query;

    const bounds = dayBounds(date ? String(date) : undefined);
    if (!bounds) {
      return sendError(res, 'Invalid date', null, HTTP_STATUS.BAD_REQUEST);
    }

    const { doctorId, error } = resolveDoctor(req, rawDoctorId, false);
    if (error) {
      return sendError(res, error, null, HTTP_STATUS.BAD_REQUEST);
    }

    const query = { appointmentDate: { $gte: bounds.start, $lte: bounds.end } };
    if (doctorId) query.doctorId = doctorId;

    const [inConsultation, waitingList, completedCount, totalCount] = await Promise.all([
      Appointment.findOne({ ...query, status: 'In Consultation' })
        .populate('patientId', PATIENT_FIELDS)
        .populate('doctorId', DOCTOR_FIELDS)
        .sort({ updatedAt: -1 }),
      Appointment.find({ ...query, status: 'Waiting' })
        .populate('patientId', PATIENT_FIELDS)
        .populate('doctorId', DOCTOR_FIELDS)
        .sort({ tokenNumber: 1 }),
      Appointment.countDocuments({ ...query, status: 'Completed' }),
      // Cancelled appointments do not count towards the day's queue.
      Appointment.countDocuments({ ...query, status: { $ne: 'Cancelled' } }),
    ]);

    return sendSuccess(res, 'Token queue state fetched', {
      currentToken: inConsultation ? inConsultation.tokenNumber : null,
      activeAppointment: inConsultation,
      waitingCount: waitingList.length,
      waitingQueue: waitingList,
      completedCount,
      totalCount,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/tokens/next
// Body: { doctorId (required unless caller is a Doctor), currentToken? }
// If `currentToken` is sent and does not match the token actually in consultation,
// the call is rejected with 409 so a stale screen cannot skip a patient.
const callNextToken = async (req, res, next) => {
  try {
    const { doctorId, error } = resolveDoctor(req, req.body.doctorId, true);
    if (error) {
      return sendError(res, error, null, HTTP_STATUS.BAD_REQUEST);
    }

    const bounds = dayBounds();
    const query = { doctorId, appointmentDate: { $gte: bounds.start, $lte: bounds.end } };

    const lockName = `queue-lock-${doctorId}-${dayKey(bounds.start)}`;
    const lockStamp = await acquireQueueLock(lockName);
    if (!lockStamp) {
      return sendError(res, 'The queue is already being advanced. Please retry in a moment.', null, HTTP_STATUS.CONFLICT);
    }

    try {
      const currentActive = await Appointment.findOne({ ...query, status: 'In Consultation' }).sort({ updatedAt: 1 });

      const expected = req.body.currentToken;
      if (expected !== undefined && expected !== null && expected !== '') {
        const actual = currentActive ? currentActive.tokenNumber : null;
        if (String(actual) !== String(expected)) {
          return sendError(
            res,
            `Queue has changed: token #${actual === null ? 'none' : actual} is currently in consultation. Please refresh.`,
            null,
            HTTP_STATUS.CONFLICT
          );
        }
      }

      // Mark the patient(s) currently in consultation for this doctor today as Completed (atomic per document).
      let completedToken = null;
      if (currentActive) {
        const done = await Appointment.findOneAndUpdate(
          { _id: currentActive._id, status: 'In Consultation' },
          { $set: { status: 'Completed' } },
          { new: true }
        );
        if (done) completedToken = done.tokenNumber;
      }

      // Atomically claim the lowest waiting token.
      const claimed = await Appointment.findOneAndUpdate(
        { ...query, status: 'Waiting' },
        { $set: { status: 'In Consultation' } },
        { sort: { tokenNumber: 1 }, new: true }
      );

      if (!claimed) {
        return sendSuccess(res, 'No more patients waiting in queue', { nextToken: null, completedToken });
      }

      const nextWaiting = await Appointment.findById(claimed._id)
        .populate('patientId', PATIENT_FIELDS)
        .populate('doctorId', DOCTOR_FIELDS);

      await AuditLog.create({
        action: 'Status Changed',
        performedBy: req.user.id,
        details: {
          appointmentId: nextWaiting.appointmentId,
          tokenNumber: nextWaiting.tokenNumber,
          newStatus: 'In Consultation',
          completedToken,
        },
      });

      return sendSuccess(res, `Calling Token #${nextWaiting.tokenNumber}`, {
        nextToken: nextWaiting.tokenNumber,
        activeAppointment: nextWaiting,
        completedToken,
      });
    } finally {
      await releaseQueueLock(lockName, lockStamp);
    }
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/tokens/recall
const recallToken = async (req, res, next) => {
  try {
    const { doctorId, error } = resolveDoctor(req, req.body.doctorId, true);
    if (error) {
      return sendError(res, error, null, HTTP_STATUS.BAD_REQUEST);
    }

    const bounds = dayBounds();
    const currentActive = await Appointment.findOne({
      doctorId,
      appointmentDate: { $gte: bounds.start, $lte: bounds.end },
      status: 'In Consultation',
    })
      .sort({ updatedAt: -1 })
      .populate('patientId', 'patientId firstName lastName phone')
      .populate('doctorId', DOCTOR_FIELDS);

    if (!currentActive) {
      return sendError(res, 'No active token in consultation to recall', null, HTTP_STATUS.NOT_FOUND);
    }

    return sendSuccess(res, `Recalling Token #${currentActive.tokenNumber}`, {
      recalledToken: currentActive.tokenNumber,
      activeAppointment: currentActive,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getCurrentToken,
  callNextToken,
  recallToken,
};
