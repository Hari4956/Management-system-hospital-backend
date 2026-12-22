const mongoose = require('mongoose');

const billSchema = new mongoose.Schema(
  {
    billNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    patientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Patient',
      required: true,
    },
    consultationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Consultation',
      default: null,
    },
    doctorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    subtotal: {
      type: Number,
      default: 0,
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
    grandTotal: {
      type: Number,
      required: true,
      min: 0,
    },
    // Rounding to the nearest rupee (Settings → Tax → Round off): grandTotal already includes
    // it (grandTotal = subtotal - discount + gst + roundOff), between -0.50 and +0.50.
    roundOff: {
      type: Number,
      default: 0,
    },
    // True when the bill was rounded; returns then keep the remaining total a whole rupee.
    roundOffApplied: {
      type: Boolean,
      default: false,
    },
    paidAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    balanceAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    paymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Credit Card', 'Debit Card', 'Net Banking', 'Credit'],
      default: 'Cash',
    },
    paymentStatus: {
      type: String,
      enum: ['Paid', 'Partially Paid', 'Pending', 'Refunded'],
      default: 'Pending',
    },
    status: {
      type: String,
      enum: ['Draft', 'Completed', 'Cancelled', 'Partially Returned', 'Returned'],
      default: 'Completed',
    },
    // Cumulative value of medicines returned by the patient (reduces the bill).
    refundAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Cash actually handed back to the patient (cancellations, returns after payment).
    // paidAmount is kept net of this, so paidAmount is always "money we still hold".
    refundedToPatient: {
      type: Number,
      default: 0,
      min: 0,
    },
    // grandTotal - refundAmount (what the patient actually owes for the bill).
    netAmount: {
      type: Number,
      min: 0,
      default: function () {
        return this.grandTotal || 0;
      },
    },
    remarks: {
      type: String,
      default: '',
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Bill', billSchema);
