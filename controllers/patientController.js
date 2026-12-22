const mongoose = require('mongoose');
const Patient = require('../models/Patient');
const Appointment = require('../models/Appointment');
const Consultation = require('../models/Consultation');
const Bill = require('../models/Bill');
const AuditLog = require('../models/AuditLog');
const generatePatientId = require('../utils/patientIdGenerator');
const HTTP_STATUS = require('../constants/httpStatus');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const { escapeRegex, safeRegex } = require('../utils/escapeRegex');
const pickFields = require('../utils/pickFields');

const GENDERS = ['Male', 'Female', 'Other'];
const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Unknown'];
const STATUSES = ['Active', 'Inactive'];
const SORT_FIELDS = ['createdAt', 'updatedAt', 'patientId', 'firstName', 'lastName', 'age', 'status'];

// Fields a client may change via PUT. patientId / createdBy / timestamps are never editable.
const EDITABLE_FIELDS = [
  'firstName',
  'lastName',
  'gender',
  'dateOfBirth',
  'age',
  'bloodGroup',
  'phone',
  'email',
  'address',
  'emergencyContactName',
  'emergencyContactPhone',
  'allergies',
  'medicalNotes',
  'status',
];

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ''));
const str = (v) => (v === undefined || v === null ? '' : String(v));

// 7–15 digits, optional leading +, spaces or dashes allowed between digits.
const PHONE_RX = /^\+?\d(?:[\s-]?\d){6,14}$/;

/** Validate enum / numeric fields shared by create & update. Returns an error message or null. */
const validatePatientFields = (fields) => {
  if (fields.gender !== undefined && !GENDERS.includes(fields.gender)) {
    return `Invalid gender. Must be one of: ${GENDERS.join(', ')}`;
  }
  if (fields.bloodGroup !== undefined && !BLOOD_GROUPS.includes(fields.bloodGroup)) {
    return `Invalid blood group. Must be one of: ${BLOOD_GROUPS.join(', ')}`;
  }
  if (fields.status !== undefined && !STATUSES.includes(fields.status)) {
    return `Invalid status. Must be one of: ${STATUSES.join(', ')}`;
  }
  if (fields.age !== undefined && fields.age !== null && fields.age !== '') {
    const age = Number(fields.age);
    if (!Number.isFinite(age) || age < 0 || age > 150) {
      return 'Age must be a number between 0 and 150';
    }
  }
  if (fields.dateOfBirth && isNaN(new Date(fields.dateOfBirth).getTime())) {
    return 'Invalid date of birth';
  }
  if (fields.phone !== undefined && fields.phone !== null && !PHONE_RX.test(str(fields.phone).trim())) {
    return 'Enter a valid mobile number (digits only, 7 to 15 digits, optional +)';
  }
  if (fields.emergencyContactPhone && !PHONE_RX.test(str(fields.emergencyContactPhone).trim())) {
    return 'Enter a valid emergency contact number (digits only, 7 to 15 digits, optional +)';
  }
  return null;
};

