const mongoose = require('mongoose');

const appointmentSchema = new mongoose.Schema(
  {
    appointmentId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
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
    department: {
      type: String,
      default: 'General Medicine',
      trim: true,
    },
    appointmentDate: {
      type: Date,
      required: true,
    },
    appointmentTime: {
      type: String,
      required: true,
      trim: true,
    },
    tokenNumber: {
      type: Number,
      required: true,
    },
    visitType: {
      type: String,
      enum: ['New', 'Follow-up'],
      default: 'New',
    },
    reasonForVisit: {
      type: String,
      default: '',
      trim: true,
    },
    priority: {
      type: String,
      enum: ['Normal', 'Urgent', 'Emergency'],
      default: 'Normal',
    },
    // Set atomically when a consultation is being recorded, so a double submit cannot
    // create two consultations for one appointment.
    consultationRecorded: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ['Waiting', 'In Consultation', 'Completed', 'Cancelled', 'No Show'],
      default: 'Waiting',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

// Query support: daily doctor queues / token lookup, patient history.
appointmentSchema.index({ doctorId: 1, appointmentDate: 1, tokenNumber: 1 });
appointmentSchema.index({ patientId: 1, appointmentDate: -1 });

module.exports = mongoose.model('Appointment', appointmentSchema);
