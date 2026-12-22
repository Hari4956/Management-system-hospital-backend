const mongoose = require('mongoose');

/** Case- and space-insensitive identity of a department name ("  cardiology " === "Cardiology"). */
const departmentKey = (name) =>
  String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

const departmentSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 60,
    },
    // Unique lowercase copy of the name, so "Cardiology" and "cardiology" cannot both exist.
    nameKey: {
      type: String,
      required: true,
      unique: true,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 200,
    },
    // Inactive departments are not offered for new staff; people already in one keep it.
    status: {
      type: String,
      enum: ['Active', 'Inactive'],
      default: 'Active',
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

departmentSchema.pre('validate', function setKey(next) {
  this.name = String(this.name || '')
    .trim()
    .replace(/\s+/g, ' ');
  this.nameKey = departmentKey(this.name);
  next();
});

const Department = mongoose.model('Department', departmentSchema);
Department.departmentKey = departmentKey;

module.exports = Department;
