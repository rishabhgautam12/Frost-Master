const mongoose = require("mongoose");
const { applyRoundOff } = require("../utils/roundOff");
const { ITEM_STATUSES } = require("../utils/orderItems");

const orderPaymentSchema = new mongoose.Schema({
  refundedAmount: { type: Number, min: 0, default: 0 },
  amount: { type: Number, required: true, min: 0 },
  appliedAmount: { type: Number, min: 0, default: 0 },
  advanceAmount: { type: Number, min: 0, default: 0 },
  paymentMode: { type: String, enum: ["Cash", "UPI", "Card", "Bank Transfer", "Cheque"], default: "Cash" },
  date: { type: Date, default: Date.now },
  notes: { type: String, trim: true },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  recordedByName: { type: String, trim: true },
}, { _id: true });

const orderItemSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
  productName: String,
  hsnCode: { type: String, trim: true },
  description: { type: String, trim: true },
  qty: { type: Number, required: true, min: 1 },
  rate: { type: Number, required: true, min: 0 },
  billingRate: { type: Number, default: 0 },
  billingTotal: { type: Number, default: 0 },
  discount: { type: Number, default: 0, min: 0, max: 100 },
  discountAmount: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  warehouse: { type: String, trim: true, default: "Main Warehouse" },
  gstRate: { type: Number, default: 18 },
  gstAmount: { type: Number, default: 0 },
  transportAmount: { type: Number, default: 0 },
  transportGstRate: { type: Number, default: 0 },
  transportGstAmount: { type: Number, default: 0 },
  productType: { type: String, enum: ["Manufacturing", "Imported"], default: "Manufacturing" },
  // Item tracking. Left empty on older orders; see utils/orderItems.js.
  supplyStatus: { type: String, enum: ITEM_STATUSES },
  dispatchedQty: { type: Number, default: 0, min: 0 },
  dispatches: { type: [new mongoose.Schema({
    qty: { type: Number, required: true, min: 0 },
    date: { type: Date, required: true },
    notes: { type: String, trim: true },
    byName: String,
    statusBefore: String,
    sale: { type: mongoose.Schema.Types.ObjectId, ref: "Sale" }, // set when dispatched by converting the order
  })], default: [] },
  statusHistory: { type: [new mongoose.Schema({
    status: { type: String, required: true },
    qty: Number,
    notes: { type: String, trim: true },
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    byName: String,
  })], default: [] },
});

const orderSchema = new mongoose.Schema({
  orderNo: { type: String, unique: true },
  customer: { type: mongoose.Schema.Types.ObjectId, ref: "Customer" },
  customerName: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  createdByName: String,
  salesEmployee: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
  salesEmployeeName: { type: String, trim: true },
  saleType: { type: String, enum: ["GST Invoice", "Cash Sale"], default: "GST Invoice" },
  paymentMode: { type: String, default: "Credit" },
  date: { type: Date, default: Date.now },
  items: [orderItemSchema],
  subtotal: { type: Number, default: 0 },
  billingSubtotal: { type: Number, default: 0 },
  totalDiscount: { type: Number, default: 0 },
  transportTotal: { type: Number, default: 0 },
  totalGST: { type: Number, default: 0 },
  grandTotal: { type: Number, default: 0 },
  roundOff: { type: Number },
  amountPaid: { type: Number, default: 0 },
  payments: { type: [orderPaymentSchema], default: [] },
  refunds: { type: [require("./refundSchema")], default: [] },
  isInterState: { type: Boolean, default: false },
  notes: String,
  invoiceDetails: { type: mongoose.Schema.Types.Mixed, default: {} },
  status: { type: String, enum: ["Open", "Converted", "Cancelled"], default: "Open" },
  // Delivery commitment: promiseDate is the date promised to the customer, expectedDate the date we expect
  // to deliver. An open order past its expectedDate is overdue.
  promiseDate: Date,
  expectedDate: Date,
  readyToDispatch: { type: Boolean, default: false },
  readyAt: Date,
  readyByName: String,
  convertedSale: { type: mongoose.Schema.Types.ObjectId, ref: "Sale" },
  convertedAt: Date,
  sourceQuotation: { type: mongoose.Schema.Types.ObjectId, ref: "Quotation" },
}, { timestamps: true, optimisticConcurrency: true });

orderSchema.pre("save", async function (next) {
  if (!this.orderNo) {
    const count = await mongoose.model("Order").countDocuments();
    this.orderNo = `ORD-${new Date().getFullYear()}-${String(count + 1).padStart(4, "0")}`;
  }
  this.subtotal = this.items.reduce((sum, item) => sum + (+item.total || 0) + (+item.discountAmount || 0), 0);
  this.billingSubtotal = this.items.reduce((sum, item) => sum + (+item.billingTotal || 0), 0);
  this.totalDiscount = this.items.reduce((sum, item) => sum + (+item.discountAmount || 0), 0);
  this.transportTotal = this.items.reduce((sum, item) => sum + (+item.transportAmount || 0), 0);
  this.totalGST = this.items.reduce((sum, item) => sum + (+item.gstAmount || 0) + (+item.transportGstAmount || 0), 0);
  applyRoundOff(this, this.subtotal - this.totalDiscount + this.transportTotal + this.totalGST);
  next();
});

module.exports = mongoose.model("Order", orderSchema);
