const Complaint = require("../models/Complaint");
const Order = require("../models/Order");
const Customer = require("../models/Customer");
const Sale = require("../models/Sale");
const Purchase = require("../models/Purchase");
const Employee = require("../models/Employee");
const { logActivity } = require("../utils/auditLogger");

function canManage(req) {
  return req.user?.role === "admin" || req.user?.permissions?.get?.("complaints_manage") === true || req.user?.permissions?.complaints_manage === true;
}

const fail = (message) => { const error = new Error(message); error.status = 400; throw error; };
const clean = value => String(value || "").trim();
function dateValue(value, fallback = new Date()) {
  const date = value ? new Date(value) : fallback;
  if (!date || Number.isNaN(date.getTime())) fail("Enter a valid date and time.");
  return date;
}
async function employeeValue(id) {
  if (!id) fail("Select an employee.");
  const employee = await Employee.findById(id);
  if (!employee || employee.status !== "Active") fail("Select an active employee.");
  return employee;
}
function respondError(res, error) {
  res.status(error.status || (["ValidationError", "CastError", "VersionError"].includes(error.name) ? 400 : 500)).json({ success:false, message:error.name === "VersionError" ? "This ticket changed. Refresh and try again." : error.message });
}
function event(req, type, occurredAt, fields = {}) {
  return { type, occurredAt, actor:req.user?._id, actorName:req.user?.name || req.user?.username || "Staff", ...fields };
}

// "YYYY-MM-DD" target date; must not fall before the day the complaint was received.
function dueDateValue(value, receivedAt) {
  if (!value) return undefined;
  const due = dateValue(value);
  if (due.getTime() + 86400000 <= new Date(receivedAt).getTime()) fail("Target date cannot be before the complaint was received.");
  return due;
}
// Tickets saved before the timeline existed get their history rebuilt on the first update.
function ensureTimeline(req, complaint) {
  if (complaint.timeline.length) return;
  complaint.timeline.push(event(req, "Received", complaint.receivedAt || complaint.createdAt, { notes:complaint.complaint, actor:complaint.createdBy, actorName:complaint.createdByName, stage:"New" }));
  if (complaint.status === "Solved") complaint.timeline.push(event(req, "Closed", complaint.resolvedAt || complaint.updatedAt, { notes:complaint.resolution, workDone:complaint.resolution, actor:complaint.resolvedBy, actorName:complaint.resolvedByName, stage:"Closed" }));
}
// Two people saving at once can draw the same running number; draw again when that happens.
async function createNumbered(fields) {
  for (let attempt = 1; ; attempt++) {
    try { return await Complaint.create(fields); }
    catch (err) { if (err.code !== 11000 || attempt === 5) throw err; }
  }
}

const populatedComplaint = query => query
  .populate("product", "name modelNumber description")
  .populate("createdBy", "name username")
  .populate("resolvedBy", "name username");

// Finds what a complaint can be raised against: orders, plus sales that were billed without an order.
exports.searchReferences = async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, message: "Complaint management permission required" });
    const search = clean(req.query.search);
    let orderFilter = {}, saleFilter = {};
    if (search) {
      const match = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      const customers = (await Customer.find({ $or: [{ name: match }, { phone: match }] }).select("_id").lean()).map(c => c._id);
      const party = [{ customer: { $in: customers } }, { customerName: match }];
      const invoiced = (await Sale.find({ invoiceNo: match, sourceOrder: { $ne: null } }).select("sourceOrder").lean()).map(s => s.sourceOrder);
      orderFilter = { $or: [{ orderNo: match }, { _id: { $in: invoiced } }, ...party] };
      saleFilter = { $or: [{ invoiceNo: match }, ...party] };
    }
    const load = (Model, filter) => Model.find(filter).sort({ date: -1, createdAt: -1 }).limit(20)
      .populate("customer", "name phone email address city").populate("items.product", "name modelNumber description");
    const [orders, sales] = await Promise.all([
      load(Order, orderFilter).populate("convertedSale", "invoiceNo").lean(),
      load(Sale, { ...saleFilter, sourceOrder: null }).lean(),
    ]);
    const records = [...orders.map(o => ["Order", o]), ...sales.map(s => ["Sale", s])]
      .sort((a, b) => new Date(b[1].date) - new Date(a[1].date)).slice(0, 20);
    const ids = records.flatMap(([, r]) => [r._id, r.convertedSale?._id].filter(Boolean));
    const open = await Complaint.find({ referenceId: { $in: ids }, status: "Active" }).select("complaintNo productName referenceId").lean();
    res.json({ success: true, data: records.map(([referenceType, r]) => ({
      referenceType, referenceId: r._id, orderNo: r.orderNo || "",
      invoiceNo: referenceType === "Sale" ? r.invoiceNo : (r.convertedSale?.invoiceNo || ""),
      date: r.date, cancelled: r.status === "Cancelled",
      partyName: r.customer?.name || r.customerName || "Walk-in",
      phone: r.customer?.phone || "", email: r.customer?.email || "", address: r.customer?.address || r.customer?.city || "",
      items: r.items.map(item => ({
        _id: item._id, productName: item.productName || item.product?.name || "Product",
        modelNumber: item.product?.modelNumber || "", description: item.description || item.product?.description || "", qty: item.qty,
      })),
      openTickets: open.filter(c => [String(r._id), String(r.convertedSale?._id)].includes(String(c.referenceId))).map(c => ({ complaintNo: c.complaintNo, productName: c.productName })),
    })) });
  } catch (err) { respondError(res, err); }
};

