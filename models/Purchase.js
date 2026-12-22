const mongoose = require('mongoose');

const purchaseSchema = new mongoose.Schema(
  {
    purchaseNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    supplierId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Supplier',
      required: true,
    },
    invoiceNumber: {
      type: String,
      required: true,
      trim: true,
    },
    invoiceDate: {
      type: Date,
      required: true,
    },
    purchaseDate: {
      type: Date,
      required: true,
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
      enum: ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Credit'],
      default: 'Cash',
    },
    paymentStatus: {
      type: String,
      enum: ['Paid', 'Partially Paid', 'Pending'],
      default: 'Pending',
    },
    status: {
      type: String,
      enum: ['Draft', 'Completed', 'Cancelled', 'Partially Returned', 'Returned'],
      default: 'Completed',
    },
    // Cumulative value of items returned to the supplier (reduces the payable).
    returnAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // grandTotal - returnAmount
    netAmount: {
      type: Number,
      min: 0,
      default: function () {
        return this.grandTotal || 0;
      },
    },
    // Money paid to the supplier on a purchase that was later cancelled (they owe it back).
    supplierCreditDue: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Ledger of supplier payment instalments (amount, method, reference, who and when).
    payments: [
      {
        amount: { type: Number, required: true, min: 0 },
        paymentMethod: { type: String, default: 'Cash' },
        reference: { type: String, default: '' },
        paidAt: { type: Date, default: Date.now },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      },
    ],
    remarks: {
      type: String,
      default: '',
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    // Set when the purchase is cancelled (the record is kept, not deleted).
    cancelledAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// One active invoice number per supplier. Cancelled purchases carry their cancellation time,
// so they never block re-entering a corrected invoice with the same number.
purchaseSchema.index({ supplierId: 1, invoiceNumber: 1, cancelledAt: 1 }, { unique: true, name: 'supplier_invoice_active_unique' });

module.exports = mongoose.model('Purchase', purchaseSchema);
