const mongoose = require("mongoose");

const CATEGORIES = ["Not Working", "Cooling Issue", "Damaged in Transit", "Body / Finish Defect", "Wrong Item", "Missing Parts", "Installation", "Other"];

const complaintSchema = new mongoose.Schema({
  complaintNo: { type: String, unique: true },
  referenceType: { type: String, enum: ["External", "Order", "Sale", "Purchase"], default: "External" },
  referenceId: { type: mongoose.Schema.Types.ObjectId },
  orderNo: { type: String, trim: true },
  invoiceNo: { type: String, trim: true },
  // The exact order/invoice line the complaint is about, and how many units are affected.
  referenceItem: { type: mongoose.Schema.Types.ObjectId },
  affectedQty: { type: Number, min: 1 },
  category: { type: String, enum: CATEGORIES, default: "Other" },
  dueDate: { type: Date },
  externalComplaintNo: { type: String, trim: true },
  source: { type: String, enum: ["Email", "Phone", "Walk-in", "Other"], default: "Email" },
  emailReference: { type: String, trim: true },
  phone: { type: String, trim: true },
  email: { type: String, trim: true },
  address: { type: String, trim: true },
  modelNumber: { type: String, trim: true },
  serialNumber: { type: String, trim: true },
  receivedAt: { type: Date },
  stage: { type: String, enum: ["New", "Assigned", "Visit Scheduled", "In Progress", "Waiting for Parts", "Waiting for Customer", "Closed"], default: "New" },
  assignedEmployee: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
  assignedEmployeeName: String,
  timeline: { type: [new mongoose.Schema({
    type: { type: String, required: true },
    occurredAt: { type: Date, required: true },
    recordedAt: { type: Date, default: Date.now },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    actorName: String,
    employee: { type: mongoose.Schema.Types.ObjectId, ref: "Employee" },
    employeeName: String,
    previousEmployeeName: String,
    stage: String,
    notes: String,
    problemFound: String,
    workDone: String,
    partsUsed: String,
    nextAction: String,
    scheduledAt: Date,
    customerFeedback: String,
  })], default: [] },
  referenceDate: { type: Date },
  partyName: { type: String, trim: true },
  product: { type: mongoose.Schema.Types.ObjectId, ref: "Product" },
  productName: { type: String, required: true, trim: true },
  productDescription: { type: String, trim: true },
  complaint: { type: String, required: true, trim: true },
  priority: { type: String, enum: ["Low", "Medium", "High", "Urgent"], default: "Medium" },
  status: { type: String, enum: ["Active", "Solved"], default: "Active" },
  resolution: { type: String, trim: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  createdByName: String,
  resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  resolvedByName: String,
  resolvedAt: Date,
}, { timestamps: true, optimisticConcurrency: true });

complaintSchema.pre("save", async function (next) {
  if (!this.complaintNo) {
    const prefix = `CMP-${new Date().getFullYear()}-`;
    // Older tickets end in a 12-character code; only short running numbers are counted.
    const latest = await mongoose.model("Complaint").findOne({ complaintNo: { $regex: `^${prefix}\\d{4,6}$` } })
      .sort({ complaintNo: -1 }).collation({ locale: "en", numericOrdering: true }).select("complaintNo").lean();
    const sequence = latest ? +latest.complaintNo.slice(prefix.length) + 1 : 1;
    this.complaintNo = `${prefix}${String(sequence).padStart(4, "0")}`;
  }
  next();
});

complaintSchema.index({ referenceId: 1 });

module.exports = mongoose.model("Complaint", complaintSchema);