exports.lookupInvoice = async (req, res) => {
  try {
    const type = req.query.type;
    const invoice = String(req.query.invoice || "").trim();
    if (!invoice || !["Sale", "Purchase"].includes(type))
      return res.status(400).json({ success: false, message: "Reference type and invoice number are required" });

    const Model = type === "Sale" ? Sale : Purchase;
    const filter = type === "Sale"
      ? { invoiceNo: { $regex: `^${invoice.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } }
      : { $or: [
          { purchaseNo: { $regex: `^${invoice.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } },
          { invoiceNo: { $regex: `^${invoice.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } },
        ] };
    const record = await Model.findOne(filter)
      .populate(type === "Sale" ? "customer" : "vendor", "name company phone")
      .populate("items.product", "name modelNumber description");
    if (!record) return res.status(404).json({ success: false, message: `${type} invoice not found` });

    res.json({ success: true, data: {
      referenceId: record._id,
      invoiceNo: type === "Sale" ? record.invoiceNo : (record.purchaseNo || record.invoiceNo),
      secondaryInvoiceNo: type === "Purchase" ? record.invoiceNo : "",
      date: record.date,
      partyName: type === "Sale" ? (record.customer?.name || record.customerName || "Walk-in") : (record.vendor?.name || record.vendor?.company || "Vendor"),
      items: record.items.map(item => ({
        _id: item._id,
        product: item.product?._id || item.product,
        productName: item.productName || item.product?.name || "Product",
        modelNumber: item.product?.modelNumber || "",
        description: item.description || item.product?.description || "",
        qty: item.qty,
      })),
    } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getComplaints = async (req, res) => {
  try {
    const filter = req.query.status ? { status: req.query.status } : {};
    if (req.query.referenceId) {
      // An order and the sale it became share one service history.
      const id = req.query.referenceId;
      const [order, sale] = await Promise.all([Order.findById(id).select("convertedSale").lean(), Sale.findById(id).select("sourceOrder").lean()]);
      filter.referenceId = { $in: [id, order?.convertedSale, sale?.sourceOrder].filter(Boolean) };
    }
    const complaints = await populatedComplaint(Complaint.find(filter)).sort({ createdAt: -1 }).lean();
    // An order may be invoiced after its complaint was raised, so the invoice number is read live.
    const pending = complaints.filter(c => c.referenceType === "Order" && !c.invoiceNo);
    if (pending.length) {
      const orders = await Order.find({ _id: { $in: pending.map(c => c.referenceId) } }).select("convertedSale").populate("convertedSale", "invoiceNo").lean();
      const invoices = new Map(orders.map(o => [String(o._id), o.convertedSale?.invoiceNo]));
      pending.forEach(c => { c.invoiceNo = invoices.get(String(c.referenceId)); });
    }
    res.json({ success: true, data: complaints });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createComplaint = async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, message: "Complaint management permission required" });
    const { referenceId, product } = req.body;
    const referenceType = req.body.referenceType || "External";
    const complaint = clean(req.body.complaint);
    if (!complaint) fail("Describe the reported problem.");
    if (!["External", "Order", "Sale", "Purchase"].includes(referenceType)) fail("Invalid reference type.");
    let reference = {};
    if (referenceType !== "External") {
      const { item: itemId } = req.body;
      if (!referenceId || !(itemId || product)) fail(`Select the ${referenceType.toLowerCase()} and the item the complaint is about.`);
      const Model = { Order, Sale, Purchase }[referenceType];
      const query = Model.findById(referenceId).populate("items.product", "name modelNumber description").populate(referenceType === "Purchase" ? "vendor" : "customer", "name company");
      if (referenceType === "Order") query.populate("convertedSale", "invoiceNo");
      if (referenceType === "Sale") query.populate("sourceOrder", "orderNo");
      const record = await query;
      if (!record) return res.status(404).json({ success: false, message: `Selected ${referenceType.toLowerCase()} was not found` });
      const item = record.items.find(row => itemId ? String(row._id) === String(itemId) : String(row.product?._id || row.product) === String(product));
      if (!item) return res.status(400).json({ success: false, message: `Selected item does not belong to this ${referenceType.toLowerCase()}` });
      const affectedQty = req.body.affectedQty ? +req.body.affectedQty : 1;
      if (!Number.isInteger(affectedQty) || affectedQty < 1 || affectedQty > (item.qty || 1)) fail(`Affected quantity must be between 1 and ${item.qty || 1}.`);
      reference = {
        referenceId: record._id, referenceItem: item._id, affectedQty,
        orderNo: referenceType === "Order" ? record.orderNo : record.sourceOrder?.orderNo,
        invoiceNo: { Order: record.convertedSale?.invoiceNo, Sale: record.invoiceNo, Purchase: record.purchaseNo || record.invoiceNo }[referenceType],
        referenceDate: record.date,
        partyName: referenceType === "Purchase" ? (record.vendor?.name || record.vendor?.company || "Vendor") : (record.customer?.name || record.customerName || "Walk-in"),
        product: item.product?._id || item.product,
        productName: item.productName || item.product?.name || "Product",
        productDescription: item.description || item.product?.description || "",
      };
    } else {
      if (!clean(req.body.partyName) || !clean(req.body.productName)) fail("Customer name and product are required.");
      reference = { partyName:clean(req.body.partyName), productName:clean(req.body.productName), productDescription:clean(req.body.productDescription) };
    }
    const receivedAt = dateValue(req.body.receivedAt);
    if (receivedAt > new Date()) fail("Received time cannot be in the future.");
    const employee = req.body.assignedEmployee ? await employeeValue(req.body.assignedEmployee) : null;
    const stage = employee ? "Assigned" : "New";
    const timeline = [event(req, "Received", receivedAt, { notes:complaint, stage:"New" })];
    if (employee) timeline.push(event(req, "Assigned", new Date(), { employee:employee._id, employeeName:employee.name, stage, notes:"Initial assignment" }));
    const saved = await createNumbered({
      ...reference, referenceType, complaint, receivedAt, stage,
      category:req.body.category || "Other", dueDate:dueDateValue(req.body.dueDate, receivedAt),
      externalComplaintNo:clean(req.body.externalComplaintNo), source:req.body.source || "Email",
      emailReference:clean(req.body.emailReference), phone:clean(req.body.phone), email:clean(req.body.email), address:clean(req.body.address),
      modelNumber:clean(req.body.modelNumber), serialNumber:clean(req.body.serialNumber),
      assignedEmployee:employee?._id, assignedEmployeeName:employee?.name, timeline,
      priority: req.body.priority || "Medium",
      createdBy: req.user?._id, createdByName: req.user?.name || req.user?.username || "Staff",
    });
    await logActivity(req, { action: "created", entityType: "Complaint", entityId: saved._id, entityLabel: saved.complaintNo, summary: `Created complaint ${saved.complaintNo} for ${saved.orderNo || saved.invoiceNo || saved.externalComplaintNo || saved.partyName}`, changes: [{ field: "status", before: null, after: "Active" }] });
    res.status(201).json({ success: true, data: saved, message: "Complaint added successfully" });
  } catch (err) { respondError(res, err); }
};

exports.solveComplaint = async (req, res) => {
  req.body = { ...req.body, type:"Closed", notes:req.body.resolution, workDone:req.body.workDone || req.body.resolution, occurredAt:req.body.resolvedAt || req.body.occurredAt };
  return exports.addTimelineEvent(req, res);
};

exports.getEmployees = async (req, res) => {
  try {
    res.json({ success:true, data:await Employee.find({ status:"Active" }).select("name role warehouse").populate("warehouse", "name").sort({ name:1 }) });
  } catch (err) { respondError(res, err); }
};

exports.addTimelineEvent = async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, message: "Complaint management permission required" });
    const complaint = await Complaint.findById(req.params.id);
    if (!complaint) return res.status(404).json({ success: false, message: "Complaint not found" });
    const body = req.body;
    const type = body.type;
    if (!["Assigned", "Visit Scheduled", "Visit Report", "Work Started", "Work Update", "Note", "Closed", "Reopened"].includes(type)) fail("Invalid timeline action.");
    if (complaint.status === "Solved" && type !== "Reopened") fail("Reopen the ticket before adding an update.");
    if (complaint.status !== "Solved" && type === "Reopened") fail("This ticket is already open.");
    const occurredAt = dateValue(body.occurredAt);
    if (occurredAt > new Date()) fail("Report time cannot be in the future. Use the scheduled visit field for a future visit.");
    if (occurredAt.getTime() + 60000 <= new Date(complaint.receivedAt || complaint.createdAt).getTime()) fail("Report time cannot be before the complaint was received.");
    const fields = {};
    for (const key of ["notes", "problemFound", "workDone", "partsUsed", "nextAction", "customerFeedback"]) fields[key] = clean(body[key]);
    if (["Note", "Reopened"].includes(type) && !fields.notes) fail("Enter a note or reason for reopening.");
    ensureTimeline(req, complaint);
    if (type === "Assigned") {
      const employee = await employeeValue(body.employee);
      if (String(complaint.assignedEmployee) === String(employee._id)) fail("This employee is already assigned.");
      fields.previousEmployeeName = complaint.assignedEmployeeName;
      complaint.assignedEmployee = employee._id;
      complaint.assignedEmployeeName = employee.name;
      if (["New", "Assigned"].includes(complaint.stage)) complaint.stage = "Assigned";
    }
    if (["Visit Scheduled", "Visit Report", "Work Started", "Work Update", "Closed"].includes(type) && !complaint.assignedEmployee) fail("Assign an employee first.");
    fields.employee = complaint.assignedEmployee;
    fields.employeeName = complaint.assignedEmployeeName;
    if (type === "Visit Scheduled") {
      fields.scheduledAt = dateValue(body.scheduledAt, null);
      if (fields.scheduledAt < occurredAt) fail("Scheduled visit must be after the report time.");
      complaint.stage = "Visit Scheduled";
    }
    if (type === "Work Started") complaint.stage = "In Progress";
    if (["Visit Report", "Work Update"].includes(type)) {
      if (!fields.workDone) fail("Enter a brief work report.");
      const stage = body.stage || "In Progress";
      if (!["In Progress", "Waiting for Parts", "Waiting for Customer"].includes(stage)) fail("Invalid work status.");
      complaint.stage = stage;
    }
    if (type === "Closed") {
      if (!fields.workDone) fail("A final work and resolution report is required to close the ticket.");
      complaint.status = "Solved";
      complaint.stage = "Closed";
      complaint.resolution = fields.workDone;
      complaint.resolvedAt = occurredAt;
      complaint.resolvedBy = req.user?._id;
      complaint.resolvedByName = req.user?.name || req.user?.username;
    }
    if (type === "Reopened") {
      complaint.status = "Active";
      complaint.stage = complaint.assignedEmployee ? "Assigned" : "New";
      complaint.resolution = undefined;
      complaint.resolvedAt = undefined;
      complaint.resolvedBy = undefined;
      complaint.resolvedByName = undefined;
    }
    fields.stage = complaint.stage;
    complaint.timeline.push(event(req, type === "Assigned" && fields.previousEmployeeName ? "Reassigned" : type, occurredAt, fields));
    await complaint.save();
    await logActivity(req, { action:"updated", entityType:"Complaint", entityId:complaint._id, entityLabel:complaint.complaintNo, summary:`${type}: ${complaint.complaintNo}` });
    res.json({ success: true, data: complaint, message: "Ticket timeline updated" });
  } catch (err) { respondError(res, err); }
};

// Corrects ticket details without touching the service history.
exports.updateComplaint = async (req, res) => {
  try {
    if (!canManage(req)) return res.status(403).json({ success: false, message: "Complaint management permission required" });
    const complaint = await Complaint.findById(req.params.id);
    if (!complaint) return res.status(404).json({ success: false, message: "Complaint not found" });
    if (complaint.status === "Solved") fail("Reopen the ticket before changing its details.");
    const day = value => value ? new Date(value).toISOString().slice(0, 10) : "";
    const labels = { priority:"Priority", category:"Complaint type", dueDate:"Target date", phone:"Phone", email:"Email", address:"Service address", modelNumber:"Model number", serialNumber:"Serial number" };
    const changes = [];
    for (const field of Object.keys(labels)) {
      if (req.body[field] === undefined) continue;
      const before = field === "dueDate" ? day(complaint.dueDate) : complaint[field] || "";
      const next = field === "dueDate" ? dueDateValue(req.body.dueDate, complaint.receivedAt || complaint.createdAt) : clean(req.body[field]);
      const after = field === "dueDate" ? day(next) : next;
      if (before === after) continue;
      complaint[field] = next;
      changes.push({ field, before, after });
    }
    if (!changes.length) fail("Nothing was changed.");
    ensureTimeline(req, complaint);
    complaint.timeline.push(event(req, "Details Updated", new Date(), {
      employee:complaint.assignedEmployee, employeeName:complaint.assignedEmployeeName, stage:complaint.stage,
      notes:changes.map(c => `${labels[c.field]}: ${c.before || "blank"} changed to ${c.after || "blank"}`).join("\n"),
    }));
    await complaint.save();
    await logActivity(req, { action:"updated", entityType:"Complaint", entityId:complaint._id, entityLabel:complaint.complaintNo, summary:`Updated details of ${complaint.complaintNo}`, changes });
    res.json({ success: true, data: complaint, message: "Ticket details updated" });
  } catch (err) { respondError(res, err); }
};
