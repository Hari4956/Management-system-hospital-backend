/**
 * Doctor shift schedules and leave.
 *
 *   GET    /doctor-schedules?start=YYYY-MM-DD&days=7    duty board + week grid for all doctors
 *   GET    /doctor-schedules/availability?date&doctorId  slots for one doctor, or a summary of all
 *   GET    /doctor-schedules/:doctorId                   weekly shifts + leave list
 *   PUT    /doctor-schedules/:doctorId                   edit weekly shifts      (schedules.manage)
 *   POST   /doctor-schedules/:doctorId/leaves            add leave   (schedules.manage | schedules.leave | the doctor)
 *   DELETE /doctor-schedules/:doctorId/leaves/:leaveId   remove leave (same)
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const Role = require('../models/Role');
const Appointment = require('../models/Appointment');
const DoctorSchedule = require('../models/DoctorSchedule');
const DoctorLeave = require('../models/DoctorLeave');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { hasAnyPermission, isActiveStatus } = require('../middlewares/authMiddleware');
const { notify } = require('../utils/notificationService');
const S = require('../utils/scheduleService');

const isObjectId = (v) => typeof v !== 'object' && /^[a-f\d]{24}$/i.test(String(v)) && mongoose.Types.ObjectId.isValid(String(v));
const isYmd = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const fmt = (d) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

const safeAudit = async (req, action, details) => {
  try {
    await AuditLog.create({ action, performedBy: req.user && req.user.id, details });
  } catch (e) {
    console.warn('[Schedules] audit failed:', e.message);
  }
};

const listDoctors = async () => {
  const roles = await Role.find({ roleName: { $regex: /^doctor$/i } }).select('_id').lean();
  if (!roles.length) return [];
  const users = await User.find({ roleId: { $in: roles.map((r) => r._id) } })
    .select('name department specialization employeeId status')
    .sort({ name: 1 })
    .lean();
  return users.filter((u) => isActiveStatus(u.status));
};

const loadDoctor = async (doctorId) => {
  if (!isObjectId(doctorId)) return null;
  const u = await User.findById(doctorId).populate('roleId', 'roleName').select('name department specialization employeeId status roleId').lean();
  if (!u || !u.roleId || u.roleId.roleName !== 'Doctor') return null;
  return u;
};

const canManageShifts = (user) => hasAnyPermission(user, ['schedules.manage']);
const canManageLeave = (user, doctorId) =>
  hasAnyPermission(user, ['schedules.manage', 'schedules.leave']) || String(user.id) === String(doctorId);

/* ------------------------------------------------------------------ */

