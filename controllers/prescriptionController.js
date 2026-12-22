/**
 * Pharmacy prescription queue.
 *
 *   GET   /api/v1/prescriptions/queue              prescriptions waiting at (or handled by) the pharmacy
 *   GET   /api/v1/prescriptions/:id/document       the printable Rx (what the doctor hands over)
 *   PATCH /api/v1/prescriptions/:id/dispense-status close / reopen a prescription by hand
 *
 * Dispensing itself happens through billing: a bill raised against the consultation deducts
 * stock and moves the prescription to Dispensed / Partially Dispensed (utils/prescriptionDispense).
 */
const mongoose = require('mongoose');
const Prescription = require('../models/Prescription');
const Consultation = require('../models/Consultation');
const Patient = require('../models/Patient');
const Bill = require('../models/Bill');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { safeRegex } = require('../utils/escapeRegex');
const { syncPrescriptionDispense } = require('../utils/prescriptionDispense');

const STATUSES = Prescription.DISPENSE_STATUSES;
const OPEN_STATUSES = ['Pending', 'Partially Dispensed'];
const PATIENT_FIELDS = 'patientId firstName lastName phone gender age bloodGroup allergies';
const isValidId = (id) => /^[a-f\d]{24}$/i.test(String(id || '')) && mongoose.Types.ObjectId.isValid(String(id));

const dayRange = (ymd) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return null;
  const [y, m, d] = String(ymd).split('-').map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0);
  const end = new Date(y, m - 1, d, 23, 59, 59, 999);
  return isNaN(start.getTime()) ? null : { start, end };
};

const todayRange = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setHours(23, 59, 59, 999);
  return { start, end };
};

