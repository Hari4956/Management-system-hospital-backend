const mongoose = require('mongoose');

const DISPENSE_STATUSES = ['Pending', 'Partially Dispensed', 'Dispensed', 'Not Collected'];

const medicineItemSchema = new mongoose.Schema({
  // Set when the doctor picked the medicine from the pharmacy catalogue (null for free text).
  medicineId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Medicine',
    default: null,
  },
  medicineName: {
    type: String,
    required: true,
    trim: true,
  },
  strength: {
    type: String,
    default: '500mg',
  },
  dosage: {
    type: String,
    default: '1 tab',
  },
  frequency: {
    type: String,
    default: 'Twice daily',
  },
  duration: {
    type: String,
    default: '5 days',
  },
  morning: {
    type: Boolean,
    default: true,
  },
  afternoon: {
    type: Boolean,
    default: false,
  },
  night: {
    type: Boolean,
    default: true,
  },
  timing: {
    type: String,
    enum: ['After Food', 'Before Food', 'With Food'],
    default: 'After Food',
  },
  instructions: {
    type: String,
    default: '',
  },
});

const prescriptionSchema = new mongoose.Schema(
  {
    consultationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Consultation',
      required: true,
    },
    patientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Patient',
      required: true,
    },
    doctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    medicines: [medicineItemSchema],
    // Pharmacy hand-off: every new prescription lands in the pharmacist's queue as Pending.
    // Billing the consultation's medicines moves it to Dispensed / Partially Dispensed
    // (utils/prescriptionDispense.js); the pharmacist can also close or reopen it by hand.
    dispenseStatus: {
      type: String,
      enum: DISPENSE_STATUSES,
      default: 'Pending',
    },
    dispensedAt: {
      type: Date,
      default: null,
    },
    dispensedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    dispenseNote: {
      type: String,
      trim: true,
      default: '',
      maxlength: 300,
    },
  },
  { timestamps: true }
);

prescriptionSchema.index({ consultationId: 1 });
prescriptionSchema.index({ dispenseStatus: 1, createdAt: -1 });

const Prescription = mongoose.model('Prescription', prescriptionSchema);
Prescription.DISPENSE_STATUSES = DISPENSE_STATUSES;

module.exports = Prescription;
