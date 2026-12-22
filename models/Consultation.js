const mongoose = require('mongoose');

const consultationSchema = new mongoose.Schema(
  {
    patientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Patient',
      required: true,
    },
    appointmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Appointment',
      required: true,
    },
    doctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    chiefComplaint: {
      type: String,
      required: true,
      trim: true,
    },
    symptoms: {
      type: String,
      default: '',
      trim: true,
    },
    diagnosis: {
      type: String,
      required: true,
      trim: true,
    },
    vitals: {
      height: { type: String, default: '' },
      weight: { type: String, default: '' },
      bp: { type: String, default: '' },
      pulse: { type: String, default: '' },
      temperature: { type: String, default: '' },
      respRate: { type: String, default: '' },
      spo2: { type: String, default: '' },
    },
    clinicalNotes: {
      type: String,
      default: '',
      trim: true,
    },
    advice: {
      type: String,
      default: '',
      trim: true,
    },
    labRecommendations: [
      {
        type: String,
      },
    ],
    procedures: [
      {
        _id: false,
        procedureId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Procedure',
          default: null,
        },
        procedureName: {
          type: String,
          required: true,
          trim: true,
        },
        notes: {
          type: String,
          default: '',
          trim: true,
        },
      },
    ],
    followUp: {
      required: { type: Boolean, default: false },
      date: { type: Date, default: null },
      remarks: { type: String, default: '' },
    },
    status: {
      type: String,
      enum: ['Waiting', 'In Consultation', 'Completed'],
      default: 'Completed',
    },
  },
  { timestamps: true }
);

// Query support (non-unique so existing data can never block index builds).
consultationSchema.index({ appointmentId: 1 });
consultationSchema.index({ patientId: 1, createdAt: -1 });
consultationSchema.index({ doctorId: 1, createdAt: -1 });

module.exports = mongoose.model('Consultation', consultationSchema);
