const mongoose = require('mongoose');

const LEAVE_TYPES = ['Leave', 'Sick Leave', 'Conference', 'Holiday', 'Emergency', 'Other'];

/** A full-day unavailability period for a doctor (inclusive start and end dates). */
const doctorLeaveSchema = new mongoose.Schema(
  {
    doctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    // Local midnight of the first and last day of leave (inclusive).
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    type: { type: String, enum: LEAVE_TYPES, default: 'Leave' },
    reason: { type: String, default: '', trim: true, maxlength: 300 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

doctorLeaveSchema.index({ doctorId: 1, startDate: 1, endDate: 1 });

const DoctorLeave = mongoose.model('DoctorLeave', doctorLeaveSchema);
DoctorLeave.TYPES = LEAVE_TYPES;

module.exports = DoctorLeave;
