const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema(
  {
    employeeId: {
      type: String,
      unique: true,
      trim: true,
      sparse: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    password: {
      type: String,
      required: true,
      select: false,
    },
    roleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Role',
      required: true,
    },
    department: {
      type: String,
      default: 'General',
      trim: true,
    },
    profilePhoto: {
      type: String,
      default: '',
    },
    status: {
      type: String,
      enum: ['Active', 'Inactive', 'active', 'inactive'],
      default: 'Active',
    },
    specialization: {
      type: String,
      default: '',
      trim: true,
    },
    // Optional self-service profile details (all additive / optional)
    designation: { type: String, default: '', trim: true },
    gender: { type: String, default: '', trim: true },
    dateOfBirth: { type: Date, default: null },
    address: { type: String, default: '', trim: true },
    qualification: { type: String, default: '', trim: true },
    registrationNumber: { type: String, default: '', trim: true },
    emergencyContactName: { type: String, default: '', trim: true },
    emergencyContactPhone: { type: String, default: '', trim: true },
    bio: { type: String, default: '', trim: true },
    lastLogin: {
      type: Date,
      default: null,
    },
    // Incremented to invalidate all issued access/refresh tokens (logout, password reset, deactivation).
    tokenVersion: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        delete ret.password;
        delete ret.tokenVersion;
        return ret;
      },
    },
  }
);

// Encrypt password using bcrypt before saving
userSchema.pre('save', async function (next) {
  if (!this.isModified('password')) {
    return next();
  }
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Compare user password
userSchema.methods.comparePassword = async function (enteredPassword) {
  if (!this.password || typeof enteredPassword !== 'string') return false;
  return bcrypt.compare(enteredPassword, this.password);
};

userSchema.methods.isActive = function () {
  return String(this.status || '').toLowerCase() === 'active';
};

module.exports = mongoose.model('User', userSchema);
