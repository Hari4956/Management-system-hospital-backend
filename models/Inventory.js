const mongoose = require('mongoose');

const inventorySchema = new mongoose.Schema(
  {
    medicineId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Medicine',
      required: true,
    },
    batchNumber: {
      type: String,
      required: true,
      trim: true,
    },
    manufacturingDate: {
      type: Date,
      default: null,
    },
    expiryDate: {
      type: Date,
      required: true,
    },
    purchasePrice: {
      type: Number,
      required: true,
      min: 0,
    },
    sellingPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    quantity: {
      type: Number,
      required: true,
      min: 0,
    },
    availableQuantity: {
      type: Number,
      required: true,
      min: 0,
    },
    rackNumber: {
      type: String,
      default: 'Rack A1',
      trim: true,
    },
    storageLocation: {
      type: String,
      default: 'Main Pharmacy Store',
      trim: true,
    },
    status: {
      type: String,
      enum: ['Active', 'Low Stock', 'Expiring', 'Expired', 'Out of Stock'],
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

// Compound index: unique batch per medicine
inventorySchema.index({ medicineId: 1, batchNumber: 1 }, { unique: true });

module.exports = mongoose.model('Inventory', inventorySchema);
