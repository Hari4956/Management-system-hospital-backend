const mongoose = require('mongoose');

const procedureSchema = new mongoose.Schema(
  {
    procedureId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    procedureName: {
      type: String,
      required: true,
      trim: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
    },
    department: {
      type: String,
      default: '',
      trim: true,
    },
    durationMinutes: {
      type: Number,
      default: 30,
      min: 0,
    },
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    gst: {
      type: Number,
      default: 18,
      min: 0,
      max: 28,
    },
    description: {
      type: String,
      default: '',
      trim: true,
    },
    status: {
      type: String,
      enum: ['Active', 'Inactive'],
      default: 'Active',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

procedureSchema.index({ procedureName: 1, category: 1 }, { unique: true });

module.exports = mongoose.model('Procedure', procedureSchema);
