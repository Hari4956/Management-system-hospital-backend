const mongoose = require('mongoose');

const roleSchema = new mongoose.Schema(
  {
    roleName: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    description: {
      type: String,
      required: true,
      trim: true,
    },
    permissions: [
      {
        type: String,
        required: true,
      },
    ],
    isSystemRole: {
      type: Boolean,
      default: false,
    },
    // Release-time permission grants (config/seed.js NEW_ROLE_GRANTS) already applied to
    // this role. Each grant is applied once, so an admin who later removes it keeps it removed.
    seedGrantsApplied: {
      type: [String],
      default: [],
      select: false,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Role', roleSchema);
