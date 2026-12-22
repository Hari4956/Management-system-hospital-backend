const mongoose = require('mongoose');

const backupSchema = new mongoose.Schema(
  {
    backupName: {
      type: String,
      required: true,
      trim: true,
    },
    fileSize: {
      type: String,
      default: '0 KB',
    },
    status: {
      type: String,
      enum: ['Completed', 'Failed', 'In Progress'],
      default: 'Completed',
    },
    collections: {
      type: [String],
      default: [],
    },
    // Size of the export file in bytes (fileSize keeps the human-readable form).
    sizeBytes: {
      type: Number,
      default: 0,
    },
    // File name relative to server/backups/ (always `<_id>.json`).
    filePath: {
      type: String,
      default: '',
    },
    documentCounts: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    errorMessage: {
      type: String,
      default: '',
    },
    lastRestoredAt: {
      type: Date,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Backup', backupSchema);
