const mongoose = require('mongoose');
const Appointment = require('../models/Appointment');
const Consultation = require('../models/Consultation');
const Patient = require('../models/Patient');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const generateAppointmentId = require('../utils/appointmentIdGenerator');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { safeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');
const { nextSequence } = require('../utils/sequence');
const { withLock, LockTimeoutError } = require('../utils/mutex');
const { normaliseTime, timeVariants } = require('../utils/timeSlots');
const { checkBookable } = require('../utils/scheduleService');
const { isActiveStatus } = require('../middlewares/authMiddleware');

const STATUSES = ['Waiting', 'In Consultation', 'Completed', 'Cancelled', 'No Show'];
const PRIORITIES = ['Normal', 'Urgent', 'Emergency'];
const VISIT_TYPES = ['New', 'Follow-up'];
const SORT_FIELDS = ['appointmentDate', 'appointmentTime', 'tokenNumber', 'createdAt', 'updatedAt', 'status', 'priority', 'appointmentId'];

// Allowed status transitions (same-status updates are treated as no-ops).
const STATUS_TRANSITIONS = {
  Waiting: ['In Consultation', 'Completed', 'Cancelled', 'No Show'],
  'In Consultation': ['Waiting', 'Completed', 'No Show'],
  Completed: [],
  Cancelled: ['Waiting'],
  'No Show': ['Waiting', 'Cancelled'],
};

// PUT may only change scheduling / descriptive fields. appointmentId, tokenNumber,
// patientId, createdBy and status (use PATCH /:id/status) are never mass-assignable.
const EDITABLE_FIELDS = ['doctorId', 'department', 'appointmentDate', 'appointmentTime', 'visitType', 'reasonForVisit', 'priority'];

const PATIENT_POPULATE = 'patientId firstName lastName phone gender age bloodGroup';
const DOCTOR_POPULATE = 'name email phone department';

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const sameId = (a, b) => String(a && a._id ? a._id : a) === String(b && b._id ? b._id : b);

/** Local-day bounds for a date-ish input. Returns null for invalid dates. */
const dayBounds = (input) => {
  const d = new Date(input);
  if (isNaN(d.getTime())) return null;
  const start = new Date(d);
  start.setHours(0, 0, 0, 0);
  const end = new Date(d);
  end.setHours(23, 59, 59, 999);
  return { start, end };
};

const dayKey = (date) => {
  const d = new Date(date);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Next token number for a doctor on a given day. Uses an atomic per-doctor-per-day
 * counter seeded from the highest token already issued, so concurrent bookings can
 * never receive the same token.
 */
const nextTokenNumber = async (doctorId, appointmentDate) => {
  const bounds = dayBounds(appointmentDate);
  return nextSequence(`token-${String(doctorId)}-${dayKey(bounds.start)}`, async () => {
    const last = await Appointment.findOne({
      doctorId,
      appointmentDate: { $gte: bounds.start, $lte: bounds.end },
    })
      .sort({ tokenNumber: -1 })
      .select('tokenNumber')
      .lean();
    return last ? last.tokenNumber : 0;
  });
};

/** The user must exist, hold the Doctor role and be active. */
const findActiveDoctor = async (doctorId) => {
  const doctor = await User.findById(doctorId).populate('roleId', 'roleName').select('_id name status roleId department').lean();
  if (!doctor) return { error: 'Doctor not found' };
  if (!doctor.roleId || doctor.roleId.roleName !== 'Doctor') return { error: 'The selected user is not a doctor' };
  if (!isActiveStatus(doctor.status)) return { error: `${doctor.name} is inactive and cannot take appointments` };
  return { doctor };
};

/** Returns a conflicting non-cancelled appointment for doctor/date/time, if any. */
const findSlotConflict = async (doctorId, appointmentDate, appointmentTime, excludeId) => {
  const bounds = dayBounds(appointmentDate);
  const norm = normaliseTime(appointmentTime);
  const query = {
    doctorId,
    appointmentDate: { $gte: bounds.start, $lte: bounds.end },
    appointmentTime: norm ? { $in: timeVariants(norm) } : String(appointmentTime).trim(),
    status: { $ne: 'Cancelled' },
  };
  if (excludeId) query._id = { $ne: excludeId };
  return Appointment.findOne(query);
};

const startOfToday = () => {
  const t = new Date();
  t.setHours(0, 0, 0, 0);
  return t;
};

// GET /api/v1/appointments
const getAppointments = async (req, res, next) => {
  try {
    const { search, doctorId, status, priority, date, page = 1, limit = 10, sortBy = 'appointmentDate', sortOrder = 'asc' } = req.query;

    const query = {};

    // Role-based scoping: Doctors only see their assigned appointments
    if (req.user.role === 'Doctor') {
      query.doctorId = req.user.id;
    } else if (doctorId && doctorId !== 'all') {
      if (!isValidId(doctorId)) {
        return sendError(res, 'Invalid doctorId', null, HTTP_STATUS.BAD_REQUEST);
      }
      query.doctorId = String(doctorId);
    }

    if (status && status !== 'all') {
      query.status = String(status);
    }

    if (priority && priority !== 'all') {
      query.priority = String(priority);
    }

    if (date) {
      const bounds = dayBounds(String(date));
      if (!bounds) {
        return sendError(res, 'Invalid date filter', null, HTTP_STATUS.BAD_REQUEST);
      }
      query.appointmentDate = { $gte: bounds.start, $lte: bounds.end };
    }

    // Search is resolved in the database (before pagination) so total/pages stay correct.
    if (search && String(search).trim()) {
      const rx = safeRegex(String(search).trim());
      const [patientIds, doctorIds] = await Promise.all([
        Patient.find({ $or: [{ firstName: rx }, { lastName: rx }, { patientId: rx }, { phone: rx }] }).distinct('_id'),
        User.find({ name: rx }).distinct('_id'),
      ]);
      query.$or = [{ appointmentId: rx }, { patientId: { $in: patientIds } }, { doctorId: { $in: doctorIds } }];
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 200);
    const skip = (pageNum - 1) * limitNum;

    const sortField = SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'appointmentDate';
    const sortOption = { [sortField]: sortOrder === 'asc' ? 1 : -1 };
    if (sortField !== 'tokenNumber') sortOption.tokenNumber = 1;

    const [appointments, total] = await Promise.all([
      Appointment.find(query)
        .populate('patientId', PATIENT_POPULATE)
        .populate('doctorId', DOCTOR_POPULATE)
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Appointment.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Appointments retrieved successfully', appointments, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/appointments/:id
const getAppointmentById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const appointment = await Appointment.findById(id).populate('patientId').populate('doctorId', DOCTOR_POPULATE);

    if (!appointment) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    if (req.user.role === 'Doctor' && !sameId(appointment.doctorId, req.user.id)) {
      return sendError(res, 'Access denied: appointment belongs to another doctor', null, HTTP_STATUS.FORBIDDEN);
    }

    return sendSuccess(res, 'Appointment record fetched', appointment);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/appointments
const createAppointment = async (req, res, next) => {
  try {
    const { patientId, doctorId, department, appointmentDate, appointmentTime, visitType, reasonForVisit, priority } = req.body;

    if (!patientId || !doctorId || !appointmentDate || !appointmentTime || !String(appointmentTime).trim()) {
      return sendError(res, 'Patient, Doctor, Appointment Date, and Time are required', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!isValidId(patientId) || !isValidId(doctorId)) {
      return sendError(res, 'Invalid patient or doctor reference', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (visitType !== undefined && visitType !== '' && !VISIT_TYPES.includes(visitType)) {
      return sendError(res, `Invalid visit type. Must be one of: ${VISIT_TYPES.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }
    if (priority !== undefined && priority !== '' && !PRIORITIES.includes(priority)) {
      return sendError(res, `Invalid priority. Must be one of: ${PRIORITIES.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const aptDateObj = new Date(appointmentDate);
    if (isNaN(aptDateObj.getTime())) {
      return sendError(res, 'Invalid appointment date', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (aptDateObj < startOfToday()) {
      return sendError(res, 'Appointment date cannot be in the past', null, HTTP_STATUS.BAD_REQUEST);
    }

    const [patient, doctorCheck] = await Promise.all([Patient.findById(patientId).select('_id'), findActiveDoctor(doctorId)]);
    if (!patient) {
      return sendError(res, 'Patient not found', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (doctorCheck.error) {
      return sendError(res, doctorCheck.error, null, HTTP_STATUS.BAD_REQUEST);
    }

    const time = normaliseTime(appointmentTime);
    if (!time) {
      return sendError(res, 'Invalid appointment time. Use a time like 10:30 AM.', null, HTTP_STATUS.BAD_REQUEST);
    }

    // Doctor's shift schedule and leave (doctors without a schedule can be booked any time).
    const availability = await checkBookable({
      doctorId,
      doctorName: doctorCheck.doctor.name,
      date: aptDateObj,
      time,
      priority: priority || 'Normal',
    });
    if (!availability.ok) {
      return sendError(res, availability.message, { reason: availability.code }, HTTP_STATUS.BAD_REQUEST);
    }

    // Check-then-insert runs under a per-doctor-per-day lock so two receptionists cannot
    // book the same slot (or the same patient twice) at the same moment.
    const bounds = dayBounds(aptDateObj);
    let conflict = null;
    let newAppointment = null;
    try {
      await withLock(`book-${String(doctorId)}-${dayKey(bounds.start)}`, async () => {
        const existingSlot = await findSlotConflict(doctorId, aptDateObj, time);
        if (existingSlot) {
          conflict = `Doctor Double-Booking Warning: Selected doctor already has an appointment scheduled at ${time} on this date.`;
          return;
        }
        const samePatient = await Appointment.findOne({
          patientId,
          doctorId,
          appointmentDate: { $gte: bounds.start, $lte: bounds.end },
          status: { $in: ['Waiting', 'In Consultation'] },
        })
          .select('appointmentTime tokenNumber')
          .lean();
        if (samePatient) {
          conflict = `This patient already has an open appointment with this doctor on this date (${samePatient.appointmentTime}, token #${samePatient.tokenNumber}).`;
          return;
        }

        // Atomic per-doctor-per-day token number
        const tokenNumber = await nextTokenNumber(doctorId, aptDateObj);
        const appointmentId = await generateAppointmentId();

        newAppointment = await Appointment.create({
      appointmentId,
      patientId,
      doctorId,
      // The doctor's own department is the source of truth; the request value is only a fallback.
      department: String(doctorCheck.doctor.department || department || 'General Medicine').trim(),
      appointmentDate: aptDateObj,
      appointmentTime: time,
      tokenNumber,
      visitType: visitType || 'New',
      reasonForVisit: String(reasonForVisit || '').trim(),
      priority: priority || 'Normal',
      status: 'Waiting',
      createdBy: req.user.id,
        });
      });
    } catch (err) {
      if (err instanceof LockTimeoutError) return sendError(res, err.message, null, HTTP_STATUS.CONFLICT);
      throw err;
    }
    if (conflict) {
      return sendError(res, conflict, null, HTTP_STATUS.CONFLICT);
    }

    const populatedApt = await Appointment.findById(newAppointment._id)
      .populate('patientId', PATIENT_POPULATE)
      .populate('doctorId', DOCTOR_POPULATE);

    // Record Audit Logs
    await AuditLog.create({
      action: 'Appointment Created',
      performedBy: req.user.id,
      details: {
        appointmentId: newAppointment.appointmentId,
        patient: populatedApt.patientId ? `${populatedApt.patientId.firstName} ${populatedApt.patientId.lastName}`.trim() : 'Patient',
        tokenNumber: newAppointment.tokenNumber,
      },
    });

    return sendSuccess(res, 'Appointment scheduled successfully', populatedApt, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/appointments/:id
const updateAppointment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const appointment = await Appointment.findById(id);
    if (!appointment) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    if (req.user.role === 'Doctor' && !sameId(appointment.doctorId, req.user.id)) {
      return sendError(res, 'Access denied: appointment belongs to another doctor', null, HTTP_STATUS.FORBIDDEN);
    }

    if (['Completed', 'Cancelled'].includes(appointment.status)) {
      return sendError(res, `A ${appointment.status.toLowerCase()} appointment cannot be edited`, null, HTTP_STATUS.BAD_REQUEST);
    }

    // The patient of an appointment is fixed; cancel and rebook to change it.
    if (req.body.patientId !== undefined && req.body.patientId !== '' && !sameId(req.body.patientId, appointment.patientId)) {
      return sendError(res, 'The patient of an existing appointment cannot be changed. Cancel and book a new appointment instead.', null, HTTP_STATUS.BAD_REQUEST);
    }

    const updateFields = pickFields(req.body, EDITABLE_FIELDS);

    if (updateFields.visitType !== undefined && !VISIT_TYPES.includes(updateFields.visitType)) {
      return sendError(res, `Invalid visit type. Must be one of: ${VISIT_TYPES.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }
    if (updateFields.priority !== undefined && !PRIORITIES.includes(updateFields.priority)) {
      return sendError(res, `Invalid priority. Must be one of: ${PRIORITIES.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }
    if (updateFields.doctorId !== undefined) {
      if (!isValidId(updateFields.doctorId)) {
        return sendError(res, 'Invalid doctor reference', null, HTTP_STATUS.BAD_REQUEST);
      }
      if (!sameId(updateFields.doctorId, appointment.doctorId)) {
        const doctorCheck = await findActiveDoctor(updateFields.doctorId);
        if (doctorCheck.error) {
          return sendError(res, doctorCheck.error, null, HTTP_STATUS.BAD_REQUEST);
        }
        if (doctorCheck.doctor.department) updateFields.department = doctorCheck.doctor.department;
      }
    }
    if (updateFields.appointmentTime !== undefined) {
      const t = normaliseTime(updateFields.appointmentTime);
      if (!t) {
        return sendError(res, 'Invalid appointment time. Use a time like 10:30 AM.', null, HTTP_STATUS.BAD_REQUEST);
      }
      updateFields.appointmentTime = t;
    }
    if (updateFields.reasonForVisit !== undefined) updateFields.reasonForVisit = String(updateFields.reasonForVisit).trim();
    if (updateFields.department !== undefined) updateFields.department = String(updateFields.department).trim();

    let newDate = appointment.appointmentDate;
    if (updateFields.appointmentDate !== undefined) {
      newDate = new Date(updateFields.appointmentDate);
      if (isNaN(newDate.getTime())) {
        return sendError(res, 'Invalid appointment date', null, HTTP_STATUS.BAD_REQUEST);
      }
      updateFields.appointmentDate = newDate;
    }

    const newDoctorId = updateFields.doctorId !== undefined ? updateFields.doctorId : appointment.doctorId;
    const newTime = updateFields.appointmentTime !== undefined ? updateFields.appointmentTime : appointment.appointmentTime;

    const doctorChanged = !sameId(newDoctorId, appointment.doctorId);
    const dayChanged = dayKey(newDate) !== dayKey(appointment.appointmentDate);
    const timeChanged = newTime !== appointment.appointmentTime;

    if (doctorChanged || dayChanged || timeChanged) {
      if (dayChanged && newDate < startOfToday()) {
        return sendError(res, 'Appointment date cannot be in the past', null, HTTP_STATUS.BAD_REQUEST);
      }
      const conflict = await findSlotConflict(newDoctorId, newDate, newTime, appointment._id);
      if (conflict) {
        return sendError(
          res,
          `Doctor Double-Booking Warning: Selected doctor already has an appointment scheduled at ${newTime} on this date.`,
          null,
          HTTP_STATUS.CONFLICT
        );
      }
      const doc = await User.findById(newDoctorId).select('name').lean();
      const availability = await checkBookable({
        doctorId: newDoctorId,
        doctorName: doc ? doc.name : 'The doctor',
        date: newDate,
        time: newTime,
        priority: updateFields.priority || appointment.priority,
        excludeAppointmentId: appointment._id,
      });
      if (!availability.ok) {
        return sendError(res, availability.message, { reason: availability.code }, HTTP_STATUS.BAD_REQUEST);
      }
    }

    Object.assign(appointment, updateFields);

    // Moving to another doctor or day puts the patient into that queue with a fresh token.
    if (doctorChanged || dayChanged) {
      appointment.tokenNumber = await nextTokenNumber(newDoctorId, newDate);
    }

    await appointment.save();

    const updatedApt = await Appointment.findById(id).populate('patientId', PATIENT_POPULATE).populate('doctorId', DOCTOR_POPULATE);

    // Record Audit Log
    await AuditLog.create({
      action: 'Appointment Updated',
      performedBy: req.user.id,
      details: { appointmentId: appointment.appointmentId, changedFields: Object.keys(updateFields) },
    });

    return sendSuccess(res, 'Appointment updated successfully', updatedApt);
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/appointments/:id/status
const updateAppointmentStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const status = req.body.status === undefined ? undefined : String(req.body.status);

    if (!status || !STATUSES.includes(status)) {
      return sendError(res, `Invalid status. Must be one of: ${STATUSES.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!isValidId(id)) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const appointment = await Appointment.findById(id);
    if (!appointment) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    if (req.user.role === 'Doctor' && !sameId(appointment.doctorId, req.user.id)) {
      return sendError(res, 'Access denied: appointment belongs to another doctor', null, HTTP_STATUS.FORBIDDEN);
    }

    const current = appointment.status;
    if (current === status) {
      return sendSuccess(res, `Appointment status updated to ${status}`, { id: appointment._id, status: appointment.status });
    }

    const allowed = STATUS_TRANSITIONS[current] || [];
    if (!allowed.includes(status)) {
      return sendError(res, `Cannot change appointment status from ${current} to ${status}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    if (status === 'Cancelled') {
      const hasConsultation = await Consultation.exists({ appointmentId: appointment._id });
      if (hasConsultation) {
        return sendError(res, 'Cannot cancel an appointment that already has a consultation recorded', null, HTTP_STATUS.BAD_REQUEST);
      }
    }

    // Reinstating a cancelled appointment must not collide with a booking made in its slot.
    if (current === 'Cancelled' && status === 'Waiting') {
      const conflict = await findSlotConflict(appointment.doctorId, appointment.appointmentDate, appointment.appointmentTime, appointment._id);
      if (conflict) {
        return sendError(res, 'Cannot reinstate: the doctor already has another appointment in this slot', null, HTTP_STATUS.CONFLICT);
      }
      const doc = await User.findById(appointment.doctorId).select('name').lean();
      const availability = await checkBookable({
        doctorId: appointment.doctorId,
        doctorName: doc ? doc.name : 'The doctor',
        date: appointment.appointmentDate,
        time: appointment.appointmentTime,
        priority: appointment.priority,
        excludeAppointmentId: appointment._id,
      });
      if (!availability.ok) {
        return sendError(res, `Cannot reinstate: ${availability.message}`, { reason: availability.code }, HTTP_STATUS.BAD_REQUEST);
      }
    }

    // Atomic transition: only succeeds if nobody changed the status meanwhile.
    const updated = await Appointment.findOneAndUpdate(
      { _id: appointment._id, status: current },
      { $set: { status } },
      { new: true }
    );
    if (!updated) {
      return sendError(res, 'Appointment status was changed by another user. Please refresh and retry.', null, HTTP_STATUS.CONFLICT);
    }

    // Record Audit Log
    await AuditLog.create({
      action: status === 'Cancelled' ? 'Appointment Cancelled' : 'Status Changed',
      performedBy: req.user.id,
      details: { appointmentId: updated.appointmentId, previousStatus: current, newStatus: status },
    });

    return sendSuccess(res, `Appointment status updated to ${status}`, { id: updated._id, status: updated.status });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/appointments/:id  (soft cancel; record is kept for history)
const deleteAppointment = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const appointment = await Appointment.findById(id);
    if (!appointment) {
      return sendError(res, 'Appointment record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    if (req.user.role === 'Doctor' && !sameId(appointment.doctorId, req.user.id)) {
      return sendError(res, 'Access denied: appointment belongs to another doctor', null, HTTP_STATUS.FORBIDDEN);
    }

    if (appointment.status === 'Cancelled') {
      return sendSuccess(res, 'Appointment cancelled successfully');
    }

    const hasConsultation = await Consultation.exists({ appointmentId: appointment._id });
    if (hasConsultation || appointment.status === 'Completed') {
      return sendError(res, 'Cannot cancel an appointment that already has a consultation recorded', null, HTTP_STATUS.BAD_REQUEST);
    }

    // Same rules as PATCH /status: only Waiting / No Show can be cancelled, atomically.
    const cancelled = await Appointment.findOneAndUpdate(
      { _id: appointment._id, status: { $in: ['Waiting', 'No Show'] }, consultationRecorded: { $ne: true } },
      { $set: { status: 'Cancelled' } },
      { new: true }
    );
    if (!cancelled) {
      const current = await Appointment.findById(appointment._id).select('status').lean();
      return sendError(
        res,
        `Cannot cancel an appointment that is ${current ? current.status : 'unavailable'}${current && current.status === 'In Consultation' ? ' (the doctor has started the consultation)' : ''}`,
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    await AuditLog.create({
      action: 'Appointment Cancelled',
      performedBy: req.user.id,
      details: { appointmentId: appointment.appointmentId, previousStatus: appointment.status },
    });

    return sendSuccess(res, 'Appointment cancelled successfully');
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getAppointments,
  getAppointmentById,
  createAppointment,
  updateAppointment,
  updateAppointmentStatus,
  deleteAppointment,
};