// GET /api/v1/patients
const getPatients = async (req, res, next) => {
  try {
    const { search, gender, bloodGroup, status, page = 1, limit = 10, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;

    const query = {};

    if (search) {
      const rx = safeRegex(search);
      query.$or = [{ patientId: rx }, { firstName: rx }, { lastName: rx }, { phone: rx }];
    }

    if (gender && gender !== 'all') {
      query.gender = new RegExp(`^${escapeRegex(gender)}$`, 'i');
    }

    if (bloodGroup && bloodGroup !== 'all') {
      query.bloodGroup = String(bloodGroup);
    }

    if (status && status !== 'all') {
      query.status = String(status);
    }

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 200);
    const skip = (pageNum - 1) * limitNum;

    const sortField = SORT_FIELDS.includes(String(sortBy)) ? String(sortBy) : 'createdAt';
    const sortOption = { [sortField]: sortOrder === 'asc' ? 1 : -1 };

    const [patients, total] = await Promise.all([
      Patient.find(query)
        .populate('createdBy', 'name email')
        .sort(sortOption)
        .skip(skip)
        .limit(limitNum),
      Patient.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limitNum) || 1;

    return sendSuccess(res, 'Patients retrieved successfully', patients, HTTP_STATUS.OK, {
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/patients/search (Quick Autocomplete)
const searchPatients = async (req, res, next) => {
  try {
    const q = str(req.query.q).trim();
    if (q.length < 2) {
      return sendSuccess(res, 'Patients query too short', []);
    }

    const rx = safeRegex(q);
    const patients = await Patient.find({
      $or: [{ patientId: rx }, { firstName: rx }, { lastName: rx }, { phone: rx }],
    })
      .limit(10)
      .select('patientId firstName lastName gender age bloodGroup phone status allergies')
      .lean();

    // Returning-patient hint: number of visits and the most recent one.
    const visits = patients.length
      ? await Appointment.aggregate([
          { $match: { patientId: { $in: patients.map((p) => p._id) }, status: { $nin: ['Cancelled', 'No Show'] } } },
          { $group: { _id: '$patientId', visits: { $sum: 1 }, lastVisit: { $max: '$appointmentDate' } } },
        ])
      : [];
    const visitMap = new Map(visits.map((v) => [String(v._id), v]));
    const enriched = patients.map((p) => {
      const v = visitMap.get(String(p._id));
      return { ...p, visits: v ? v.visits : 0, lastVisit: v ? v.lastVisit : null };
    });

    return sendSuccess(res, 'Patients matched', enriched);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/patients/:id
const getPatientById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);
    }
    const patient = await Patient.findById(id).populate('createdBy updatedBy', 'name email');

    if (!patient) {
      return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    // Record Audit Log for Patient Viewed
    await AuditLog.create({
      action: 'Patient Viewed',
      performedBy: req.user.id,
      details: { patientId: patient.patientId, patientName: `${patient.firstName} ${patient.lastName}`.trim() },
    });

    return sendSuccess(res, 'Patient record fetched', patient);
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/patients
const createPatient = async (req, res, next) => {
  try {
    const {
      firstName,
      lastName,
      gender,
      dateOfBirth,
      age,
      bloodGroup,
      phone,
      email,
      address,
      emergencyContactName,
      emergencyContactPhone,
      allergies,
      medicalNotes,
      status,
      forceCreate,
    } = req.body;

    const fName = str(firstName).trim();
    const fPhone = str(phone).trim();

    if (!fName || !fPhone) {
      return sendError(res, 'First name and mobile phone number are required', null, HTTP_STATUS.BAD_REQUEST);
    }

    const validationError = validatePatientFields({
      gender: gender || undefined,
      bloodGroup: bloodGroup || undefined,
      status: status || undefined,
      age,
      dateOfBirth,
      phone: fPhone,
      emergencyContactPhone,
    });
    if (validationError) {
      return sendError(res, validationError, null, HTTP_STATUS.BAD_REQUEST);
    }

    // Duplicate Check Warning based on Name + Mobile Phone
    if (!forceCreate) {
      const duplicateCheck = await Patient.findOne({
        firstName: new RegExp(`^${escapeRegex(fName)}$`, 'i'),
        phone: fPhone,
      });

      if (duplicateCheck) {
        return res.status(HTTP_STATUS.CONFLICT).json({
          success: false,
          isDuplicateWarning: true,
          message: `Duplicate Patient Warning: A patient named "${duplicateCheck.firstName} ${duplicateCheck.lastName}" with mobile number ${duplicateCheck.phone} (ID: ${duplicateCheck.patientId}) is already registered.`,
          existingPatient: duplicateCheck,
        });
      }
    }

    const patientId = await generatePatientId();

    const newPatient = await Patient.create({
      patientId,
      firstName: fName,
      lastName: str(lastName).trim(),
      gender: gender || 'Male',
      dateOfBirth: dateOfBirth || null,
      age: age ? parseInt(age, 10) || 0 : 0,
      bloodGroup: bloodGroup || 'Unknown',
      phone: fPhone,
      email: str(email).toLowerCase().trim(),
      address: str(address).trim(),
      emergencyContactName: str(emergencyContactName).trim(),
      emergencyContactPhone: str(emergencyContactPhone).trim(),
      allergies: str(allergies).trim(),
      medicalNotes: str(medicalNotes).trim(),
      status: status || 'Active',
      createdBy: req.user.id,
    });

    // Record Audit Log
    await AuditLog.create({
      action: 'Patient Created',
      performedBy: req.user.id,
      details: {
        patientId,
        name: `${newPatient.firstName} ${newPatient.lastName}`.trim(),
        phone: newPatient.phone,
      },
    });

    return sendSuccess(res, 'Patient registered successfully', newPatient, HTTP_STATUS.CREATED);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/patients/:id
const updatePatient = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const updateFields = pickFields(req.body, EDITABLE_FIELDS);

    if (updateFields.firstName !== undefined && !str(updateFields.firstName).trim()) {
      return sendError(res, 'First name cannot be empty', null, HTTP_STATUS.BAD_REQUEST);
    }
    if (updateFields.phone !== undefined && !str(updateFields.phone).trim()) {
      return sendError(res, 'Mobile phone number cannot be empty', null, HTTP_STATUS.BAD_REQUEST);
    }
    const validationError = validatePatientFields(updateFields);
    if (validationError) {
      return sendError(res, validationError, null, HTTP_STATUS.BAD_REQUEST);
    }
    if (updateFields.age === '' || updateFields.age === null) updateFields.age = 0;
    if (updateFields.dateOfBirth === '') updateFields.dateOfBirth = null;

    const patient = await Patient.findById(id);
    if (!patient) {
      return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    Object.assign(patient, updateFields);
    patient.updatedBy = req.user.id;
    await patient.save();

    // Record Audit Log
    await AuditLog.create({
      action: 'Patient Updated',
      performedBy: req.user.id,
      details: {
        patientId: patient.patientId,
        name: `${patient.firstName} ${patient.lastName}`.trim(),
        changedFields: Object.keys(updateFields),
      },
    });

    return sendSuccess(res, 'Patient details updated successfully', patient);
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/patients/:id
// Hard delete is only allowed for patients with no clinical/financial history.
// Patients with bills, consultations or appointments must be marked Inactive instead.
const deletePatient = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidId(id)) {
      return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const patient = await Patient.findById(id);
    if (!patient) {
      return sendError(res, 'Patient record not found', null, HTTP_STATUS.NOT_FOUND);
    }

    const [billCount, consultationCount, appointmentCount] = await Promise.all([
      Bill.countDocuments({ patientId: patient._id }),
      Consultation.countDocuments({ patientId: patient._id }),
      Appointment.countDocuments({ patientId: patient._id }),
    ]);

    if (billCount || consultationCount || appointmentCount) {
      return sendError(
        res,
        `Cannot delete patient ${patient.patientId}: linked to ${billCount} bill(s), ${consultationCount} consultation(s) and ${appointmentCount} appointment(s). Mark the patient as Inactive instead.`,
        { bills: billCount, consultations: consultationCount, appointments: appointmentCount },
        HTTP_STATUS.BAD_REQUEST
      );
    }

    await Patient.findByIdAndDelete(id);

    // Record Audit Log
    await AuditLog.create({
      action: 'Patient Deleted',
      performedBy: req.user.id,
      details: {
        deletedPatientId: patient.patientId,
        deletedName: `${patient.firstName} ${patient.lastName}`.trim(),
      },
    });

    return sendSuccess(res, 'Patient record deleted successfully');
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getPatients,
  searchPatients,
  getPatientById,
  createPatient,
  updatePatient,
  deletePatient,
};
