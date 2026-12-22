const Consultation = require('../models/Consultation');
const Prescription = require('../models/Prescription');
const Appointment = require('../models/Appointment');
const Patient = require('../models/Patient');
const User = require('../models/User');
const AuditLog = require('../models/AuditLog');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { notify } = require('../utils/notificationService');
const { syncPrescriptionDispense } = require('../utils/prescriptionDispense');
const mongoose = require('mongoose');

/** Prescriptions are handed to the pharmacy: alert whoever can dispense them (never throws). */
const PHARMACY_AUDIENCE = ['prescriptions.dispense'];
const notifyPharmacy = async ({ prescription, appointment, updated = false }) => {
  try {
    if (!prescription) return;
    const [patient, doctor] = await Promise.all([
      Patient.findById(prescription.patientId).select('patientId firstName lastName').lean(),
      User.findById(prescription.doctorId).select('name').lean(),
    ]);
    const doctorName = doctor ? doctor.name : '';
    const patientName = patient ? `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || 'Patient' : 'Patient';
    const count = (prescription.medicines || []).length;
    const token = appointment && appointment.tokenNumber ? ` · Token #${appointment.tokenNumber}` : '';
    await notify({
      type: 'New Prescription',
      title: updated ? `Prescription updated: ${patientName}` : `New prescription: ${patientName}`,
      message: `${doctorName || 'The doctor'} ${updated ? 'changed' : 'prescribed'} ${count} medicine${count === 1 ? '' : 's'} for ${patientName}${patient ? ` (${patient.patientId})` : ''}${token}. Ready to dispense.`,
      severity: updated ? 'warning' : 'info',
      audiencePermissions: PHARMACY_AUDIENCE,
      link: '/prescriptions',
      // One alert per prescription (an update refreshes the same alert instead of stacking).
      dedupeKey: `rx-${prescription._id}${updated ? '-updated' : ''}`,
      meta: { prescriptionId: String(prescription._id), consultationId: String(prescription.consultationId) },
    });
  } catch (err) {
    console.error('[Consultations] Pharmacy notification failed:', err.message);
  }
};

const SORT_FIELDS = ['createdAt', 'updatedAt', 'diagnosis', 'status'];
const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
// Compare ObjectIds / populated docs / strings safely (=== between ObjectId and string is always false).
const sameId = (a, b) => String(a && a._id ? a._id : a) === String(b && b._id ? b._id : b);
const str = (v) => (v === undefined || v === null ? '' : String(v));
/** Catalogue link of a prescribed medicine: a well-formed id or null (free-text medicines have none). */
const catalogueId = (v) => {
  const id = str(v && v._id ? v._id : v);
  return /^[a-f\d]{24}$/i.test(id) ? id : null;
};

/**
 * Drop empty prescription rows and validate the rest against the Prescription schema
 * BEFORE anything is saved. Returns { medicines } or { error }.
 */
const prepareMedicines = (medicines) => {
  if (medicines === undefined || medicines === null) return { medicines: undefined };
  if (!Array.isArray(medicines)) return { error: 'medicines must be an array' };
  const cleaned = medicines
    .filter((m) => m && typeof m === 'object' && str(m.medicineName).trim())
    .map((m) => ({
      ...m,
      medicineName: str(m.medicineName).trim(),
      medicineId: catalogueId(m.medicineId),
    }));
  if (cleaned.length) {
    const probe = new Prescription({
      consultationId: new mongoose.Types.ObjectId(),
      patientId: new mongoose.Types.ObjectId(),
      doctorId: new mongoose.Types.ObjectId(),
      medicines: cleaned,
    });
    const err = probe.validateSync();
    if (err) {
      const first = Object.values(err.errors || {})[0];
      const m = first && first.path ? first.path.match(/^medicines\.(\d+)\.(\w+)$/) : null;
      const row = m ? ` (medicine ${Number(m[1]) + 1}${cleaned[Number(m[1])] ? `: ${cleaned[Number(m[1])].medicineName}` : ''})` : '';
      return { error: `Invalid prescription${row}: ${first ? first.message : err.message}` };
    }
  }
  return { medicines: cleaned };
};

const prepareProcedures = (procedures) => {
  if (procedures === undefined || procedures === null) return { procedures: undefined };
  if (!Array.isArray(procedures)) return { error: 'procedures must be an array' };
  const cleaned = procedures
    .filter((p) => p && typeof p === 'object' && str(p.procedureName).trim())
    .map((p) => ({
      procedureId: catalogueId(p.procedureId),
      procedureName: str(p.procedureName).trim().slice(0, 150),
      notes: str(p.notes).trim().slice(0, 300),
    }));
  return { procedures: cleaned };
};