// GET /api/v1/prescriptions/queue?status=open|all|<status>&date=YYYY-MM-DD&search=&page=&limit=
const getQueue = async (req, res, next) => {
  try {
    const status = String(req.query.status || 'open');
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const query = {};
    if (status === 'open') query.dispenseStatus = { $in: OPEN_STATUSES };
    else if (status !== 'all') {
      if (!STATUSES.includes(status)) {
        return sendError(res, `Invalid status. Use open, all or one of: ${STATUSES.join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
      }
      query.dispenseStatus = status;
    }

    if (req.query.date) {
      const range = dayRange(req.query.date);
      if (!range) return sendError(res, 'Invalid date. Use YYYY-MM-DD', null, HTTP_STATUS.BAD_REQUEST);
      query.createdAt = { $gte: range.start, $lte: range.end };
    }

    const search = String(req.query.search || '').trim();
    if (search.length >= 2) {
      const rx = safeRegex(search);
      const patients = await Patient.find({ $or: [{ patientId: rx }, { firstName: rx }, { lastName: rx }, { phone: rx }] })
        .select('_id')
        .limit(200)
        .lean();
      query.patientId = { $in: patients.map((p) => p._id) };
    }

    // Open prescriptions are served first-come first-served; history newest first.
    const sort = status === 'open' ? { createdAt: 1 } : { createdAt: -1 };

    const today = todayRange();
    const [total, docs, pending, partial, dispensedToday, notCollectedToday] = await Promise.all([
      Prescription.countDocuments(query),
      Prescription.find(query)
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('patientId', PATIENT_FIELDS)
        .populate('doctorId', 'name department')
        .populate('dispensedBy', 'name')
        .lean(),
      Prescription.countDocuments({ dispenseStatus: 'Pending' }),
      Prescription.countDocuments({ dispenseStatus: 'Partially Dispensed' }),
      Prescription.countDocuments({ dispenseStatus: 'Dispensed', dispensedAt: { $gte: today.start, $lte: today.end } }),
      Prescription.countDocuments({ dispenseStatus: 'Not Collected', updatedAt: { $gte: today.start, $lte: today.end } }),
    ]);

    const consultationIds = docs.map((d) => d.consultationId);
    const [consultations, bills] = await Promise.all([
      Consultation.find({ _id: { $in: consultationIds } })
        .select('appointmentId createdAt')
        .populate('appointmentId', 'appointmentId tokenNumber appointmentTime appointmentDate')
        .lean(),
      Bill.find({ consultationId: { $in: consultationIds }, status: { $ne: 'Cancelled' } })
        .select('billNumber grandTotal netAmount paymentStatus status consultationId createdAt')
        .sort({ createdAt: 1 })
        .lean(),
    ]);
    const consultMap = new Map(consultations.map((c) => [String(c._id), c]));
    const billMap = new Map();
    for (const b of bills) {
      const key = String(b.consultationId);
      if (!billMap.has(key)) billMap.set(key, []);
      billMap.get(key).push({ _id: b._id, billNumber: b.billNumber, grandTotal: b.grandTotal, netAmount: b.netAmount, paymentStatus: b.paymentStatus, status: b.status });
    }

    const data = docs.map((d) => {
      const c = consultMap.get(String(d.consultationId));
      const apt = c && c.appointmentId && typeof c.appointmentId === 'object' ? c.appointmentId : null;
      return {
        _id: d._id,
        consultationId: d.consultationId,
        patient: d.patientId,
        doctor: d.doctorId,
        medicines: d.medicines || [],
        dispenseStatus: d.dispenseStatus || 'Pending',
        dispensedAt: d.dispensedAt,
        dispensedBy: d.dispensedBy,
        dispenseNote: d.dispenseNote || '',
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        appointment: apt ? { _id: apt._id, appointmentId: apt.appointmentId, tokenNumber: apt.tokenNumber, appointmentTime: apt.appointmentTime } : null,
        bills: billMap.get(String(d.consultationId)) || [],
      };
    });

    return sendSuccess(res, 'Pharmacy prescription queue', data, HTTP_STATUS.OK, {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      counts: { pending, partial, open: pending + partial, dispensedToday, notCollectedToday },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/prescriptions/:id/document
// The printed Rx only (no symptoms or private clinical notes).
const getPrescriptionDocument = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return sendError(res, 'Prescription not found', null, HTTP_STATUS.NOT_FOUND);
    const prescription = await Prescription.findById(id).lean();
    if (!prescription) return sendError(res, 'Prescription not found', null, HTTP_STATUS.NOT_FOUND);

    const consultation = await Consultation.findById(prescription.consultationId)
      .select('patientId doctorId createdAt chiefComplaint diagnosis vitals advice labRecommendations followUp')
      .populate('patientId', PATIENT_FIELDS)
      .populate('doctorId', 'name department')
      .lean();
    if (!consultation) return sendError(res, 'Consultation for this prescription was not found', null, HTTP_STATUS.NOT_FOUND);

    return sendSuccess(res, 'Prescription document', { consultation, prescription });
  } catch (error) {
    next(error);
  }
};

// Manual transitions allowed from the queue: { to: [allowed from] }
const MANUAL_TRANSITIONS = {
  'Not Collected': ['Pending', 'Partially Dispensed'], // patient left / will buy elsewhere
  Dispensed: ['Partially Dispensed'], // rest not needed or substituted
  Pending: ['Not Collected'], // patient came back
};

// PATCH /api/v1/prescriptions/:id/dispense-status  { status, note? }
const updateDispenseStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) return sendError(res, 'Prescription not found', null, HTTP_STATUS.NOT_FOUND);
    const target = String((req.body && req.body.status) || '');
    const note = String((req.body && req.body.note) || '').trim().slice(0, 300);
    const allowedFrom = MANUAL_TRANSITIONS[target];
    if (!allowedFrom) {
      return sendError(res, `Status can only be set to: ${Object.keys(MANUAL_TRANSITIONS).join(', ')}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const current = await Prescription.findById(id).select('dispenseStatus consultationId').lean();
    if (!current) return sendError(res, 'Prescription not found', null, HTTP_STATUS.NOT_FOUND);
    const from = current.dispenseStatus || 'Pending';
    if (!allowedFrom.includes(from)) {
      return sendError(res, `A ${from} prescription cannot be marked ${target}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    const set = { dispenseStatus: target, dispenseNote: note };
    if (target === 'Dispensed') {
      set.dispensedBy = req.user.id;
    }
    // Compare-and-set so two pharmacists cannot act on a stale screen.
    let updated = await Prescription.findOneAndUpdate({ _id: id, dispenseStatus: from }, { $set: set }, { new: true }).lean();
    if (!updated) {
      return sendError(res, 'This prescription was just updated by someone else. Please refresh.', null, HTTP_STATUS.CONFLICT);
    }
    // Reopening: work out Pending vs Partially Dispensed from any bills already raised.
    if (target === 'Pending') {
      updated = (await syncPrescriptionDispense(current.consultationId)) || updated;
    }

    await AuditLog.create({
      action: 'Prescription Dispense Status',
      performedBy: req.user.id,
      details: { prescriptionId: String(id), from, to: updated.dispenseStatus, note },
    }).catch((e) => console.error('[Prescriptions] audit failed:', e.message));

    return sendSuccess(res, `Prescription marked ${updated.dispenseStatus}`, updated);
  } catch (error) {
    next(error);
  }
};

module.exports = { getQueue, getPrescriptionDocument, updateDispenseStatus };