// GET /doctor-schedules?start=YYYY-MM-DD&days=7
const getOverview = async (req, res, next) => {
  try {
    const start = isYmd(req.query.start) ? S.startOfDay(req.query.start) : S.startOfDay(new Date());
    const days = Math.min(31, Math.max(1, parseInt(req.query.days, 10) || 7));
    const end = S.endOfDay(new Date(start.getFullYear(), start.getMonth(), start.getDate() + days - 1));
    const dates = Array.from({ length: days }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));

    const doctors = await listDoctors();
    const ids = doctors.map((d) => d._id);
    const [schedules, leaves, counts] = await Promise.all([
      DoctorSchedule.find({ doctorId: { $in: ids } }).lean(),
      DoctorLeave.find({ doctorId: { $in: ids }, startDate: { $lte: end }, endDate: { $gte: start } }).sort({ startDate: 1 }).lean(),
      Appointment.aggregate([
        { $match: { doctorId: { $in: ids }, appointmentDate: { $gte: start, $lte: end }, status: { $ne: 'Cancelled' } } },
        {
          $group: {
            _id: { d: '$doctorId', day: { $dateToString: { format: '%Y-%m-%d', date: '$appointmentDate', timezone: process.env.TZ || 'UTC' } } },
            n: { $sum: 1 },
          },
        },
      ]),
    ]);
    const schedMap = new Map(schedules.map((s) => [String(s.doctorId), s]));
    const countMap = new Map(counts.map((c) => [`${c._id.d}|${c._id.day}`, c.n]));
    const now = new Date();
    const todayKey = S.ymd(now);
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));

    const rows = doctors.map((d) => {
      const schedule = schedMap.get(String(d._id)) || null;
      const configured = S.isConfigured(schedule);
      const weekly = S.effectiveWeekly(schedule);
      const cap = configured ? Number(schedule.maxPatientsPerDay) || 0 : 0;
      const myLeaves = leaves.filter((l) => String(l.doctorId) === String(d._id));
      return {
        doctor: { _id: String(d._id), name: d.name, department: d.department || '', specialization: d.specialization || '', employeeId: d.employeeId || '' },
        configured,
        enabled: schedule ? schedule.enabled !== false : false,
        summary: configured ? S.describeWeek(weekly) : '',
        slotMinutes: schedule ? schedule.slotMinutes || 15 : 15,
        cap,
        days: dates.map((date) => {
          const key = S.ymd(date);
          const dayName = S.DAY_NAMES[date.getDay()];
          const shifts = configured ? weekly[dayName] : [];
          const leave = myLeaves.find((l) => new Date(l.startDate) <= S.endOfDay(date) && new Date(l.endDate) >= date);
          const booked = countMap.get(`${d._id}|${key}`) || 0;
          let status;
          if (leave) status = 'On leave';
          else if (!configured) status = 'Not set';
          else if (!shifts.length) status = 'Off';
          else if (cap && booked >= cap) status = 'Full';
          else if (key === todayKey) {
            if (shifts.some((s) => nowMin >= toMin(s.start) && nowMin < toMin(s.end))) status = 'On duty';
            else if (nowMin < toMin(shifts[0].start)) status = 'Later today';
            else if (nowMin >= toMin(shifts[shifts.length - 1].end)) status = 'Finished';
            else status = 'On break';
          } else status = 'Working';
          return {
            date: key,
            dayName,
            status,
            shifts,
            booked,
            leave: leave ? { _id: String(leave._id), type: leave.type, reason: leave.reason, startDate: leave.startDate, endDate: leave.endDate } : null,
          };
        }),
      };
    });

    return sendSuccess(res, 'Doctor schedules', {
      start: S.ymd(start),
      days,
      canManageShifts: canManageShifts(req.user),
      canManageLeave: hasAnyPermission(req.user, ['schedules.manage', 'schedules.leave']),
      doctors: rows,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /doctor-schedules/availability?date=YYYY-MM-DD[&doctorId=]
const getAvailability = async (req, res, next) => {
  try {
    const date = isYmd(req.query.date) ? req.query.date : S.ymd(new Date());
    if (req.query.doctorId) {
      const doctor = await loadDoctor(req.query.doctorId);
      if (!doctor) return sendError(res, 'Doctor not found', null, HTTP_STATUS.NOT_FOUND);
      const plan = await S.dayPlan(doctor._id, date);
      return sendSuccess(res, 'Doctor availability', { doctor: { _id: String(doctor._id), name: doctor.name, department: doctor.department || '' }, ...plan });
    }
    // Summary for every active doctor on that date (used to suggest alternatives).
    const doctors = await listDoctors();
    const plans = await Promise.all(
      doctors.map(async (d) => {
        const p = await S.dayPlan(d._id, date);
        return {
          doctor: { _id: String(d._id), name: d.name, department: d.department || '' },
          status: p.status,
          configured: p.configured,
          shifts: p.shifts,
          freeSlots: p.configured ? p.freeSlots : null,
          booked: p.booked,
          leave: p.leave,
        };
      })
    );
    return sendSuccess(res, 'Availability for all doctors', { date, doctors: plans });
  } catch (error) {
    return next(error);
  }
};

// GET /doctor-schedules/:doctorId
const getDoctorSchedule = async (req, res, next) => {
  try {
    const doctor = await loadDoctor(req.params.doctorId);
    if (!doctor) return sendError(res, 'Doctor not found', null, HTTP_STATUS.NOT_FOUND);
    const schedule = await S.loadSchedule(doctor._id);
    const weekly = S.effectiveWeekly(schedule);
    const since = S.startOfDay(new Date(Date.now() - 30 * 86400000));
    const leaves = await DoctorLeave.find({ doctorId: doctor._id, endDate: { $gte: since } })
      .sort({ startDate: 1 })
      .populate('createdBy', 'name')
      .lean();
    return sendSuccess(res, 'Doctor schedule', {
      doctor: { _id: String(doctor._id), name: doctor.name, department: doctor.department || '', specialization: doctor.specialization || '' },
      configured: S.isConfigured(schedule),
      enabled: schedule ? schedule.enabled !== false : true,
      weekly: S.WEEK_ORDER.map((day) => ({ day, shifts: weekly[day] })),
      summary: S.describeWeek(weekly),
      slotMinutes: schedule ? schedule.slotMinutes || 15 : 15,
      maxPatientsPerDay: schedule ? schedule.maxPatientsPerDay || 0 : 0,
      leaves: leaves.map((l) => ({
        _id: String(l._id),
        startDate: l.startDate,
        endDate: l.endDate,
        type: l.type,
        reason: l.reason,
        createdBy: l.createdBy ? l.createdBy.name : '',
      })),
      canManageShifts: canManageShifts(req.user),
      canManageLeave: canManageLeave(req.user, doctor._id),
      leaveTypes: DoctorLeave.TYPES,
    });
  } catch (error) {
    return next(error);
  }
};

// PUT /doctor-schedules/:doctorId
const updateDoctorSchedule = async (req, res, next) => {
  try {
    const doctor = await loadDoctor(req.params.doctorId);
    if (!doctor) return sendError(res, 'Doctor not found', null, HTTP_STATUS.NOT_FOUND);
    const body = req.body || {};

    const { weekly, error } = S.validateWeekly(body.weekly);
    if (error) return sendError(res, error, null, HTTP_STATUS.BAD_REQUEST);
    const slotMinutes = body.slotMinutes === undefined ? 15 : Number(body.slotMinutes);
    if (!Number.isInteger(slotMinutes) || slotMinutes < 5 || slotMinutes > 120) {
      return sendError(res, 'Slot length must be a whole number of minutes between 5 and 120', null, HTTP_STATUS.BAD_REQUEST);
    }
    const cap = body.maxPatientsPerDay === undefined || body.maxPatientsPerDay === '' ? 0 : Number(body.maxPatientsPerDay);
    if (!Number.isInteger(cap) || cap < 0 || cap > 500) {
      return sendError(res, 'Daily patient limit must be a whole number between 0 (no limit) and 500', null, HTTP_STATUS.BAD_REQUEST);
    }
    const enabled = body.enabled === undefined ? true : body.enabled === true;

    const saved = await DoctorSchedule.findOneAndUpdate(
      { doctorId: doctor._id },
      {
        $set: { weekly, slotMinutes, maxPatientsPerDay: cap, enabled, updatedBy: req.user.id },
        $unset: { workingDays: 1, consultationStartTime: 1, consultationEndTime: 1, breakTime: 1, isLeave: 1 },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();

    const summary = S.describeWeek(S.effectiveWeekly(saved));
    await safeAudit(req, 'Doctor Schedule Updated', { doctorId: String(doctor._id), doctorName: doctor.name, summary, slotMinutes, maxPatientsPerDay: cap, enabled });
    if (String(req.user.id) !== String(doctor._id)) {
      notify({
        type: 'Schedule Updated',
        title: 'Your working hours were updated',
        message: enabled ? `New weekly schedule: ${summary || 'no working days'}.` : 'Your schedule was switched off (bookable at any time).',
        severity: 'info',
        createdFor: doctor._id,
        link: '/schedules',
      });
    }

    return sendSuccess(res, `Schedule saved for ${doctor.name}`, { summary, weekly, slotMinutes, maxPatientsPerDay: cap, enabled });
  } catch (error) {
    return next(error);
  }
};

// POST /doctor-schedules/:doctorId/leaves
const createLeave = async (req, res, next) => {
  try {
    const doctor = await loadDoctor(req.params.doctorId);
    if (!doctor) return sendError(res, 'Doctor not found', null, HTTP_STATUS.NOT_FOUND);
    if (!canManageLeave(req.user, doctor._id)) {
      return sendError(res, 'You can only manage your own leave', null, HTTP_STATUS.FORBIDDEN);
    }
    const body = req.body || {};
    if (!isYmd(body.startDate) || !isYmd(body.endDate || body.startDate)) {
      return sendError(res, 'Start and end dates are required (YYYY-MM-DD)', null, HTTP_STATUS.BAD_REQUEST);
    }
    const startDate = S.startOfDay(body.startDate);
    const endDate = S.startOfDay(body.endDate || body.startDate);
    if (endDate < startDate) return sendError(res, 'End date must be on or after the start date', null, HTTP_STATUS.BAD_REQUEST);
    if (S.endOfDay(endDate) < S.startOfDay(new Date())) return sendError(res, 'Leave cannot be entirely in the past', null, HTTP_STATUS.BAD_REQUEST);
    if ((endDate - startDate) / 86400000 > 180) return sendError(res, 'Leave longer than 180 days is not allowed', null, HTTP_STATUS.BAD_REQUEST);
    const type = DoctorLeave.TYPES.includes(body.type) ? body.type : 'Leave';
    const reason = String(body.reason || '').trim().slice(0, 300);

    const overlap = await DoctorLeave.findOne({ doctorId: doctor._id, startDate: { $lte: S.endOfDay(endDate) }, endDate: { $gte: startDate } }).lean();
    if (overlap) {
      return sendError(res, `${doctor.name} already has leave from ${fmt(overlap.startDate)} to ${fmt(overlap.endDate)} that overlaps these dates`, null, HTTP_STATUS.CONFLICT);
    }

    const leave = await DoctorLeave.create({ doctorId: doctor._id, startDate, endDate, type, reason, createdBy: req.user.id });

    // Appointments already booked in this period need to be rescheduled.
    const affected = await Appointment.find({
      doctorId: doctor._id,
      appointmentDate: { $gte: startDate, $lte: S.endOfDay(endDate) },
      status: { $in: ['Waiting', 'In Consultation'] },
    })
      .populate('patientId', 'firstName lastName patientId phone')
      .sort({ appointmentDate: 1, appointmentTime: 1 })
      .lean();

    const range = startDate.getTime() === endDate.getTime() ? fmt(startDate) : `${fmt(startDate)} – ${fmt(endDate)}`;
    notify({
      type: 'Doctor Leave',
      title: `${doctor.name} on ${type.toLowerCase()}: ${range}`,
      message: affected.length
        ? `${affected.length} booked appointment${affected.length === 1 ? '' : 's'} need rescheduling or reassignment.${reason ? ` Reason: ${reason}` : ''}`
        : `No appointments are affected.${reason ? ` Reason: ${reason}` : ''}`,
      severity: affected.length ? 'warning' : 'info',
      audiencePermissions: ['appointments.create'],
      link: '/appointments',
      meta: { doctorId: String(doctor._id), leaveId: String(leave._id), affected: affected.length },
    });
    if (String(req.user.id) !== String(doctor._id)) {
      notify({
        type: 'Doctor Leave',
        title: `Leave recorded: ${range}`,
        message: `${type}${reason ? ` — ${reason}` : ''}. Added by ${req.user.name || 'the front desk'}.`,
        severity: 'info',
        createdFor: doctor._id,
        link: '/schedules',
      });
    }
    await safeAudit(req, 'Doctor Leave Added', { doctorId: String(doctor._id), doctorName: doctor.name, startDate: S.ymd(startDate), endDate: S.ymd(endDate), type, affectedAppointments: affected.length });

    return sendSuccess(
      res,
      affected.length
        ? `Leave saved. ${affected.length} appointment${affected.length === 1 ? '' : 's'} in this period need rescheduling.`
        : 'Leave saved. No appointments are affected.',
      {
        leave,
        affectedAppointments: affected.map((a) => ({
          _id: String(a._id),
          appointmentId: a.appointmentId,
          date: a.appointmentDate,
          time: a.appointmentTime,
          tokenNumber: a.tokenNumber,
          status: a.status,
          patient: a.patientId ? { name: `${a.patientId.firstName || ''} ${a.patientId.lastName || ''}`.trim(), patientId: a.patientId.patientId, phone: a.patientId.phone } : null,
        })),
      },
      HTTP_STATUS.CREATED
    );
  } catch (error) {
    return next(error);
  }
};

// DELETE /doctor-schedules/:doctorId/leaves/:leaveId
const deleteLeave = async (req, res, next) => {
  try {
    const doctor = await loadDoctor(req.params.doctorId);
    if (!doctor) return sendError(res, 'Doctor not found', null, HTTP_STATUS.NOT_FOUND);
    if (!canManageLeave(req.user, doctor._id)) {
      return sendError(res, 'You can only manage your own leave', null, HTTP_STATUS.FORBIDDEN);
    }
    if (!isObjectId(req.params.leaveId)) return sendError(res, 'Leave not found', null, HTTP_STATUS.NOT_FOUND);
    const leave = await DoctorLeave.findOneAndDelete({ _id: req.params.leaveId, doctorId: doctor._id }).lean();
    if (!leave) return sendError(res, 'Leave not found', null, HTTP_STATUS.NOT_FOUND);
    await safeAudit(req, 'Doctor Leave Removed', { doctorId: String(doctor._id), doctorName: doctor.name, startDate: S.ymd(new Date(leave.startDate)), endDate: S.ymd(new Date(leave.endDate)) });
    return sendSuccess(res, 'Leave removed; the doctor is available on these dates again');
  } catch (error) {
    return next(error);
  }
};

module.exports = { getOverview, getAvailability, getDoctorSchedule, updateDoctorSchedule, createLeave, deleteLeave };
