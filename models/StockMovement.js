const mongoose = require('mongoose');

const stockMovementSchema = new mongoose.Schema(
  {
    inventoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Inventory',
      required: true,
    },
    medicineId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Medicine',
      required: true,
    },
    movementType: {
      type: String,
      enum: [
        'Purchase',
        'Sale',
        'Prescription Dispense',
        'Manual Adjustment',
        'Expired',
        'Damaged',
        'Returned',
      ],
      required: true,
    },
    quantity: {
      type: Number,
      required: true,
    },
    referenceType: {
      type: String,
      default: 'Manual',
    },
    referenceId: {
      type: String,
      default: '',
    },
    remarks: {
      type: String,
      default: '',
      trim: true,
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('StockMovement', stockMovementSchema);
