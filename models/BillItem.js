const mongoose = require('mongoose');

const billItemSchema = new mongoose.Schema(
  {
    billId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Bill',
      required: true,
    },
    medicineId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Medicine',
      default: null,
    },
    procedureId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Procedure',
      default: null,
    },
    inventoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Inventory',
      default: null,
    },
    batchNumber: {
      type: String,
      default: '',
      trim: true,
    },
    itemType: {
      type: String,
      enum: ['ConsultationFee', 'Medicine', 'Procedure'],
      default: 'Medicine',
    },
    description: {
      type: String,
      default: '',
    },
    quantity: {
      type: Number,
      default: 1,
      min: 1,
    },
    // Units of this line already returned by the patient.
    returnedQuantity: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Set once when the bill is cancelled and this line's stock was restored.
    restockedOnCancel: {
      type: Boolean,
      default: false,
    },
    unitPrice: {
      type: Number,
      required: true,
      min: 0,
    },
    discount: {
      type: Number,
      default: 0,
      min: 0,
    },
    gst: {
      type: Number,
      default: 0,
      min: 0,
    },
    total: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('BillItem', billItemSchema);