// GET /api/v1/consultations
const getConsultations = async (req, res, next) => {
  try {
    const { doctorId, patientId, date, page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const query = {};

    if (req.user.role === 'Doctor') {
      query.doctorId = req.user.id;
    } else if (doctorId && doctorId !== 'all') {
      if (!isValidId(doctorId)) {
        return sendError(res, 'Invalid doctorId', null, HTTP_STATUS.BAD_REQUEST);
      }
      query.doctorId = String(doctorId);
    }

    if (patientId) {
      if (!isValidId(patientId)) {
        return sendError(res, 'Invalid patientId', null, HTTP_STATUS.BAD_REQUEST);
      }
      query.patientId = String(patientId);
    }

    if (date) {
      const targetDate = new Date(String(date));
      if (isNaN(targetDate.getTime())) {
        return sendError(res, 'Invalid date filter', null, HTTP_STATUS.BAD_REQUEST);
      }
      const startOfDay = new Date(targetDate.setHours(0, 0, 0, 0));
      const endOfDay = new Date(targetDate.setHours(23, 59, 59, 999));
      query.createdAt = { $gte: startOfDay, $lte: endOfDay };
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 200);
    const skip = (pageNum - 1) * limitNum;

    const sortField = SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'createdAt';
    const sortOption = { [sortField]: sortOrder === 'asc' ? 1 : -1 };

    const [consultations, total] = await Promise.all([
      Consultation.find(query)
        .populate('patientId', 'patientId firstName lastName phone gender age bloodGroup')
        .populate('doctorId', 'name email department')
        .populate('appointmentId', 'appointmentId appointmentTime tokenNumber priority')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Consultation.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Consultations retrieved successfully', consultations, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/consultations/:id
const getConsultationById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Consultation record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const consultation = await Consultation.findById(id)
      .populate('patientId')
      .populate('doctorId', 'name email department')
      .populate('appointmentId');

    if (!consultation) {
      return sendError(res, 'Consultation record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const prescription = await Prescription.findOne({ consultationId: consultation._id });

    return sendSuccess(res, 'Consultation details fetched', {
      consultation,
      prescription,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/consultations
const createConsultation = async (req, res, next) => {
  try {
    const {
      patientId,
      appointmentId,
      chiefComplaint,
      symptoms,
      diagnosis,
      vitals,
      clinicalNotes,
      advice,
      labRecommendations,
      followUp,
    } = req.body;

    if (!patientId || !appointmentId || !str(chiefComplaint).trim() || !str(diagnosis).trim()) {
      return sendError(
        res,
        'Patient, Appointment ID, Chief Complaint, and Diagnosis are required',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const prepared = prepareMedicines(req.body.medicines);
    if (prepared.error) {
      return sendError(res, prepared.error, null, HTTP_STATUS.BAD_REQUEST);
    }
    const medicines = prepared.medicines;
    const preparedProcs = prepareProcedures(req.body.procedures);
    if (preparedProcs.error) {
      return sendError(res, preparedProcs.error, null, HTTP_STATUS.BAD_REQUEST);
    }
    const procedures = preparedProcs.procedures || [];
    if (labRecommendations !== undefined && labRecommendations !== null && !Array.isArray(labRecommendations)) {
      return sendError(res, 'labRecommendations must be an array', null, HTTP_STATUS.BAD_REQUEST);
    }

    if ((!medicines || medicines.length === 0) && procedures.length === 0 && !str(advice).trim()) {
      return sendError(
        res,
        'At least one prescribed medicine, procedure, or clinical advice must be provided',
        null,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    if (!isValidId(patientId) || !isValidId(appointmentId)) {
      return sendError(res, 'Invalid patient or appointment reference', null, HTTP_STATUS.BAD_REQUEST);
    }

    const appointment = await Appointment.findById(appointmentId);
    if (!appointment) {
      return sendError(res, 'Appointment not found', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (!sameId(appointment.patientId, patientId)) {
      return sendError(res, 'Appointment does not belong to the selected patient', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (appointment.status === 'Cancelled') {
      return sendError(res, 'Cannot record a consultation for a cancelled appointment', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (req.user.role === 'Doctor' && !sameId(appointment.doctorId, req.user.id)) {
      return sendError(res, 'Access denied: this appointment is assigned to another doctor', null, HTTP_STATUS.FORBIDDEN);
    }

    const existingConsultation = await Consultation.exists({ appointmentId: appointment._id });
    if (existingConsultation) {
      return sendError(res, 'A consultation has already been recorded for this appointment', null, HTTP_STATUS.CONFLICT);
    }

    // The consulting doctor is the logged-in doctor; for admins/staff recording on behalf, the appointment's doctor.
    const doctorId = req.user.role === 'Doctor' ? req.user.id : appointment.doctorId;

    // Atomic claim: only one request can record the consultation for this appointment.
    const claim = await Appointment.findOneAndUpdate(
      { _id: appointment._id, consultationRecorded: { $ne: true }, status: { $ne: 'Cancelled' } },
      { $set: { consultationRecorded: true } },
      { new: false }
    );
    if (!claim) {
      const now = await Appointment.findById(appointment._id).select('status').lean();
      if (now && now.status === 'Cancelled') {
        return sendError(res, 'Cannot record a consultation for a cancelled appointment', null, HTTP_STATUS.BAD_REQUEST);
      }
      return sendError(res, 'A consultation has already been recorded for this appointment', null, HTTP_STATUS.CONFLICT);
    }

    let newConsultation = null;
    let newPrescription = null;
    try {
    // Create Consultation Record
    newConsultation = await Consultation.create({
      patientId,
      appointmentId,
      doctorId,
      chiefComplaint: str(chiefComplaint).trim(),
      symptoms: str(symptoms).trim(),
      diagnosis: str(diagnosis).trim(),
      vitals: vitals && typeof vitals === 'object' ? vitals : {},
      clinicalNotes: str(clinicalNotes).trim(),
      advice: str(advice).trim(),
      labRecommendations: labRecommendations || [],
      procedures,
      followUp: followUp && typeof followUp === 'object' ? followUp : { required: false, date: null, remarks: '' },
      status: 'Completed',
    });

    // Create Prescription Record if medicines provided (already validated above)
    if (medicines && medicines.length > 0) {
      newPrescription = await Prescription.create({
        consultationId: newConsultation._id,
        patientId,
        doctorId,
        medicines,
      });
    }

    // Update Appointment Status to Completed (never over a cancellation)
    await Appointment.updateOne({ _id: appointment._id, status: { $ne: 'Cancelled' } }, { $set: { status: 'Completed' } });
    } catch (err) {
      // Undo everything so the doctor can simply retry.
      if (newPrescription) await Prescription.deleteOne({ _id: newPrescription._id }).catch(() => {});
      if (newConsultation) await Consultation.deleteOne({ _id: newConsultation._id }).catch(() => {});
      await Appointment.updateOne({ _id: appointment._id }, { $set: { consultationRecorded: false, status: claim.status } }).catch(() => {});
      if (err && err.name === 'ValidationError') {
        return sendError(res, `Could not save the consultation: ${err.message}`, null, HTTP_STATUS.BAD_REQUEST);
      }
      throw err;
    }

    // Record Audit Logs
    await AuditLog.create({
      action: 'Consultation Created',
      performedBy: req.user.id,
      details: { consultationId: newConsultation._id, appointmentId },
    });

    if (newPrescription) {
      await AuditLog.create({
        action: 'Prescription Created',
        performedBy: req.user.id,
        details: { prescriptionId: newPrescription._id, medicinesCount: medicines.length },
      });
    }

    if (followUp && followUp.required) {
      await AuditLog.create({
        action: 'Follow-up Scheduled',
        performedBy: req.user.id,
        details: { followUpDate: followUp.date },
      });
    }

    // Hand the prescription to the pharmacy queue.
    if (newPrescription) await notifyPharmacy({ prescription: newPrescription, appointment });

    return sendSuccess(
      res,
      'Consultation completed and prescription generated successfully',
      {
        consultation: newConsultation,
        prescription: newPrescription,
      },
      HTTP_STATUS.CREATED
    );
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/consultations/:id
const updateConsultation = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      chiefComplaint,
      symptoms,
      diagnosis,
      vitals,
      clinicalNotes,
      advice,
      labRecommendations,
      followUp,
    } = req.body;

    if (!isValidId(id)) {
      return sendError(res, 'Consultation record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const prepared = prepareMedicines(req.body.medicines);
    if (prepared.error) {
      return sendError(res, prepared.error, null, HTTP_STATUS.BAD_REQUEST);
    }
    const medicines = prepared.medicines;
    const preparedProcs = prepareProcedures(req.body.procedures);
    if (preparedProcs.error) {
      return sendError(res, preparedProcs.error, null, HTTP_STATUS.BAD_REQUEST);
    }
    const procedures = preparedProcs.procedures;
    if (labRecommendations !== undefined && labRecommendations !== null && !Array.isArray(labRecommendations)) {
      return sendError(res, 'labRecommendations must be an array', null, HTTP_STATUS.BAD_REQUEST);
    }

    const consultation = await Consultation.findById(id);
    if (!consultation) {
      return sendError(res, 'Consultation record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Doctor ownership check (only doctor who created or Admin can edit).
    // req.user.id is an ObjectId, so compare string forms on both sides.
    if (req.user.role === 'Doctor' && !sameId(consultation.doctorId, req.user.id)) {
      return sendError(res, 'Access denied: You can only edit your own consultations', null, HTTP_STATUS.FORBIDDEN);
    }

    Object.assign(consultation, {
      chiefComplaint: chiefComplaint || consultation.chiefComplaint,
      symptoms: symptoms !== undefined ? symptoms : consultation.symptoms,
      diagnosis: diagnosis || consultation.diagnosis,
      vitals: vitals || consultation.vitals,
      clinicalNotes: clinicalNotes !== undefined ? clinicalNotes : consultation.clinicalNotes,
      advice: advice !== undefined ? advice : consultation.advice,
      labRecommendations: labRecommendations || consultation.labRecommendations,
      procedures: procedures !== undefined ? procedures : consultation.procedures,
      followUp: followUp || consultation.followUp,
    });

    // Validate the complete result before writing anything.
    const finalAdvice = str(consultation.advice).trim();
    const hasProcs = Array.isArray(consultation.procedures) && consultation.procedures.length > 0;
    const hasExistingRx = medicines === undefined ? await Prescription.exists({ consultationId: consultation._id }) : false;
    if ((Array.isArray(medicines) ? medicines.length === 0 : !hasExistingRx) && !hasProcs && !finalAdvice) {
      return sendError(res, 'At least one prescribed medicine, procedure, or clinical advice must be provided', null, HTTP_STATUS.BAD_REQUEST);
    }
    const consultErr = consultation.validateSync();
    if (consultErr) {
      return sendError(res, `Could not save the consultation: ${consultErr.message}`, null, HTTP_STATUS.BAD_REQUEST);
    }

    await consultation.save();

    let updatedPrescription;
    const previousRx = Array.isArray(medicines)
      ? await Prescription.findOne({ consultationId: consultation._id }).select('_id dispenseStatus').lean()
      : null;
    if (Array.isArray(medicines) && medicines.length > 0) {
      updatedPrescription = await Prescription.findOneAndUpdate(
        { consultationId: consultation._id },
        {
          $set: { medicines },
          $setOnInsert: {
            consultationId: consultation._id,
            patientId: consultation.patientId,
            doctorId: consultation.doctorId,
          },
        },
        { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
      );
    } else if (Array.isArray(medicines) && medicines.length === 0) {
      // Explicit empty list clears the prescription (advice was checked above).
      await Prescription.deleteOne({ consultationId: consultation._id });
      updatedPrescription = null;
    } else {
      updatedPrescription = await Prescription.findOne({ consultationId: consultation._id });
    }

    // Keep the pharmacy queue in step with the doctor's changes.
    if (Array.isArray(medicines) && medicines.length > 0 && updatedPrescription) {
      const synced = await syncPrescriptionDispense(consultation._id);
      if (synced) updatedPrescription = await Prescription.findById(updatedPrescription._id);
      const status = synced ? synced.dispenseStatus : updatedPrescription.dispenseStatus;
      if (!previousRx) {
        await notifyPharmacy({ prescription: updatedPrescription });
      } else if (['Pending', 'Partially Dispensed'].includes(status)) {
        await notifyPharmacy({ prescription: updatedPrescription, updated: true });
      }
    }

    await AuditLog.create({
      action: 'Consultation Updated',
      performedBy: req.user.id,
      details: { consultationId: consultation._id },
    });

    return sendSuccess(res, 'Consultation updated successfully', {
      consultation,
      prescription: updatedPrescription,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/doctors/queue (Doctor's live today queue)
const getDoctorQueue = async (req, res, next) => {
  try {
    const doctorId = req.user.role === 'Doctor' ? String(req.user.id) : req.query.doctorId;
    if (doctorId && doctorId !== 'all' && !isValidId(doctorId)) {
      return sendError(res, 'Invalid doctorId', null, HTTP_STATUS.BAD_REQUEST);
    }

    const today = new Date();
    const startOfDay = new Date(today.setHours(0, 0, 0, 0));
    const endOfDay = new Date(today.setHours(23, 59, 59, 999));

    const query = {
      appointmentDate: { $gte: startOfDay, $lte: endOfDay },
    };

    if (doctorId && doctorId !== 'all') {
      query.doctorId = String(doctorId);
    }
    query.status = { $ne: 'Cancelled' };

    const queueAppointments = await Appointment.find(query)
      .populate('patientId')
      .populate('doctorId', 'name department')
      .sort({ tokenNumber: 1 });

    return sendSuccess(res, "Today's Doctor Queue fetched", queueAppointments);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getConsultations,
  getConsultationById,
  createConsultation,
  updateConsultation,
  getDoctorQueue,
};
