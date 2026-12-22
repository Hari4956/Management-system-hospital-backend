const mongoose = require('mongoose');

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const shiftSchema = new mongoose.Schema(
  {
    // 24-hour "HH:mm"
    start: { type: String, required: true },
    end: { type: String, required: true },
    label: { type: String, default: '', trim: true }, // e.g. "Morning OPD", "Evening clinic"
  },
  { _id: false }
);

const doctorScheduleSchema = new mongoose.Schema(
  {
    doctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },
    // When false, the schedule is ignored and the doctor can be booked at any time.
    enabled: {
      type: Boolean,
      default: true,
    },
    // Weekly shifts. A day may have several shifts (e.g. morning + evening); a day with
    // no shifts is a day off.
    weekly: [
      {
        _id: false,
        day: { type: String, enum: DAYS, required: true },
        shifts: [shiftSchema],
      },
    ],
    // Length of one appointment slot, in minutes.
    slotMinutes: {
      type: Number,
      default: 15,
      min: 5,
      max: 120,
    },
    // Optional cap on appointments per day (0 = no cap).
    maxPatientsPerDay: {
      type: Number,
      default: 0,
      min: 0,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },

    // ---- Legacy fields (first version). Read only when `weekly` is empty. ----
    workingDays: [{ type: String, enum: DAYS }],
    consultationStartTime: { type: String },
    consultationEndTime: { type: String },
    breakTime: { type: String },
    isLeave: { type: Boolean },
  },
  { timestamps: true }
);

const DoctorSchedule = mongoose.model('DoctorSchedule', doctorScheduleSchema);
DoctorSchedule.DAYS = DAYS;

module.exports = DoctorSchedule;
