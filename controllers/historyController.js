/**
 * Patient and doctor history.
 *
 * Clinical details (complaint, diagnosis, vitals, prescriptions, notes) are only returned
 * to users who may view consultations. Billing figures only to users who may view billing.
 * Everyone allowed on the route sees visit dates, doctors, status and reason for visit.
 */
const mongoose = require('mongoose');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const Consultation = require('../models/Consultation');
const Prescription = require('../models/Prescription');
const Bill = require('../models/Bill');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { hasAnyPermission } = require('../middlewares/authMiddleware');

const isValidId = (id) => /^[a-f\d]{24}$/i.test(String(id || '')) && mongoose.Types.ObjectId.isValid(String(id));
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const NON_REVENUE = ['Cancelled', 'Draft'];
const NET_EXPR = {
  $max: [
    0,
    {
      $subtract: [
        { $ifNull: ['$grandTotal', 0] },
        { $ifNull: ['$refundAmount', { $cond: [{ $eq: ['$status', 'Returned'] }, { $ifNull: ['$grandTotal', 0] }, 0] }] },
      ],
    },
  ],
};
const PENDING_EXPR = { $cond: [{ $in: ['$status', ['Cancelled', 'Returned', 'Draft']] }, 0, { $ifNull: ['$balanceAmount', 0] }] };

const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};

const canSeeClinical = (user) => hasAnyPermission(user, ['consultations.view']);
const canSeeBilling = (user) => hasAnyPermission(user, ['billing.view']);

const safeAudit = async (req, action, details) => {
  try {
    await AuditLog.create({ action, performedBy: req.user && req.user.id, details });
  } catch (err) {
    console.warn('[Audit] could not record', action, err.message);
  }
};

const doctorLite = (d) =>
  d && typeof d === 'object' && d.name
    ? { _id: String(d._id), name: d.name, department: d.department || '', specialization: d.specialization || '' }
    : null;

const prescriptionLite = (rx) =>
  rx
    ? {
        _id: String(rx._id),
        medicines: (rx.medicines || []).map((m) => ({
          medicineName: m.medicineName,
          strength: m.strength || '',
          dosage: m.dosage || '',
          frequency: m.frequency || '',
          duration: m.duration || '',
          timing: m.timing || '',
          instructions: m.instructions || '',
          morning: Boolean(m.morning),
          afternoon: Boolean(m.afternoon),
          night: Boolean(m.night),
        })),
      }
    : null;

const consultationLite = (c, rx) => ({
  _id: String(c._id),
  date: c.createdAt,
  status: c.status,
  chiefComplaint: c.chiefComplaint || '',
  symptoms: c.symptoms || '',
  diagnosis: c.diagnosis || '',
  vitals: c.vitals || {},
  clinicalNotes: c.clinicalNotes || '',
  advice: c.advice || '',
  labRecommendations: c.labRecommendations || [],
  procedures: (c.procedures || []).map((p) => ({
    procedureId: p.procedureId ? String(p.procedureId) : null,
    procedureName: p.procedureName,
    notes: p.notes || '',
  })),
  followUp: c.followUp && c.followUp.required ? { date: c.followUp.date, remarks: c.followUp.remarks || '' } : null,
  prescription: prescriptionLite(rx),
});

const billLite = (b) => ({
  _id: String(b._id),
  billNumber: b.billNumber,
  date: b.createdAt,
  grandTotal: round2(b.grandTotal),
  paidAmount: round2(b.paidAmount),
  balanceAmount: round2(b.balanceAmount),
  paymentStatus: b.paymentStatus,
  status: b.status,
});

/* ------------------------------------------------------------------ *
 * GET /api/v1/patients/:id/history[?summary=1][&limit=50]
 * ------------------------------------------------------------------ */
const getPatientHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);

    const summaryOnly = String(req.query.summary || '') === '1';
    const limit = summaryOnly ? 3 : Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 60));
    const clinical = canSeeClinical(req.user);
    const billing = canSeeBilling(req.user);
    const pid = oid(id);
    const today = startOfToday();

    const patient = await Patient.findById(id)
      .select('patientId firstName lastName gender age dateOfBirth bloodGroup phone email address allergies medicalNotes status createdAt')
      .lean();
    if (!patient) return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);

    const [appointments, statusAgg, rangeAgg, doctorAgg, upcoming, consultations, bills, billAgg] = await Promise.all([
      Appointment.find({ patientId: pid })
        .sort({ appointmentDate: -1, createdAt: -1 })
        .limit(limit)
        .populate('doctorId', 'name department specialization')
        .lean(),
      Appointment.aggregate([{ $match: { patientId: pid } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
      Appointment.aggregate([
        { $match: { patientId: pid, status: { $in: ['Completed', 'In Consultation'] } } },
        { $group: { _id: null, first: { $min: '$appointmentDate' }, last: { $max: '$appointmentDate' } } },
      ]),
      Appointment.aggregate([
        { $match: { patientId: pid, status: { $nin: ['Cancelled'] } } },
        { $sort: { appointmentDate: -1 } },
        { $group: { _id: '$doctorId', visits: { $sum: 1 }, lastVisit: { $first: '$appointmentDate' } } },
        { $sort: { lastVisit: -1 } },
        { $lookup: { from: User.collection.name, localField: '_id', foreignField: '_id', as: 'doctor' } },
        { $unwind: { path: '$doctor', preserveNullAndEmptyArrays: true } },
      ]),
      Appointment.findOne({ patientId: pid, appointmentDate: { $gte: today }, status: { $in: ['Waiting', 'In Consultation'] } })
        .sort({ appointmentDate: 1, createdAt: 1 })
        .populate('doctorId', 'name department')
        .lean(),
      clinical
        ? Consultation.find({ patientId: pid }).sort({ createdAt: -1 }).limit(limit).populate('doctorId', 'name department specialization').lean()
        : Promise.resolve([]),
      billing
        ? Bill.find({ patientId: pid })
            .sort({ createdAt: -1 })
            .limit(limit)
            .select('billNumber grandTotal paidAmount balanceAmount paymentStatus status createdAt consultationId')
            .lean()
        : Promise.resolve([]),
      billing
        ? Bill.aggregate([
            { $match: { patientId: pid, status: { $nin: NON_REVENUE } } },
            { $group: { _id: null, billed: { $sum: NET_EXPR }, outstanding: { $sum: PENDING_EXPR }, bills: { $sum: 1 } } },
          ])
        : Promise.resolve([]),
    ]);

    const prescriptions = clinical && consultations.length
      ? await Prescription.find({ consultationId: { $in: consultations.map((c) => c._id) } }).lean()
      : [];
    const rxByConsult = new Map(prescriptions.map((p) => [String(p.consultationId), p]));
    const consultByAppt = new Map();
    const looseConsults = [];
    consultations.forEach((c) => {
      if (c.appointmentId && !consultByAppt.has(String(c.appointmentId))) consultByAppt.set(String(c.appointmentId), c);
      else looseConsults.push(c);
    });
    const billByConsult = new Map();
    bills.forEach((b) => {
      if (b.consultationId && !billByConsult.has(String(b.consultationId))) billByConsult.set(String(b.consultationId), b);
    });
    const usedBills = new Set();

    // One timeline: each appointment with its consultation (+ prescription) and bill.
    const timeline = appointments.map((a) => {
      const c = consultByAppt.get(String(a._id));
      const b = c ? billByConsult.get(String(c._id)) : null;
      if (b) usedBills.add(String(b._id));
      return {
        kind: 'appointment',
        _id: String(a._id),
        date: a.appointmentDate,
        time: a.appointmentTime,
        appointmentId: a.appointmentId,
        tokenNumber: a.tokenNumber,
        status: a.status,
        visitType: a.visitType,
        priority: a.priority,
        reasonForVisit: a.reasonForVisit || '',
        department: a.department || '',
        doctor: doctorLite(a.doctorId),
        consultation: c ? consultationLite(c, rxByConsult.get(String(c._id))) : null,
        bill: b ? billLite(b) : null,
      };
    });
    // Consultations recorded without an appointment (walk-ins entered directly).
    looseConsults.forEach((c) => {
      const b = billByConsult.get(String(c._id));
      if (b) usedBills.add(String(b._id));
      timeline.push({
        kind: 'consultation',
        _id: String(c._id),
        date: c.createdAt,
        status: c.status,
        doctor: doctorLite(c.doctorId),
        consultation: consultationLite(c, rxByConsult.get(String(c._id))),
        bill: b ? billLite(b) : null,
      });
    });
    timeline.sort((x, y) => new Date(y.date) - new Date(x.date));

    const statusCounts = Object.fromEntries(statusAgg.map((s) => [s._id, s.count]));
    const totalAppointments = statusAgg.reduce((a, s) => a + s.count, 0);
    const completedVisits = statusCounts.Completed || 0;
    const range = rangeAgg[0] || {};

    // Last visit = most recent appointment that actually happened (or a direct consultation).
    const lastEntry = timeline.find(
      (t) => new Date(t.date) <= new Date(today.getTime() + 86400000) && (t.kind === 'consultation' || ['Completed', 'In Consultation'].includes(t.status))
    );
    const lastVisit = lastEntry
      ? {
          date: lastEntry.date,
          doctor: lastEntry.doctor,
          diagnosis: lastEntry.consultation ? lastEntry.consultation.diagnosis : undefined,
          followUp: lastEntry.consultation ? lastEntry.consultation.followUp : undefined,
        }
      : null;

    const billSummary = billing
      ? {
          billed: round2(billAgg[0] ? billAgg[0].billed : 0),
          outstanding: round2(billAgg[0] ? billAgg[0].outstanding : 0),
          bills: billAgg[0] ? billAgg[0].bills : 0,
        }
      : null;

    const data = {
      patient: { ...patient, _id: String(patient._id) },
      access: { clinical, billing },
      stats: {
        totalAppointments,
        completedVisits,
        cancelled: statusCounts.Cancelled || 0,
        noShows: statusCounts['No Show'] || 0,
        firstVisit: range.first || null,
        lastVisitDate: range.last || null,
        isReturning: completedVisits > 0 || consultations.length > 0,
      },
      lastVisit,
      upcoming: upcoming
        ? {
            _id: String(upcoming._id),
            appointmentId: upcoming.appointmentId,
            date: upcoming.appointmentDate,
            time: upcoming.appointmentTime,
            tokenNumber: upcoming.tokenNumber,
            status: upcoming.status,
            doctor: doctorLite(upcoming.doctorId),
          }
        : null,
      doctors: doctorAgg
        .filter((d) => d.doctor)
        .map((d) => ({ ...doctorLite(d.doctor), visits: d.visits, lastVisit: d.lastVisit })),
      billing: billSummary,
      timeline: summaryOnly ? timeline.slice(0, 3) : timeline,
      unlinkedBills: summaryOnly ? [] : bills.filter((b) => !usedBills.has(String(b._id))).map(billLite),
    };

    if (!summaryOnly) {
      await safeAudit(req, 'Patient History Viewed', {
        patientId: patient.patientId,
        patientName: `${patient.firstName || ''} ${patient.lastName || ''}`.trim(),
      });
    }
    return sendSuccess(res, 'Patient history fetched', data);
  } catch (error) {
    return next(error);
  }
};

/* ------------------------------------------------------------------ *
 * GET /api/v1/users/doctors/:id/history?period=last30|last90|thisYear|all
 * ------------------------------------------------------------------ */
const PERIODS = {
  last30: () => {
    const s = startOfToday();
    s.setDate(s.getDate() - 29);
    return s;
  },
  last90: () => {
    const s = startOfToday();
    s.setDate(s.getDate() - 89);
    return s;
  },
  thisYear: () => new Date(new Date().getFullYear(), 0, 1),
  all: () => null,
};

const getDoctorHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return sendError(res, 'Doctor not found', null, HTTP_STATUS.NOT_FOUND);

    const period = PERIODS[req.query.period] ? req.query.period : 'last90';
    const since = PERIODS[period]();
    const did = oid(id);

    const doctor = await User.findById(id).populate('roleId', 'roleName').select('name email phone department specialization designation employeeId status roleId createdAt').lean();
    if (!doctor || !doctor.roleId || doctor.roleId.roleName !== 'Doctor') {
      return sendError(res, 'Doctor not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const isAdmin = hasAnyPermission(req.user, ['users.view']) && hasAnyPermission(req.user, ['consultations.view']);
    const isSelf = String(req.user.id) === String(id);
    // A doctor sees their own clinical detail; full administrators see everyone's.
    const clinical = canSeeClinical(req.user) && (isSelf || isAdmin);
    const billing = canSeeBilling(req.user);

    const apptMatch = { doctorId: did, ...(since ? { appointmentDate: { $gte: since } } : {}) };
    const sixMonthsAgo = new Date(new Date().getFullYear(), new Date().getMonth() - 5, 1);

    const [statusAgg, visitAgg, patientAgg, monthlyAgg, recent, consultCount, diagnosisAgg, revenueAgg] = await Promise.all([
      Appointment.aggregate([{ $match: apptMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
      Appointment.aggregate([
        { $match: { ...apptMatch, status: { $ne: 'Cancelled' } } },
        { $group: { _id: '$visitType', count: { $sum: 1 } } },
      ]),
      Appointment.aggregate([
        { $match: { ...apptMatch, status: { $nin: ['Cancelled', 'No Show'] } } },
        { $group: { _id: '$patientId', visits: { $sum: 1 }, lastVisit: { $max: '$appointmentDate' } } },
        { $sort: { visits: -1, lastVisit: -1 } },
        {
          $facet: {
            total: [{ $count: 'n' }],
            top: [
              { $limit: 5 },
              { $lookup: { from: Patient.collection.name, localField: '_id', foreignField: '_id', as: 'p' } },
              { $unwind: { path: '$p', preserveNullAndEmptyArrays: true } },
            ],
          },
        },
      ]),
      Appointment.aggregate([
        { $match: { doctorId: did, appointmentDate: { $gte: sixMonthsAgo } } },
        {
          $group: {
            _id: { y: { $year: '$appointmentDate' }, m: { $month: '$appointmentDate' } },
            appointments: { $sum: { $cond: [{ $ne: ['$status', 'Cancelled'] }, 1, 0] } },
            completed: { $sum: { $cond: [{ $eq: ['$status', 'Completed'] }, 1, 0] } },
          },
        },
      ]),
      Appointment.find(apptMatch)
        .sort({ appointmentDate: -1, createdAt: -1 })
        .limit(40)
        .populate('patientId', 'patientId firstName lastName gender age phone')
        .lean(),
      Consultation.countDocuments({ doctorId: did, ...(since ? { createdAt: { $gte: since } } : {}) }),
      clinical
        ? Consultation.aggregate([
            { $match: { doctorId: did, diagnosis: { $nin: [null, ''] }, ...(since ? { createdAt: { $gte: since } } : {}) } },
            { $group: { _id: { $toLower: { $trim: { input: '$diagnosis' } } }, label: { $first: '$diagnosis' }, count: { $sum: 1 } } },
            { $sort: { count: -1 } },
            { $limit: 6 },
          ])
        : Promise.resolve([]),
      billing
        ? Bill.aggregate([
            { $match: { doctorId: did, status: { $nin: NON_REVENUE }, ...(since ? { createdAt: { $gte: since } } : {}) } },
            { $group: { _id: null, revenue: { $sum: NET_EXPR }, bills: { $sum: 1 } } },
          ])
        : Promise.resolve([]),
    ]);

    // Diagnoses for the recent list (clinical users only).
    const consultByAppt = new Map();
    if (clinical && recent.length) {
      const cs = await Consultation.find({ appointmentId: { $in: recent.map((a) => a._id) } }).select('appointmentId diagnosis').lean();
      cs.forEach((c) => consultByAppt.set(String(c.appointmentId), c.diagnosis));
    }

    const counts = Object.fromEntries(statusAgg.map((s) => [s._id, s.count]));
    const booked = statusAgg.reduce((a, s) => a + (s._id === 'Cancelled' ? 0 : s.count), 0);
    const visitMap = Object.fromEntries(visitAgg.map((v) => [v._id || 'New', v.count]));
    const monthMap = new Map(monthlyAgg.map((m) => [`${m._id.y}-${m._id.m}`, m]));
    const monthly = Array.from({ length: 6 }, (_, i) => {
      const d = new Date(sixMonthsAgo.getFullYear(), sixMonthsAgo.getMonth() + i, 1);
      const m = monthMap.get(`${d.getFullYear()}-${d.getMonth() + 1}`);
      return { month: MONTHS[d.getMonth()], appointments: m ? m.appointments : 0, completed: m ? m.completed : 0 };
    });
    const pf = patientAgg[0] || { total: [], top: [] };

    const data = {
      doctor: {
        _id: String(doctor._id),
        name: doctor.name,
        email: doctor.email,
        phone: doctor.phone,
        department: doctor.department || '',
        specialization: doctor.specialization || '',
        designation: doctor.designation || '',
        employeeId: doctor.employeeId || '',
        status: doctor.status,
        joinedAt: doctor.createdAt,
      },
      period,
      access: { clinical, billing },
      stats: {
        booked,
        completed: counts.Completed || 0,
        waiting: (counts.Waiting || 0) + (counts['In Consultation'] || 0),
        noShows: counts['No Show'] || 0,
        cancelled: counts.Cancelled || 0,
        completionRate: booked ? round2(((counts.Completed || 0) / booked) * 100) : null,
        noShowRate: booked ? round2(((counts['No Show'] || 0) / booked) * 100) : null,
        uniquePatients: pf.total[0] ? pf.total[0].n : 0,
        newVisits: visitMap.New || 0,
        followUps: visitMap['Follow-up'] || 0,
        consultations: consultCount,
        revenue: billing ? round2(revenueAgg[0] ? revenueAgg[0].revenue : 0) : null,
      },
      monthly,
      topDiagnoses: diagnosisAgg.map((d) => ({ diagnosis: d.label, count: d.count })),
      regularPatients: pf.top
        .filter((r) => r.p)
        .map((r) => ({
          _id: String(r.p._id),
          patientId: r.p.patientId,
          name: `${r.p.firstName || ''} ${r.p.lastName || ''}`.trim(),
          visits: r.visits,
          lastVisit: r.lastVisit,
        })),
      recent: recent.map((a) => ({
        _id: String(a._id),
        appointmentId: a.appointmentId,
        date: a.appointmentDate,
        time: a.appointmentTime,
        status: a.status,
        visitType: a.visitType,
        reasonForVisit: a.reasonForVisit || '',
        diagnosis: clinical ? consultByAppt.get(String(a._id)) || '' : undefined,
        patient: a.patientId && typeof a.patientId === 'object'
          ? {
              _id: String(a.patientId._id),
              patientId: a.patientId.patientId,
              name: `${a.patientId.firstName || ''} ${a.patientId.lastName || ''}`.trim(),
              gender: a.patientId.gender,
              age: a.patientId.age,
            }
          : null,
      })),
    };

    await safeAudit(req, 'Doctor History Viewed', { doctorId: String(doctor._id), doctorName: doctor.name, period });
    return sendSuccess(res, 'Doctor history fetched', data);
  } catch (error) {
    return next(error);
  }
};

module.exports = { getPatientHistory, getDoctorHistory };
