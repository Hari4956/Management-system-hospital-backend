const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema(
  {
    billId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Bill',
      required: true,
    },
    paymentMethod: {
      type: String,
      enum: ['Cash', 'UPI', 'Credit Card', 'Debit Card', 'Net Banking', 'Credit'],
      default: 'Cash',
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    // 'Refund' = money handed back to the patient (bill cancelled, or medicines returned
    // after paying). Collections = Payments − Refunds. Existing records default to 'Payment'.
    type: {
      type: String,
      enum: ['Payment', 'Refund'],
      default: 'Payment',
    },
    transactionReference: {
      type: String,
      default: '',
      trim: true,
    },
    paymentDate: {
      type: Date,
      default: Date.now,
    },
    receivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Payment', paymentSchema);
