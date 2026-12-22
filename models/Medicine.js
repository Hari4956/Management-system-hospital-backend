const mongoose = require('mongoose');

const medicineSchema = new mongoose.Schema(
  {
    medicineId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    medicineName: {
      type: String,
      required: true,
      trim: true,
    },
    genericName: {
      type: String,
      default: '',
      trim: true,
    },
    brandName: {
      type: String,
      default: '',
      trim: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
    },
    manufacturer: {
      type: String,
      default: 'Generic Pharma',
      trim: true,
    },
    supplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Supplier',
      default: null,
    },
    supplierName: {
      type: String,
      default: '',
      trim: true,
    },
    medicineType: {
      type: String,
      enum: ['Tablet', 'Capsule', 'Syrup', 'Injection', 'Cream', 'Drops', 'Powder', 'Inhaler', 'Other'],
      default: 'Tablet',
    },
    strength: {
      type: String,
      default: '500mg',
      trim: true,
    },
    unit: {
      type: String,
      enum: ['Tablet', 'Capsule', 'Bottle', 'Tube', 'Piece', 'Strip', 'Vial'],
      default: 'Strip',
    },
    barcode: {
      type: String,
      default: '',
      trim: true,
    },
    hsnCode: {
      type: String,
      default: '3004',
      trim: true,
    },
    gst: {
      type: Number,
      default: 12,
      min: 0,
      max: 28,
    },
    purchasePrice: {
      type: Number,
      default: 0,
      min: 0,
    },
    sellingPrice: {
      type: Number,
      required: true,
      min: 0.01,
    },
    mrp: {
      type: Number,
      default: 0,
      min: 0,
    },
    minimumStock: {
      type: Number,
      default: 50,
      min: 0,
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

// Compound index for uniqueness: medicineName + strength + manufacturer
medicineSchema.index({ medicineName: 1, strength: 1, manufacturer: 1 }, { unique: true });

module.exports = mongoose.model('Medicine', medicineSchema);
