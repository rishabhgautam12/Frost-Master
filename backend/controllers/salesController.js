const Sale     = require("../models/Sale");
const Order    = require("../models/Order");
const Quotation = require("../models/Quotation");
const Product  = require("../models/Product");
const Customer = require("../models/Customer");
const Employee = require("../models/Employee");
const { createdChanges, logActivity, toChanges } = require("../utils/auditLogger");

const { READY, DISPATCHED, remainingQty, itemStatus, materialize, setStatus, dispatchItem, undoDispatch, syncReady, carryTracking } = require("../utils/orderItems");
const saleFields = ["invoiceNo", "customer", "customerName", "soldBy", "soldByName", "saleType", "paymentMode", "date", "items", "subtotal", "totalDiscount", "totalGST", "grandTotal", "amountPaid", "amountDue", "isInterState", "notes", "status"];
const purchaseFields = ["purchaseNo", "vendor", "invoiceNo", "date", "items", "subtotal", "billingSubtotal", "transportTotal", "totalGST", "grandTotal", "amountPaid", "payments", "paymentMode", "notes", "status"];

// ── helper: create a new product if newProduct data provided ──────────────
async function resolveProduct(item, fallbackVendorId) {
  // Case 1: existing product ID passed
  if (item.product) {
    const p = await Product.findById(item.product);
    if (!p) throw new Error(`Product not found: ${item.product}`);
    return p;
  }
  // Case 2: newProduct object passed — create it now
  if (item.newProduct) {
    const np = item.newProduct;
    if (!np.name || !np.modelNumber)
      throw new Error("New product requires name and model number.");
    // Check duplicate model number
    const existing = await Product.findOne({ modelNumber: np.modelNumber });
    if (existing) return existing; // already exists, just use it
    const created = await Product.create({
      name:          np.name,
      modelNumber:   np.modelNumber,
      hsnCode:       np.hsnCode || "",
      brand:         np.brand || "",
      productType:   np.productType || "Manufacturing",
      vendor:        np.vendor || fallbackVendorId || undefined,
      purchasePrice: +np.purchasePrice || 0,
      sellingPrice:  +np.sellingPrice  || 0,
      stock:         0,           // will be updated by purchase/sale flow
      minStockAlert: +np.minStockAlert || 5,
      gstRate:       +np.gstRate  || 18,
      description:   np.description || "",
    });
    return created;
  }
  return null;
}

function normalizeWarehouseName(name) {
  return String(name || "").trim() || "Main Warehouse";
}

function buildPurchaseItemPayload(item, product) {
  const qty = +item.qty || 0;
  const rate = +item.rate || 0;
  const billingRate = item.billingRate !== undefined && item.billingRate !== ""
    ? +item.billingRate || 0
    : rate;
  const gstRate = item.gstRate !== undefined ? +item.gstRate : (product?.gstRate || 18);
  const transportAmount = +item.transportAmount || 0;
  const transportGstRate = item.transportGstRate !== undefined ? +item.transportGstRate || 0 : 0;
  const total = rate * qty;
  const billingTotal = billingRate * qty;
  const gstAmount = (billingTotal * gstRate) / 100;
  const transportGstAmount = (transportAmount * transportGstRate) / 100;

  return {
    qty,
    rate,
    total,
    billingRate,
    billingTotal,
    gstRate,
    gstAmount,
    transportAmount,
    transportGstRate,
    transportGstAmount,
    warehouse: normalizeWarehouseName(item.warehouse),
  };
}

async function buildSaleItems(items = []) {
  const enrichedItems = [];
  for (const item of items) {
    const product = await resolveProduct(item, null);
    if (!product) throw new Error("A valid product is required for every item.");
    const rate = +item.rate || 0;
    const billingRate = item.billingRate !== undefined && item.billingRate !== "" ? (+item.billingRate || 0) : rate;
    const qty = +item.qty || 0;
    const discount = +(item.discount || 0);
    if (qty <= 0 || rate <= 0) throw new Error("Quantity and rate must be greater than zero.");
    if (!Number.isFinite(discount) || discount < 0 || discount > 100)
      throw new Error("Discount must be between 0% and 100%.");
    const gstRate = item.gstRate !== undefined ? +item.gstRate : (product.gstRate || 18);
    const grossAmount = rate * qty;
    const billingTotal = billingRate * qty;
    const discountAmount = (grossAmount * discount) / 100;
    const itemTotal = grossAmount - discountAmount;
    const gstAmount = (Math.max(0, billingTotal - discountAmount) * gstRate) / 100;
    const transportAmount = +item.transportAmount || 0;
    const transportGstRate = +item.transportGstRate || 0;
    enrichedItems.push({
      product: product._id, productName: product.name,
      hsnCode: String(item.hsnCode ?? product.hsnCode ?? "").trim(),
      description: String(item.description ?? product.description ?? "").trim(),
      qty, rate, billingRate, billingTotal,
      discount, discountAmount, total: itemTotal,
      warehouse: normalizeWarehouseName(item.warehouse), gstRate, gstAmount,
      transportAmount, transportGstRate,
      transportGstAmount: (transportAmount * transportGstRate) / 100,
      productType: product.productType || "Manufacturing",
    });
  }
  return enrichedItems;
}

async function applySaleIncentive(sale) {
  if (!sale.salesEmployee) {
    sale.salesEmployeeName = "";
    sale.incentivePercent = 0;
    sale.incentiveBaseAmount = 0;
    sale.incentiveAmount = 0;
    return;
  }
  const employee = await Employee.findById(sale.salesEmployee);
  if (!employee) throw new Error("Selected sales employee was not found.");
  const productIds = sale.items.map(item => item.product).filter(Boolean);
  const products = await Product.find({ _id: { $in: productIds } }).select("productType").lean();
  const typeByProduct = new Map(products.map(product => [String(product._id), product.productType || "Manufacturing"]));
  sale.salesEmployeeName = employee.name;
  sale.incentiveBaseAmount = Math.round(sale.items.reduce(
    (sum, item) => sum + ((+item.rate || 0) * (+item.qty || 0)), 0
  ) * 100) / 100;
  let totalIncentive = 0;
  const legacyPercentage = +employee.incentivePercent || 0;
  const manufacturingPercentage = (+employee.manufacturingIncentivePercent || +employee.importedIncentivePercent)
    ? (+employee.manufacturingIncentivePercent || 0) : legacyPercentage;
  const importedPercentage = (+employee.manufacturingIncentivePercent || +employee.importedIncentivePercent)
    ? (+employee.importedIncentivePercent || 0) : legacyPercentage;
  sale.items.forEach(item => {
    const productType = typeByProduct.get(String(item.product)) || item.productType || "Manufacturing";
    const percentage = productType === "Imported"
      ? importedPercentage
      : manufacturingPercentage;
    const base = (+item.rate || 0) * (+item.qty || 0);
    item.productType = productType;
    item.incentivePercent = percentage;
    item.incentiveAmount = Math.round((base * percentage / 100) * 100) / 100;
    totalIncentive += item.incentiveAmount;
  });
  sale.incentivePercent = 0;
  sale.incentiveAmount = Math.round(totalIncentive * 100) / 100;
}

function currentWarehouseRows(product) {
  const rows = Array.isArray(product.warehouses) ? product.warehouses.map((row) => ({
    warehouse: row.warehouse,
    stock: +row.stock || 0,
  })) : [];

  if (rows.length === 0 && product.stock !== 0) {
    rows.push({ warehouse: "Main Warehouse", stock: +product.stock || 0 });
  }
  return rows;
}

async function addStockToWarehouse(productId, qty, warehouse) {
  const product = await Product.findById(productId);
  if (!product) return;
  const warehouseName = normalizeWarehouseName(warehouse);
  const rows = currentWarehouseRows(product);
  const existing = rows.find((row) => row.warehouse.toLowerCase() === warehouseName.toLowerCase());
  if (existing) existing.stock += +qty;
  else rows.push({ warehouse: warehouseName, stock: +qty });
  const clean = rows.filter((row) => row.warehouse && row.stock !== 0);
  await Product.findByIdAndUpdate(productId, {
    warehouses: clean,
    stock: clean.reduce((sum, row) => sum + (+row.stock || 0), 0),
  });
}

async function deductStockFromWarehouses(productId, qty, preferredWarehouse) {
  const product = await Product.findById(productId);
  if (!product) return "";
  const rows = currentWarehouseRows(product);
  const warehouseName = String(preferredWarehouse || "").trim();
  let remaining = +qty;
  const used = [];

  if (warehouseName) {
    let row = rows.find((r) => r.warehouse.toLowerCase() === warehouseName.toLowerCase());
    if (!row) {
      row = { warehouse: warehouseName, stock: 0 };
      rows.push(row);
    }
    row.stock -= remaining;
    used.push(warehouseName);
    remaining = 0;
  } else {
    for (const row of rows) {
      if (remaining <= 0) break;
      if (row.stock <= 0) continue;
      const take = Math.min(row.stock, remaining);
      row.stock -= take;
      remaining -= take;
      used.push(row.warehouse);
    }
    if (remaining > 0) {
      let row = rows.find((r) => r.warehouse === "Unassigned");
      if (!row) {
        row = { warehouse: "Unassigned", stock: 0 };
        rows.push(row);
      }
      row.stock -= remaining;
      used.push("Unassigned");
    }
  }

  const clean = rows.filter((row) => row.warehouse && row.stock !== 0);
  await Product.findByIdAndUpdate(productId, {
    warehouses: clean,
    stock: clean.reduce((sum, row) => sum + (+row.stock || 0), 0),
  });
  return used.join(", ");
}

function allocatePayments(payments, documentTotal) {
  let remaining = Math.max(0, +documentTotal || 0);
  let appliedTotal = 0;
  let advanceTotal = 0;
  payments.forEach(payment => {
    const received = Math.max(0, (+payment.amount || 0) - (+payment.refundedAmount || 0));
    const applied = Math.min(received, remaining);
    const advance = Math.max(0, received - applied);
    payment.appliedAmount = applied;
    payment.advanceAmount = advance;
    remaining -= applied;
    appliedTotal += applied;
    advanceTotal += advance;
  });
  return { appliedTotal, advanceTotal, remaining };
}

// GET all sales
exports.getSales = async (req, res) => {
  try {
    const { from, to, status, saleType, customer, search } = req.query;
    const filter = {};
    if (status)   filter.status   = status;
    if (saleType) filter.saleType = saleType;
    if (customer) filter.customer = customer;
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = new Date(from);
      if (to)   filter.date.$lte = new Date(to + "T23:59:59");
    }
    if (search) {
      const pattern = { $regex: String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      const customers = await Customer.find({ $or: [{ name: pattern }, { phone: pattern }] }).select("_id");
      filter.$or = [
        { invoiceNo: pattern },
        { customerName: pattern },
        { salesEmployeeName: pattern },
        { "items.productName": pattern },
        { customer: { $in: customers.map(c => c._id) } },
      ];
    }

    const sales = await Sale.find(filter)
      .populate("customer", "name phone")
      .populate("soldBy", "name username role")
      .populate("salesEmployee", "name role incentivePercent")
      .populate("items.product", "name modelNumber hsnCode")
      .sort({ date: -1 });

    const activeSales = sales.filter(sale => sale.status !== "Cancelled");
    const summary = {
      totalSales:    sales.length,
      totalRevenue:  activeSales.reduce((s,o) => s + o.grandTotal,  0),
      totalReceived: activeSales.reduce((s,o) => s + o.amountPaid,  0),
      totalDue:      activeSales.reduce((s,o) => s + o.amountDue,   0),
      totalGST:      activeSales.reduce((s,o) => s + o.totalGST,    0),
    };
    res.json({ success:true, data:sales, summary });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

// GET single sale
exports.getSaleById = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id)
      .populate("customer", "name phone address gstin city")
      .populate("soldBy", "name username role")
      .populate("salesEmployee", "name role incentivePercent")
      .populate("items.product", "name modelNumber hsnCode gstRate");
    if (!sale) return res.status(404).json({ success:false, message:"Sale not found" });
    res.json({ success:true, data:sale });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

// POST create sale
exports.createSale = async (req, res) => {
  try {
    const { items, customer, amountPaid, ...rest } = req.body;
    if (!customer) return res.status(400).json({ success:false, message:"A registered customer is required." });

    const enrichedItems = [];
    for (const item of items) {
      let product;

      if (item.newProduct) {
        // Create new product first, then sell it
        product = await resolveProduct(item, null);
        // New product starts with 0 stock — selling will go negative unless we allow it
        // We skip the stock check for brand-new products on first sale
      } else {
        product = await resolveProduct(item, null);
        // Stock can go negative — sale is allowed even if stock is 0 or below
      }

      const rate = +item.rate;
      const billingRate = item.billingRate !== undefined && item.billingRate !== "" ? (+item.billingRate || 0) : rate;
      const qty = +item.qty;
      const discount = +(item.discount || 0);
      if (!Number.isFinite(discount) || discount < 0 || discount > 100)
        return res.status(400).json({ success: false, message: "Discount must be between 0% and 100%." });

      const gstRate = item.gstRate !== undefined ? +item.gstRate : (product.gstRate || 18);
      const grossAmount = rate * qty;
      const discountAmount = (grossAmount * discount) / 100;
      const itemTotal = grossAmount - discountAmount;
      const billingTotal = billingRate * qty;
      const gstAmt    = (Math.max(0, billingTotal - discountAmount) * gstRate) / 100;
      const transportAmount = +item.transportAmount || 0;
      const transportGstRate = +item.transportGstRate || 0;

      enrichedItems.push({
        product:     product._id,
        productName: product.name,
        hsnCode:     String(item.hsnCode ?? product.hsnCode ?? "").trim(),
        description: String(item.description ?? product.description ?? "").trim(),
        qty,
        rate,
        billingRate,
        billingTotal,
        discount,
        discountAmount,
        total:       itemTotal,
        warehouse:   item.warehouse || undefined,
        gstRate,
        gstAmount:   gstAmt,
        transportAmount,
        transportGstRate,
        transportGstAmount: (transportAmount * transportGstRate) / 100,
        productType: product.productType || "Manufacturing",
      });
    }

    const recordedByName = req.user?.name || req.user?.username || "Staff";
    const initialPayments = Array.isArray(rest.payments)
      ? rest.payments.map(payment => ({
          ...payment,
          refundedAmount: 0,
          recordedBy: req.user?._id,
          recordedByName,
        }))
      : [];
    const initiallyReceived = initialPayments.length
      ? initialPayments.reduce((sum, payment) => sum + (+payment.amount || 0), 0)
      : (+amountPaid || 0);
    const sale = new Sale({
      ...rest,
      customer:   customer || undefined,
      items:      enrichedItems,
      amountPaid: amountPaid || 0,
      payments:   initialPayments,
      refunds: [],
      soldBy:     req.user?._id,
      soldByName: recordedByName,
    });
    await sale.save();
    let initialRemaining = sale.grandTotal;
    let initialAdvance = 0;
    sale.payments.forEach(payment => {
      const received = +payment.amount || 0;
      payment.appliedAmount = Math.min(received, initialRemaining);
      payment.advanceAmount = Math.max(0, received - payment.appliedAmount);
      initialRemaining -= payment.appliedAmount;
      initialAdvance += payment.advanceAmount;
    });
    sale.amountPaid = Math.min(sale.grandTotal, initiallyReceived);
    await applySaleIncentive(sale);
    await sale.save();

    // Deduct stock
    for (let idx = 0; idx < sale.items.length; idx += 1) {
      const item = sale.items[idx];
      const warehouse = await deductStockFromWarehouses(item.product, item.qty, item.warehouse);
      if (warehouse && !item.warehouse) sale.items[idx].warehouse = warehouse;
    }
    if (sale.items.some((item) => item.warehouse)) await sale.save();

    // Update customer ledger
    if (customer) {
      await Customer.findByIdAndUpdate(customer, {
        $inc: { totalBilled: sale.grandTotal, totalReceived: sale.amountPaid, advanceBalance: initialAdvance },
      });
    }

    await sale.populate("customer", "name phone");
    await sale.populate("soldBy", "name username role");
    await logActivity(req, {
      action: "created",
      entityType: "Sale",
      entityId: sale._id,
      entityLabel: sale.invoiceNo,
      summary: `Created sale ${sale.invoiceNo}`,
      changes: createdChanges(sale, saleFields),
    });
    res.status(201).json({ success:true, data:sale, message:"Sale created successfully" });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.getQuotations = async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = { status: "Draft" };
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = new Date(from);
      if (to) filter.date.$lte = new Date(`${to}T23:59:59`);
    }
    const quotations = await Quotation.find(filter)
      .populate("customer", "name phone address gstin city")
      .populate("salesEmployee", "name role")
      .populate("items.product", "name modelNumber hsnCode")
      .sort({ date: -1, createdAt: -1 });
    res.json({ success: true, data: quotations });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createQuotation = async (req, res) => {
  try {
    const { items, customer, amountPaid, payments, ...rest } = req.body;
    if (!customer) return res.status(400).json({ success: false, message: "A registered customer is required." });
    const cleanPayments = Array.isArray(payments) ? payments.filter(p => +p.amount > 0).map(p => ({
      ...p, amount: +p.amount, recordedBy: req.user?._id,
      recordedByName: req.user?.name || req.user?.username || "Staff",
    })) : [];
    const quotation = await Quotation.create({
      ...rest, customer, items: await buildSaleItems(items),
      amountPaid: cleanPayments.reduce((sum, p) => sum + p.amount, 0), payments: cleanPayments,
      createdBy: req.user?._id, createdByName: req.user?.name || req.user?.username || "Staff",
    });
    if (quotation.salesEmployee) {
      const employee = await Employee.findById(quotation.salesEmployee);
      quotation.salesEmployeeName = employee?.name || "";
      await quotation.save();
    }
    await quotation.populate("customer", "name phone address gstin city");
    await logActivity(req, { action:"created", entityType:"Quotation", entityId:quotation._id, entityLabel:quotation.quotationNo, summary:`Created quotation ${quotation.quotationNo}`, changes:[{ field:"status", before:null, after:"Draft" }] });
    res.status(201).json({ success:true, data:quotation, message:"Quotation created successfully" });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.updateQuotation = async (req, res) => {
  try {
    const quotation = await Quotation.findById(req.params.id);
    if (!quotation) return res.status(404).json({ success:false, message:"Quotation not found" });
    if (quotation.status !== "Draft") return res.status(400).json({ success:false, message:"Only active quotations can be edited." });
    const before = quotation.toObject();
    const { items, customer, customerName, saleType, paymentMode, date, isInterState, notes, invoiceDetails, salesEmployee, amountPaid } = req.body;
    if (Array.isArray(items)) quotation.items = await buildSaleItems(items);
    if (customer !== undefined) quotation.customer = customer;
    if (customerName !== undefined) quotation.customerName = customerName;
    if (saleType) quotation.saleType = saleType;
    if (paymentMode) quotation.paymentMode = paymentMode;
    if (date) quotation.date = new Date(date);
    if (isInterState !== undefined) quotation.isInterState = !!isInterState;
    if (notes !== undefined) quotation.notes = notes;
    if (invoiceDetails !== undefined) quotation.invoiceDetails = invoiceDetails;
    if (salesEmployee !== undefined) {
      quotation.salesEmployee = salesEmployee || undefined;
      const employee = salesEmployee ? await Employee.findById(salesEmployee) : null;
      quotation.salesEmployeeName = employee?.name || "";
    }
    await quotation.save();
    if (amountPaid !== undefined) {
      quotation.amountPaid = Math.min(quotation.grandTotal, Math.max(0, +amountPaid || 0));
      quotation.payments = quotation.amountPaid > 0 ? [{ amount:quotation.amountPaid, paymentMode:paymentMode === "Credit" ? "Cash" : (paymentMode || "Cash"), date:date || new Date(), notes:"Quotation advance", recordedBy:req.user?._id, recordedByName:req.user?.name || req.user?.username || "Staff" }] : [];
      await quotation.save();
    }
    await quotation.populate("customer", "name phone address gstin city");
    await quotation.populate("items.product", "name modelNumber hsnCode gstRate");
    await logActivity(req, { action:"updated", entityType:"Quotation", entityId:quotation._id, entityLabel:quotation.quotationNo, summary:`Updated quotation ${quotation.quotationNo}`, changes:toChanges(before, quotation, ["customer","saleType","paymentMode","date","items","grandTotal","notes","invoiceDetails"]) });
    res.json({ success:true, data:quotation, message:"Quotation updated successfully" });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.convertQuotationToOrder = async (req, res) => {
  try {
    const quotation = await Quotation.findById(req.params.id);
    if (!quotation) return res.status(404).json({ success:false, message:"Quotation not found" });
    if (quotation.status !== "Draft") return res.status(400).json({ success:false, message:"This quotation is no longer active." });
    const order = await Order.create({
      customer:quotation.customer, customerName:quotation.customerName,
      saleType:quotation.saleType, paymentMode:quotation.paymentMode,
      date:req.body.date || new Date(), items:quotation.items.map(item => item.toObject()),
      promiseDate:req.body.promiseDate || undefined, expectedDate:req.body.expectedDate || undefined,
      amountPaid:quotation.amountPaid, payments:quotation.payments.map(p => p.toObject()),
      isInterState:quotation.isInterState, notes:quotation.notes,
      invoiceDetails:quotation.invoiceDetails || {}, salesEmployee:quotation.salesEmployee,
      salesEmployeeName:quotation.salesEmployeeName, sourceQuotation:quotation._id,
      createdBy:req.user?._id, createdByName:req.user?.name || req.user?.username || "Staff",
    });
    quotation.status = "Converted";
    quotation.convertedOrder = order._id;
    quotation.convertedAt = new Date();
    await quotation.save();
    await logActivity(req, { action:"updated", entityType:"Quotation", entityId:quotation._id, entityLabel:quotation.quotationNo, summary:`Converted quotation ${quotation.quotationNo} to ${order.orderNo}`, changes:[{ field:"status", before:"Draft", after:"Converted" }] });
    res.status(201).json({ success:true, data:order, message:`${quotation.quotationNo} converted to ${order.orderNo}` });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.getOrders = async (req, res) => {
  try {
    const { from, to } = req.query;
    // Converted orders live on as sales, so they leave the orders list.
    const filter = { status: { $ne: "Converted" } };
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = new Date(from);
      if (to) filter.date.$lte = new Date(`${to}T23:59:59`);
    }
    const orders = await Order.find(filter)
      .populate("customer", "name phone")
      .populate("salesEmployee", "name role incentivePercent")
      .populate("convertedSale", "invoiceNo date")
      .populate("items.product", "name modelNumber hsnCode")
      .sort({ date: -1, createdAt: -1 });
    res.json({ success: true, data: orders });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createOrder = async (req, res) => {
  try {
    const { items, customer, amountPaid, payments, ...rest } = req.body;
    if (!customer) return res.status(400).json({ success:false, message:"A registered customer is required." });
    const cleanPayments = Array.isArray(payments) ? payments.filter(payment => +payment.amount > 0).map(payment => ({
      ...payment, refundedAmount: 0, amount: +payment.amount, recordedBy: req.user?._id,
      recordedByName: req.user?.name || req.user?.username || "Staff",
    })) : [];
    delete rest.readyToDispatch; delete rest.readyAt; delete rest.readyByName; // set only via setOrderReady
    const order = await Order.create({
      ...rest,
      customer: customer || undefined,
      items: await buildSaleItems(items),
      amountPaid: cleanPayments.reduce((sum, payment) => sum + payment.amount, 0),
      payments: cleanPayments,
      refunds: [],
      createdBy: req.user?._id,
      createdByName: req.user?.name || req.user?.username || "Staff",
    });
    let remainingOrderValue = order.grandTotal;
    let orderAdvance = 0;
    order.payments.forEach(payment => {
      const received = +payment.amount || 0;
      payment.appliedAmount = Math.min(received, remainingOrderValue);
      payment.advanceAmount = Math.max(0, received - payment.appliedAmount);
      remainingOrderValue -= payment.appliedAmount;
      orderAdvance += payment.advanceAmount;
    });
    order.amountPaid = Math.min(order.grandTotal, cleanPayments.reduce((sum, payment) => sum + payment.amount, 0));
    await order.save();
    if (orderAdvance > 0) await Customer.findByIdAndUpdate(customer, { $inc: { advanceBalance: orderAdvance } });
    if (order.salesEmployee) {
      const employee = await Employee.findById(order.salesEmployee);
      if (!employee) return res.status(400).json({ success:false, message:"Selected sales employee was not found." });
      order.salesEmployeeName = employee.name;
      await order.save();
    }
    await order.populate("customer", "name phone");
    await logActivity(req, {
      action: "created", entityType: "Order", entityId: order._id, entityLabel: order.orderNo,
      summary: `Created order ${order.orderNo}`,
      changes: [{ field: "status", before: null, after: "Open" }],
    });
    res.status(201).json({ success: true, data: order, message: "Order created successfully" });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    if (req.body.payments !== undefined || (req.body.amountPaid !== undefined && Number(req.body.amountPaid) !== Number(order.amountPaid))) {
      return res.status(400).json({ success:false, message:"Manage advance payments from Advances. Edit Details cannot change payment amounts or history." });
    }
    const previousCustomer = String(order.customer || "");
    const previousAdvance = order.payments.reduce((sum,p) => sum + (+p.advanceAmount || 0), 0);
    if (req.body.customer !== undefined && String(req.body.customer || "") !== previousCustomer && (order.payments.length || order.amountPaid > 0)) {
      return res.status(400).json({ success:false, message:"This order has recorded payments. Remove or correct those payments through Advances before changing the customer." });
    }
    const before = order.toObject();
    const { items, customer, customerName, saleType, paymentMode, date, isInterState, notes, invoiceDetails, salesEmployee, amountPaid, promiseDate, expectedDate } = req.body;
    if (promiseDate !== undefined) order.promiseDate = promiseDate ? new Date(promiseDate) : undefined;
    if (expectedDate !== undefined) order.expectedDate = expectedDate ? new Date(expectedDate) : undefined;
    if (Array.isArray(items)) {
      if (!items.length) return res.status(400).json({ success: false, message: "Add at least one order item." });
      const built = await buildSaleItems(items);
      if (order.status === "Open" && order.readyToDispatch) materialize(order);
      order.items = carryTracking(order, items, built, req.user);
      if (order.status === "Open") syncReady(order, req.user);
    }
    if (customer !== undefined) order.customer = customer || undefined;
    if (customerName !== undefined) order.customerName = customerName;
    if (saleType) order.saleType = saleType;
    // Payment mode and receipts are managed only through the payment history.
    if (date) order.date = new Date(date);
    if (isInterState !== undefined) order.isInterState = !!isInterState;
    if (notes !== undefined) order.notes = notes;
    if (invoiceDetails !== undefined) order.invoiceDetails = invoiceDetails;
    if (salesEmployee !== undefined) {
      order.salesEmployee = salesEmployee || undefined;
      const employee = salesEmployee ? await Employee.findById(salesEmployee) : null;
      if (salesEmployee && !employee) return res.status(400).json({ success:false, message:"Selected sales employee was not found." });
      order.salesEmployeeName = employee?.name || "";
    }

    await order.save();
    if (order.status === "Open" && order.payments.length && order.grandTotal !== before.grandTotal) {
      const allocation = allocatePayments(order.payments, order.grandTotal);
      order.amountPaid = allocation.appliedTotal;
      await order.save();
      if (order.customer && allocation.advanceTotal !== previousAdvance) {
        await Customer.findByIdAndUpdate(order.customer, { $inc:{ advanceBalance:allocation.advanceTotal-previousAdvance } });
      }
    }
    await order.populate("customer", "name phone");
    await order.populate("items.product", "name modelNumber hsnCode gstRate");
    await logActivity(req, {
      action: "updated", entityType: "Order", entityId: order._id, entityLabel: order.orderNo,
      summary: `Updated order ${order.orderNo}`,
      changes: toChanges(before, order, ["customer", "customerName", "saleType", "paymentMode", "date", "promiseDate", "expectedDate", "items", "grandTotal", "isInterState", "notes", "invoiceDetails"]),
    });
    res.json({ success: true, data: order, message: "Order updated successfully" });
  } catch (err) { res.status(err.status || 500).json({ success: false, message: err.message }); }
};

async function populateOrder(order) {
  await order.populate("customer", "name phone");
  await order.populate("salesEmployee", "name role incentivePercent");
  await order.populate("convertedSale", "invoiceNo date");
  await order.populate("items.product", "name modelNumber hsnCode");
}
function orderError(res, err) {
  if (err.name === "VersionError") return res.status(409).json({ success: false, message: "This order was just changed by someone else. Refresh and try again." });
  res.status(err.status || 500).json({ success: false, message: err.message });
}

// PATCH mark every remaining item of an open order ready (or not ready) to dispatch
exports.setOrderReady = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    if (order.status !== "Open")
      return res.status(400).json({ success: false, message: "Only open orders can be marked ready to dispatch." });
    const ready = req.body.ready !== false;
    materialize(order);
    for (const item of order.items.filter(remainingQty)) {
      if (ready) setStatus(item, READY, req.user);
      else if (item.supplyStatus === READY) {
        // Go back to what each item was doing before it was marked ready.
        const earlier = [...item.statusHistory].reverse().find(h => ![READY, DISPATCHED].includes(h.status));
        setStatus(item, earlier?.status || "Pending", req.user);
      }
    }
    if (ready && !order.items.some(remainingQty))
      return res.status(400).json({ success: false, message: "Every item in this order is already dispatched." });
    syncReady(order, req.user);
    await order.save();
    await populateOrder(order);
    await logActivity(req, {
      action: "updated", entityType: "Order", entityId: order._id, entityLabel: order.orderNo,
      summary: ready ? `Marked order ${order.orderNo} ready to dispatch` : `Moved order ${order.orderNo} back from ready to dispatch`,
      changes: [{ field: "readyToDispatch", before: !ready, after: ready }],
    });
    res.json({ success: true, data: order, message: ready ? `${order.orderNo} is ready to dispatch` : `${order.orderNo} moved back to open orders` });
  } catch (err) { orderError(res, err); }
};

// PATCH item status and dispatch quantities for one or more lines of an open order.
// Body: { updates: [{ item, status, qty?, date?, notes? }] }; all of them are saved, or none.
exports.updateOrderItems = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    if (order.status !== "Open") return res.status(400).json({ success: false, message: "Item status can only be changed on open orders." });
    const updates = Array.isArray(req.body.updates) ? req.body.updates : [];
    materialize(order);
    const changes = [];
    for (const { item: id, status, qty, date, notes } of updates) {
      const item = order.items.id(id);
      if (!item) return res.status(400).json({ success: false, message: "An item was changed by someone else. Refresh and try again." });
      const before = item.supplyStatus, note = String(notes || "").trim() || undefined;
      const label = item.productName || "Item";
      if (status === DISPATCHED) {
        const sent = +item.dispatchedQty || 0;
        dispatchItem(item, { qty, date, notes: note }, req.user);
        changes.push({ field: `${label} dispatched`, before: `${sent} of ${item.qty}`, after: `${item.dispatchedQty} of ${item.qty}` });
      } else if (setStatus(item, status, req.user, note)) changes.push({ field: `${label} status`, before, after: status });
    }
    if (!changes.length) return res.status(400).json({ success: false, message: "Nothing was changed." });
    syncReady(order, req.user);
    await order.save();
    await populateOrder(order);
    await logActivity(req, { action: "updated", entityType: "Order", entityId: order._id, entityLabel: order.orderNo, summary: `Updated item status in ${order.orderNo}`, changes });
    res.json({ success: true, data: order, message: `${changes.length} item update${changes.length > 1 ? "s" : ""} saved for ${order.orderNo}` });
  } catch (err) { orderError(res, err); }
};

exports.undoOrderDispatch = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    if (order.status !== "Open") return res.status(400).json({ success: false, message: "Dispatches can only be undone on open orders." });
    const item = order.items.id(req.params.itemId);
    const dispatch = item?.dispatches.id(req.params.dispatchId);
    if (!dispatch) return res.status(404).json({ success: false, message: "Dispatch entry not found. Refresh and try again." });
    const before = item.dispatchedQty;
    materialize(order);
    undoDispatch(item, dispatch, req.user);
    syncReady(order, req.user);
    await order.save();
    await populateOrder(order);
    await logActivity(req, { action: "updated", entityType: "Order", entityId: order._id, entityLabel: order.orderNo, summary: `Undid a dispatch in ${order.orderNo}`, changes: [{ field: `${item.productName || "Item"} dispatched`, before, after: item.dispatchedQty }] });
    res.json({ success: true, data: order, message: "Dispatch entry undone" });
  } catch (err) { orderError(res, err); }
};

exports.payForOrder = async (req, res) => {
  try {
    const { amount, method, date, notes } = req.body;
    if (!amount || +amount <= 0)
      return res.status(400).json({ success:false, message:"Enter a valid advance amount." });
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success:false, message:"Order not found." });
    if (order.status !== "Open")
      return res.status(400).json({ success:false, message:"Advance payments can only be added to open orders." });
    const remaining = Math.max(0, order.grandTotal - (+order.amountPaid || 0));
    const paymentMethod = ["Cash", "UPI", "Card", "Bank Transfer", "Cheque"].includes(method) ? method : "Cash";
    const paying = +amount;
    const appliedAmount = Math.min(paying, remaining);
    const advanceAmount = Math.max(0, paying - appliedAmount);
    const previousPaid = +order.amountPaid || 0;
    order.payments.push({
      amount: paying,
      appliedAmount,
      advanceAmount,
      paymentMode: paymentMethod,
      date: date || new Date(),
      notes: notes || "",
      recordedBy: req.user?._id,
      recordedByName: req.user?.name || req.user?.username || "Staff",
    });
    order.amountPaid = Math.round((previousPaid + appliedAmount) * 100) / 100;
    order.paymentMode = order.payments.length > 1 ? "Multiple" : paymentMethod;
    await order.save();
    if (advanceAmount > 0 && order.customer) {
      await Customer.findByIdAndUpdate(order.customer, { $inc: { advanceBalance: advanceAmount } });
    }
    await logActivity(req, {
      action:"payment", entityType:"Order", entityId:order._id, entityLabel:order.orderNo,
      summary:`Recorded advance payment of ₹${paying.toLocaleString("en-IN")} for ${order.orderNo}`,
      changes:[{ field:"amountPaid", before:previousPaid, after:order.amountPaid }],
      metadata:{ amount:paying, appliedAmount, advanceAmount, method:paymentMethod, date, notes },
    });
    const message = advanceAmount > 0
      ? `Payment of ₹${paying.toLocaleString("en-IN")} recorded. ₹${advanceAmount.toLocaleString("en-IN")} stored as customer advance.`
      : `Advance payment of ₹${paying.toLocaleString("en-IN")} added successfully.`;
    res.json({ success:true, data:order, message, appliedAmount, advanceAmount });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.updateOrderPaymentRecord = async (req, res) => {
  try {
    if (req.user?.role !== "admin") return res.status(403).json({ success:false, message:"Only an admin can edit order payments." });
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success:false, message:"Order not found." });
    const payment = order.payments.id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success:false, message:"Payment record not found." });
    const amount = +req.body.amount;
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ success:false, message:"Enter a valid payment amount." });
    const linkedSale = order.convertedSale ? await Sale.findById(order.convertedSale) : null;
    const linkedPayment = linkedSale?.payments?.id(req.params.paymentId);
    const previousSalePaid = +linkedSale?.amountPaid || 0;
    const previousSaleAdvance = linkedSale?.payments?.reduce((sum,row) => sum + (+row.advanceAmount || 0), 0) || 0;
    const previousPaid = +order.amountPaid || 0;
    const previousAdvance = order.payments.reduce((sum,row) => sum + (+row.advanceAmount || 0), 0);
    const before = payment.toObject();
    payment.amount = amount;
    if (req.body.method) payment.paymentMode = req.body.method;
    if (req.body.date) payment.date = new Date(req.body.date);
    if (req.body.notes !== undefined) payment.notes = req.body.notes;
    if (linkedPayment) {
      linkedPayment.amount = amount;
      if (req.body.method) linkedPayment.paymentMode = req.body.method;
      if (req.body.date) linkedPayment.date = new Date(req.body.date);
      if (req.body.notes !== undefined) linkedPayment.notes = req.body.notes;
    }
    const allocation = allocatePayments(order.payments, order.grandTotal);
    order.amountPaid = allocation.appliedTotal;
    order.paymentMode = order.payments.length > 1 ? "Multiple" : payment.paymentMode;
    await order.save();
    if (linkedPayment) {
      const saleAllocation = allocatePayments(linkedSale.payments, linkedSale.grandTotal);
      linkedSale.amountPaid = saleAllocation.appliedTotal;
      linkedSale.paymentMode = linkedSale.payments.length > 1 ? "Multiple" : linkedPayment.paymentMode;
      await linkedSale.save();
      if (order.customer) await Customer.findByIdAndUpdate(order.customer, { $inc:{ totalReceived:linkedSale.amountPaid-previousSalePaid, advanceBalance:saleAllocation.advanceTotal-previousSaleAdvance } });
    } else if (order.customer) {
      await Customer.findByIdAndUpdate(order.customer, { $inc: { advanceBalance: allocation.advanceTotal - previousAdvance } });
    }
    await logActivity(req, { action:"payment", entityType:"Order", entityId:order._id, entityLabel:order.orderNo, summary:`Edited payment for ${order.orderNo}`, changes:toChanges(before, payment, ["amount","paymentMode","date","notes","appliedAmount","advanceAmount"]), metadata:{ previousPaid, newPaid:order.amountPaid } });
    res.json({ success:true, data:order, message:"Order payment updated successfully." });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.deleteOrderPaymentRecord = async (req, res) => {
  try {
    if (req.user?.role !== "admin") return res.status(403).json({ success:false, message:"Only an admin can delete order payments." });
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success:false, message:"Order not found." });
    const payment = order.payments.id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success:false, message:"Payment record not found." });
    const deleted = payment.toObject();
    const previousAdvance = order.payments.reduce((sum,row) => sum + (+row.advanceAmount || 0), 0);
    const linkedSale = order.convertedSale ? await Sale.findById(order.convertedSale) : null;
    const linkedPayment = linkedSale?.payments?.id(req.params.paymentId);
    const previousSalePaid = +linkedSale?.amountPaid || 0;
    const previousSaleAdvance = linkedSale?.payments?.reduce((sum,row) => sum + (+row.advanceAmount || 0), 0) || 0;
    order.payments.pull(req.params.paymentId);
    const allocation = allocatePayments(order.payments, order.grandTotal);
    order.amountPaid = allocation.appliedTotal;
    order.paymentMode = order.payments.length > 1 ? "Multiple" : (order.payments[0]?.paymentMode || "Credit");
    await order.save();
    if (linkedPayment) {
      linkedSale.payments.pull(req.params.paymentId);
      const saleAllocation = allocatePayments(linkedSale.payments, linkedSale.grandTotal);
      linkedSale.amountPaid = saleAllocation.appliedTotal;
      linkedSale.paymentMode = linkedSale.payments.length > 1 ? "Multiple" : (linkedSale.payments[0]?.paymentMode || "Credit");
      await linkedSale.save();
      if (order.customer) await Customer.findByIdAndUpdate(order.customer, { $inc:{ totalReceived:linkedSale.amountPaid-previousSalePaid, advanceBalance:saleAllocation.advanceTotal-previousSaleAdvance } });
    } else if (order.customer) {
      await Customer.findByIdAndUpdate(order.customer, { $inc:{ advanceBalance:allocation.advanceTotal-previousAdvance } });
    }
    await logActivity(req, { action:"deleted", entityType:"Order", entityId:order._id, entityLabel:order.orderNo, summary:`Deleted payment from ${order.orderNo}`, changes:[{ field:"payment", before:deleted, after:null }] });
    res.json({ success:true, data:order, message:"Order payment deleted and balances recalculated." });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.convertOrderToSale = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    if (order.status !== "Open")
      return res.status(400).json({ success: false, message: `Only open orders can be converted. Current status: ${order.status}` });
    // Converting means everything has gone out. If staff are tracking items that are not ready yet, make them confirm.
    const unfinished = order.items.filter(item => remainingQty(item) && itemStatus(order, item) !== READY);
    const tracked = order.items.some(item => item.supplyStatus && item.supplyStatus !== "Pending");
    if (tracked && unfinished.length && req.body.confirmDispatch !== true)
      return res.status(400).json({ success: false, message: `${unfinished.length} item${unfinished.length > 1 ? "s are" : " is"} not ready or dispatched yet. Confirm that everything has been dispatched before converting.` });
    const additionalAmountPaid = +req.body.amountPaid || 0;
    const conversionRemaining = Math.max(0, order.grandTotal - (+order.amountPaid || 0));
    const conversionApplied = Math.min(additionalAmountPaid, conversionRemaining);
    const conversionAdvance = Math.max(0, additionalAmountPaid - conversionApplied);
    const convertedAmountPaid = Math.min(order.grandTotal, (+order.amountPaid || 0) + conversionApplied);
    const convertedPaymentMode = req.body.paymentMode || order.paymentMode || "Credit";
    const convertedByName = req.user?.name || req.user?.username || "Staff";
    const sale = new Sale({
      customer: order.customer || undefined, customerName: order.customerName,
      saleType: order.saleType, paymentMode: convertedPaymentMode,
      date: req.body.date || new Date(), items: order.items.map(item => item.toObject()),
      amountPaid: convertedAmountPaid,
      refunds: (order.refunds || []).map(refund => refund.toObject ? refund.toObject() : refund),
      payments: [ ...(order.payments || []).map(payment => payment.toObject ? payment.toObject() : payment), ...(additionalAmountPaid > 0 ? [{
        amount: additionalAmountPaid,
        appliedAmount: conversionApplied,
        advanceAmount: conversionAdvance,
        paymentMode: convertedPaymentMode === "Credit" ? "Cash" : convertedPaymentMode,
        date: req.body.date || new Date(),
        notes: "Payment recorded during order conversion",
        recordedBy: req.user?._id,
        recordedByName: convertedByName,
      }] : []) ].filter(payment => +payment.amount > 0),
      isInterState: order.isInterState,
      notes: order.notes, invoiceDetails: order.invoiceDetails || {}, sourceOrder: order._id,
      salesEmployee: order.salesEmployee || undefined, salesEmployeeName: order.salesEmployeeName || "",
      soldBy: req.user?._id, soldByName: convertedByName,
    });
    await sale.save();
    await applySaleIncentive(sale);
    await sale.save();
    for (const item of sale.items) await deductStockFromWarehouses(item.product, item.qty, item.warehouse);
    if (sale.customer) {
      await Customer.findByIdAndUpdate(sale.customer, {
        $inc: { totalBilled: sale.grandTotal, totalReceived: sale.amountPaid, advanceBalance: conversionAdvance },
      });
    }
    order.items.filter(remainingQty).forEach(item => {
      item.supplyStatus = itemStatus(order, item);
      dispatchItem(item, { sale: sale._id, notes: `Converted to sale ${sale.invoiceNo}` }, req.user);
    });
    order.status = "Converted";
    order.convertedSale = sale._id;
    order.convertedAt = sale.date;
    await order.save();
    await logActivity(req, {
      action: "created", entityType: "Sale", entityId: sale._id, entityLabel: sale.invoiceNo,
      summary: `Converted order ${order.orderNo} to sale ${sale.invoiceNo}`,
      changes: [{ field: "sourceOrder", before: null, after: order.orderNo }],
    });
    res.status(201).json({ success: true, data: sale, message: `${order.orderNo} converted to ${sale.invoiceNo}` });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// PATCH update payment
exports.updateSalePayment = async (req, res) => {
  try {
    const { amountPaid } = req.body;
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ success:false, message:"Sale not found" });
    const prevPaid  = sale.amountPaid;
    const before = { amountPaid: sale.amountPaid, amountDue: sale.amountDue, status: sale.status };
    sale.amountPaid = Math.min(sale.grandTotal, amountPaid);
    await sale.save();
    if (sale.customer) {
      const diff = sale.amountPaid - prevPaid;
      await Customer.findByIdAndUpdate(sale.customer, { $inc: { totalReceived: diff } });
    }
    await logActivity(req, {
      action: "payment",
      entityType: "Sale",
      entityId: sale._id,
      entityLabel: sale.invoiceNo,
      summary: `Updated payment for sale ${sale.invoiceNo}`,
      changes: toChanges(before, sale, ["amountPaid", "amountDue", "status"]),
      metadata: { previousAmountPaid: prevPaid, requestedAmountPaid: amountPaid },
    });
    res.json({ success:true, data:sale, message:"Payment updated" });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

// PATCH cancel sale
exports.cancelSale = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ success:false, message:"Sale not found" });
    if (sale.status === "Cancelled")
      return res.status(400).json({ success:false, message:"Already cancelled" });
    const beforeStatus = sale.status;
    for (const item of sale.items) {
      await addStockToWarehouse(item.product, item.qty, item.warehouse);
    }
    sale.status = "Cancelled";
    await sale.save();
    if (sale.customer) {
      await Customer.findByIdAndUpdate(sale.customer, {
        $inc: { totalBilled: -sale.grandTotal, totalReceived: -sale.amountPaid },
      });
    }
    await logActivity(req, {
      action: "cancelled",
      entityType: "Sale",
      entityId: sale._id,
      entityLabel: sale.invoiceNo,
      summary: `Cancelled sale ${sale.invoiceNo}`,
      changes: [{ field: "status", before: beforeStatus, after: sale.status }],
      metadata: { restoredItems: sale.items },
    });
    res.json({ success:true, message:"Sale cancelled and stock restored" });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

// DELETE sale (admin only) and reverse its accounting/stock effects
exports.deleteSale = async (req, res) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Only an admin can delete sales." });
    }
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ success: false, message: "Sale not found" });
    if (sale.status !== "Cancelled") {
      for (const item of sale.items) {
        if (item.product) await addStockToWarehouse(item.product, item.qty, item.warehouse);
      }
      if (sale.customer) {
        await Customer.findByIdAndUpdate(sale.customer, {
          $inc: { totalBilled: -sale.grandTotal, totalReceived: -sale.amountPaid },
        });
      }
    }
    if (sale.sourceOrder) {
      await Order.findOneAndUpdate(
        { _id: sale.sourceOrder, convertedSale: sale._id },
        { $set: { status: "Open" }, $unset: { convertedSale: 1, convertedAt: 1 } }
      );
      // Items sent out by this conversion go back to the status they had; earlier dispatches stay.
      const order = await Order.findById(sale.sourceOrder);
      const entries = (order?.items || []).flatMap(item => item.dispatches.filter(d => String(d.sale) === String(sale._id)).map(d => [item, d]));
      if (order?.status === "Open" && entries.length) {
        entries.forEach(([item, dispatch]) => undoDispatch(item, dispatch, req.user, `Sale ${sale.invoiceNo} deleted`));
        syncReady(order, req.user);
        await order.save();
      }
    }
    await Sale.findByIdAndDelete(sale._id);
    await logActivity(req, {
      action: "deleted",
      entityType: "Sale",
      entityId: sale._id,
      entityLabel: sale.invoiceNo,
      summary: `Deleted sale ${sale.invoiceNo}`,
      changes: saleFields.map((field) => ({ field, before: sale[field], after: null })),
      metadata: { stockRestored: sale.status !== "Cancelled", sourceOrder: sale.sourceOrder },
    });
    res.json({ success: true, message: "Sale deleted successfully" });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// GET GST report
exports.getGSTReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = { status: { $ne: "Cancelled" } };
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = new Date(from);
      if (to)   filter.date.$lte = new Date(to + "T23:59:59");
    }
    const sales = await Sale.find(filter)
      .populate("customer", "name gstin")
      .select("invoiceNo date customer customerName grandTotal roundOff totalGST cgst sgst igst isInterState saleType");
    const summary = {
      totalTaxable: sales.reduce((s,o) => s + (o.grandTotal - (o.roundOff || 0) - o.totalGST), 0),
      totalCGST:    sales.reduce((s,o) => s + o.cgst, 0),
      totalSGST:    sales.reduce((s,o) => s + o.sgst, 0),
      totalIGST:    sales.reduce((s,o) => s + o.igst, 0),
      totalGST:     sales.reduce((s,o) => s + o.totalGST, 0),
    };
    res.json({ success:true, data:sales, summary });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

// ── Purchases ─────────────────────────────────────────────────────────────
exports.getStaffSalesReport = async (req, res) => {
  try {
    const { from, to, staff, year } = req.query;
    const filter = { status: { $ne: "Cancelled" } };
    if (from || to || year) {
      filter.date = {};
      if (year && !from && !to) {
        filter.date.$gte = new Date(`${year}-01-01`);
        filter.date.$lte = new Date(`${year}-12-31T23:59:59`);
      } else {
        if (from) filter.date.$gte = new Date(from);
        if (to) filter.date.$lte = new Date(`${to}T23:59:59`);
      }
    }
    if (staff && staff !== "all" && staff !== "unassigned") filter.salesEmployee = staff;
    if (staff === "unassigned") filter.$or = [{ salesEmployee: { $exists: false } }, { salesEmployee: null }];

    const sales = await Sale.find(filter)
      .populate("salesEmployee", "name role manufacturingIncentivePercent importedIncentivePercent")
      .populate("customer", "name")
      .populate("items.product", "name modelNumber hsnCode")
      .sort({ date: -1 });
    const staffUsers = await Employee.find({ status: "Active" })
      .select("name role manufacturingIncentivePercent importedIncentivePercent")
      .sort({ name: 1 });

    const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const memberMap = new Map();
    const monthlyMap = new Map();
    const productMap = new Map();
    const staffLabel = (sale) => {
      const id = sale.salesEmployee?._id ? String(sale.salesEmployee._id) : "unassigned";
      return {
        id,
        name: sale.salesEmployee?.name || sale.salesEmployeeName || "Unassigned",
        role: sale.salesEmployee?.role || "",
        manufacturingRate: +sale.salesEmployee?.manufacturingIncentivePercent || 0,
        importedRate: +sale.salesEmployee?.importedIncentivePercent || 0,
      };
    };

    for (const sale of sales) {
      const member = staffLabel(sale);
      if (!memberMap.has(member.id)) {
        memberMap.set(member.id, { ...member, invoices: 0, qty: 0, revenue: 0, received: 0, due: 0, incentive: 0 });
      }
      const memberRow = memberMap.get(member.id);
      memberRow.invoices += 1;
      memberRow.revenue += sale.grandTotal || 0;
      memberRow.received += sale.amountPaid || 0;
      memberRow.due += sale.amountDue || 0;
      memberRow.incentive += sale.incentiveAmount || 0;

      const date = new Date(sale.date);
      const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
      const monthlyKey = `${monthKey}:${member.id}`;
      if (!monthlyMap.has(monthlyKey)) {
        monthlyMap.set(monthlyKey, {
          monthKey,
          month: monthNames[date.getMonth()],
          year: date.getFullYear(),
          staffId: member.id,
          staffName: member.name,
          invoices: 0,
          qty: 0,
          revenue: 0,
          received: 0,
          due: 0,
          incentive: 0,
        });
      }
      const monthRow = monthlyMap.get(monthlyKey);
      monthRow.invoices += 1;
      monthRow.revenue += sale.grandTotal || 0;
      monthRow.received += sale.amountPaid || 0;
      monthRow.due += sale.amountDue || 0;
      monthRow.incentive += sale.incentiveAmount || 0;

      for (const item of sale.items || []) {
        const qty = +item.qty || 0;
        memberRow.qty += qty;
        monthRow.qty += qty;
        const productId = item.product?._id ? String(item.product._id) : item.productName || "unknown";
        const productKey = `${member.id}:${productId}`;
        if (!productMap.has(productKey)) {
          productMap.set(productKey, {
            staffId: member.id,
            staffName: member.name,
            productId,
            productName: item.productName || item.product?.name || "Item",
            modelNumber: item.product?.modelNumber || "",
            qty: 0,
            revenue: 0,
            productType: item.productType || "Manufacturing",
            incentive: 0,
          });
        }
        const productRow = productMap.get(productKey);
        productRow.qty += qty;
        productRow.revenue += (item.total || 0) + (item.gstAmount || 0);
        productRow.incentive += item.incentiveAmount || 0;
      }
    }

    const byMember = Array.from(memberMap.values()).sort((a, b) => b.revenue - a.revenue);
    const byMonth = Array.from(monthlyMap.values()).sort((a, b) => a.monthKey.localeCompare(b.monthKey) || b.revenue - a.revenue);
    const byProduct = Array.from(productMap.values()).sort((a, b) => b.revenue - a.revenue);
    const summary = byMember.reduce((acc, row) => ({
      invoices: acc.invoices + row.invoices,
      qty: acc.qty + row.qty,
      revenue: acc.revenue + row.revenue,
      received: acc.received + row.received,
      due: acc.due + row.due,
      incentive: acc.incentive + row.incentive,
    }), { invoices: 0, qty: 0, revenue: 0, received: 0, due: 0, incentive: 0 });

    const invoices = sales.map(sale => ({
      _id: sale._id,
      invoiceNo: sale.invoiceNo,
      date: sale.date,
      staffId: sale.salesEmployee?._id ? String(sale.salesEmployee._id) : "unassigned",
      staffName: sale.salesEmployee?.name || sale.salesEmployeeName || "Unassigned",
      customerName: sale.customer?.name || sale.customerName || "-",
      qty: (sale.items || []).reduce((sum, item) => sum + (+item.qty || 0), 0),
      grandTotal: sale.grandTotal || 0,
      amountPaid: sale.amountPaid || 0,
      amountDue: sale.amountDue || 0,
      incentiveAmount: sale.incentiveAmount || 0,
      status: sale.status,
    }));
    res.json({ success: true, data: { summary, byMember, byMonth, byProduct, invoices, staff: staffUsers } });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

const Purchase = require("../models/Purchase");

exports.getPurchases = async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = {};
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = new Date(from);
      if (to) filter.date.$lte = new Date(`${to}T23:59:59`);
    }
    const purchases = await Purchase.find(filter)
      .populate("vendor", "name company")
      .populate("items.product", "name modelNumber hsnCode")
      .sort({ date: -1 });
    res.json({ success:true, data:purchases });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.createPurchase = async (req, res) => {
  try {
    const { items, vendor, payments, amountPaid, paymentMode, ...rest } = req.body;

    const enrichedItems = [];
    for (const item of items) {
      let product = null;

      if (item.product) {
        // Existing product
        product = await Product.findById(item.product);
        if (product && !product.vendor && vendor) {
          product.vendor = vendor;
        }
        if (product && +item.rate > 0) {
          product.purchasePrice = +item.rate;
        }
        if (product && product.isModified()) {
          await product.save();
        }
      } else if (item.newProduct) {
        // Create brand new product, linked to this vendor
        const np = item.newProduct;
        if (!np.name || !np.modelNumber)
          throw new Error("New product requires name and model number.");
        const existing = await Product.findOne({ modelNumber: np.modelNumber });
        if (existing) {
          product = existing;
        } else {
          product = await Product.create({
            name:          np.name,
            modelNumber:   np.modelNumber,
            hsnCode:       np.hsnCode || "",
            brand:         np.brand || "",
            vendor:        vendor,          // link to current vendor
            purchasePrice: +item.rate || 0, // use purchase rate as purchase price
            sellingPrice:  +np.sellingPrice || (+item.rate * 1.2) || 0, // default 20% margin
            stock:         0,
            minStockAlert: +np.minStockAlert || 5,
            gstRate:       +item.gstRate || 18,
            description:   np.description || "",
          });
        }
      }

      if (product) {
        const amounts = buildPurchaseItemPayload(item, product);
        enrichedItems.push({
          product:     product._id,
          productName: product.name,
          ...amounts,
        });
        // Add stock
        await addStockToWarehouse(product._id, item.qty, item.warehouse);
      } else {
        // Fallback: no product id, just record the name (no stock tracking)
        const amounts = buildPurchaseItemPayload(item, null);
        enrichedItems.push({
          productName: item.productName || "Unknown",
          ...amounts,
        });
      }
    }

    const cleanPayments = Array.isArray(payments)
      ? payments
          .map((payment) => ({
            amount: +payment.amount || 0,
            paymentMode: payment.paymentMode || "Cash",
            date: payment.date || new Date(),
            notes: payment.notes || "",
          }))
          .filter((payment) => payment.amount > 0)
      : [];
    const purchase = new Purchase({
      ...rest,
      vendor,
      items: enrichedItems,
      payments: cleanPayments,
      amountPaid: cleanPayments.length ? undefined : (+amountPaid || 0),
      paymentMode: cleanPayments.length ? undefined : (paymentMode || "Credit"),
    });
    await purchase.save();

    // Vendor ledger
    const VendorLedger = require("../models/VendorLedger");
    await new VendorLedger({
      vendor,
      type:      "Purchase",
      invoiceNo: purchase.purchaseNo,
      date:      purchase.date,
      amount:    purchase.grandTotal,
      paid:      purchase.amountPaid,
    }).save();

    const Vendor = require("../models/Vendor");
    await Vendor.findByIdAndUpdate(vendor, {
      $inc: { totalPurchased: purchase.grandTotal, totalPaid: purchase.amountPaid },
    });

    await purchase.populate("vendor", "name company");
    await logActivity(req, {
      action: "created",
      entityType: "Purchase",
      entityId: purchase._id,
      entityLabel: purchase.purchaseNo,
      summary: `Created purchase ${purchase.purchaseNo}`,
      changes: createdChanges(purchase, purchaseFields),
    });
    res.status(201).json({ success:true, data:purchase, message:"Purchase recorded successfully" });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

// PATCH pay for sale — proper payment flow
exports.payForSale = async (req, res) => {
  try {
    const { amount, method, notes, date } = req.body;
    if (!amount || +amount <= 0)
      return res.status(400).json({ success:false, message:"Valid amount required." });
    const sale = await Sale.findById(req.params.saleId);
    if (!sale)
      return res.status(404).json({ success:false, message:"Sale not found." });
    if (sale.status === "Cancelled")
      return res.status(400).json({ success:false, message:"Cannot record payment on a cancelled sale." });
    const before = { amountPaid: sale.amountPaid, amountDue: sale.amountDue, status: sale.status };
    const maxPayable = Math.max(0, sale.grandTotal - sale.amountPaid);
    const receivedAmount = +amount;
    const paying = Math.min(receivedAmount, maxPayable);
    const advanceAmount = Math.max(0, receivedAmount - paying);
    const paymentMethod = method || "Cash";
    sale.payments.push({
      amount: receivedAmount,
      appliedAmount: paying,
      advanceAmount,
      paymentMode: paymentMethod,
      date: date || new Date(),
      notes: notes || "",
      recordedBy: req.user?._id,
      recordedByName: req.user?.name || req.user?.username || "Staff",
    });
    sale.amountPaid += paying;
    sale.amountDue   = Math.max(0, sale.grandTotal - sale.amountPaid);
    sale.status      = sale.amountDue === 0 ? "Paid" : "Partial";
    sale.paymentMode = sale.payments.length > 1 ? "Multiple" : paymentMethod;
    await sale.save();
    const customer = await Customer.findById(sale.customer);
    if (customer) {
      customer.totalReceived += paying;
      customer.advanceBalance = (+customer.advanceBalance || 0) + advanceAmount;
      await customer.save();
    }
    const remaining = sale.amountDue;
    await logActivity(req, {
      action: "payment",
      entityType: "Sale",
      entityId: sale._id,
      entityLabel: sale.invoiceNo,
      summary: `Recorded payment of ₹${receivedAmount.toLocaleString()} for sale ${sale.invoiceNo}`,
      changes: toChanges(before, sale, ["amountPaid", "amountDue", "status"]),
      metadata: { amount: receivedAmount, appliedAmount: paying, advanceAmount, method, notes, date },
    });
    res.json({
      success: true,
      message: advanceAmount > 0
        ? `Payment of ₹${receivedAmount.toLocaleString()} recorded. Invoice settled and ₹${advanceAmount.toLocaleString()} stored as customer advance.`
        : remaining === 0
        ? `Payment of ₹${receivedAmount.toLocaleString()} recorded. Invoice fully settled.`
        : `Payment of ₹${paying.toLocaleString()} recorded. Balance remaining: ₹${remaining.toLocaleString()}`,
      data: { sale, paying, advanceAmount, receivedAmount, remaining, status: sale.status },
    });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.updateSalePaymentRecord = async (req, res) => {
  try {
    if (req.user?.role !== "admin") return res.status(403).json({ success:false, message:"Only an admin can edit sale payments." });
    const sale = await Sale.findById(req.params.saleId);
    if (!sale) return res.status(404).json({ success:false, message:"Sale not found." });
    if (sale.status === "Cancelled") return res.status(400).json({ success:false, message:"Cancelled sale payments cannot be edited." });
    const payment = sale.payments.id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success:false, message:"Payment record not found." });
    const amount = +req.body.amount;
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ success:false, message:"Enter a valid payment amount." });
    const sourceOrder = sale.sourceOrder ? await Order.findById(sale.sourceOrder) : null;
    const sourcePayment = sourceOrder?.payments?.id(req.params.paymentId);
    const previousPaid = +sale.amountPaid || 0;
    const previousAdvance = sale.payments.reduce((sum,row) => sum + (+row.advanceAmount || 0), 0);
    const before = payment.toObject();
    payment.amount = amount;
    if (req.body.method) payment.paymentMode = req.body.method;
    if (req.body.date) payment.date = new Date(req.body.date);
    if (req.body.notes !== undefined) payment.notes = req.body.notes;
    if (sourcePayment) {
      sourcePayment.amount = amount;
      if (req.body.method) sourcePayment.paymentMode = req.body.method;
      if (req.body.date) sourcePayment.date = new Date(req.body.date);
      if (req.body.notes !== undefined) sourcePayment.notes = req.body.notes;
      const orderAllocation = allocatePayments(sourceOrder.payments, sourceOrder.grandTotal);
      sourceOrder.amountPaid = orderAllocation.appliedTotal;
      sourceOrder.paymentMode = sourceOrder.payments.length > 1 ? "Multiple" : sourcePayment.paymentMode;
      await sourceOrder.save();
    }
    const allocation = allocatePayments(sale.payments, sale.grandTotal);
    sale.amountPaid = allocation.appliedTotal;
    sale.paymentMode = sale.payments.length > 1 ? "Multiple" : payment.paymentMode;
    await sale.save();
    if (sale.customer) {
      await Customer.findByIdAndUpdate(sale.customer, { $inc: { totalReceived:sale.amountPaid-previousPaid, advanceBalance:allocation.advanceTotal-previousAdvance } });
    }
    await logActivity(req, { action:"payment", entityType:"Sale", entityId:sale._id, entityLabel:sale.invoiceNo, summary:`Edited payment for ${sale.invoiceNo}`, changes:toChanges(before, payment, ["amount","paymentMode","date","notes","appliedAmount","advanceAmount"]), metadata:{ previousPaid, newPaid:sale.amountPaid } });
    res.json({ success:true, data:sale, message:"Sale payment updated successfully." });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

exports.deleteSalePaymentRecord = async (req, res) => {
  try {
    if (req.user?.role !== "admin") return res.status(403).json({ success:false, message:"Only an admin can delete sale payments." });
    const sale = await Sale.findById(req.params.saleId);
    if (!sale) return res.status(404).json({ success:false, message:"Sale not found." });
    if (sale.status === "Cancelled") return res.status(400).json({ success:false, message:"Cancelled sale payments cannot be deleted." });
    const payment = sale.payments.id(req.params.paymentId);
    if (!payment) return res.status(404).json({ success:false, message:"Payment record not found." });
    const deleted = payment.toObject();
    const previousPaid = +sale.amountPaid || 0;
    const previousAdvance = sale.payments.reduce((sum,row) => sum + (+row.advanceAmount || 0), 0);
    const sourceOrder = sale.sourceOrder ? await Order.findById(sale.sourceOrder) : null;
    const sourcePayment = sourceOrder?.payments?.id(req.params.paymentId);
    sale.payments.pull(req.params.paymentId);
    const allocation = allocatePayments(sale.payments, sale.grandTotal);
    sale.amountPaid = allocation.appliedTotal;
    sale.paymentMode = sale.payments.length > 1 ? "Multiple" : (sale.payments[0]?.paymentMode || "Credit");
    await sale.save();
    if (sourcePayment) {
      sourceOrder.payments.pull(req.params.paymentId);
      const orderAllocation = allocatePayments(sourceOrder.payments, sourceOrder.grandTotal);
      sourceOrder.amountPaid = orderAllocation.appliedTotal;
      sourceOrder.paymentMode = sourceOrder.payments.length > 1 ? "Multiple" : (sourceOrder.payments[0]?.paymentMode || "Credit");
      await sourceOrder.save();
    }
    if (sale.customer) await Customer.findByIdAndUpdate(sale.customer, { $inc:{ totalReceived:sale.amountPaid-previousPaid, advanceBalance:allocation.advanceTotal-previousAdvance } });
    await logActivity(req, { action:"deleted", entityType:"Sale", entityId:sale._id, entityLabel:sale.invoiceNo, summary:`Deleted payment from ${sale.invoiceNo}`, changes:[{ field:"payment", before:deleted, after:null }] });
    res.json({ success:true, data:sale, message:"Sale payment deleted and balances recalculated." });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
};

// PATCH update purchase payment amount
exports.updatePurchasePayment = async (req, res) => {
  try {
    const { amountPaid, paymentMode, notes } = req.body;
    const purchase = await Purchase.findById(req.params.id);
    if (!purchase) return res.status(404).json({ success: false, message: "Purchase not found" });

    const prevPaid     = purchase.amountPaid;
    const before = { amountPaid: purchase.amountPaid, paymentMode: purchase.paymentMode, notes: purchase.notes };
    const newPaid      = Math.min(purchase.grandTotal, Math.max(0, +amountPaid || 0));
    const diff         = newPaid - prevPaid;
    purchase.amountPaid  = newPaid;
    if (!purchase.payments?.length && newPaid > 0) {
      purchase.payments = [{
        amount: newPaid,
        paymentMode: paymentMode || purchase.paymentMode || "Cash",
        date: new Date(),
        notes: notes || "",
      }];
    }
    if (paymentMode) purchase.paymentMode = paymentMode;
    if (notes !== undefined) purchase.notes = notes;
    await purchase.save();

    // Sync vendor totals
    const Vendor = require("../models/Vendor");
    if (diff !== 0) {
      await Vendor.findByIdAndUpdate(purchase.vendor, { $inc: { totalPaid: diff } });
    }

    // Sync the matching Purchase ledger entry
    const VendorLedger = require("../models/VendorLedger");
    const ledgerEntry  = await VendorLedger.findOne({ vendor: purchase.vendor, invoiceNo: purchase.purchaseNo, type: "Purchase" });
    if (ledgerEntry) {
      ledgerEntry.paid = newPaid;
      await ledgerEntry.save();
    }

    await logActivity(req, {
      action: "payment",
      entityType: "Purchase",
      entityId: purchase._id,
      entityLabel: purchase.purchaseNo,
      summary: `Updated payment for purchase ${purchase.purchaseNo}`,
      changes: toChanges(before, purchase, ["amountPaid", "paymentMode", "notes"]),
      metadata: { previousAmountPaid: prevPaid, requestedAmountPaid: amountPaid },
    });
    res.json({ success: true, data: purchase, message: "Purchase payment updated" });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// PUT update purchase details and items
exports.updatePurchase = async (req, res) => {
  try {
    const { invoiceNo, date, notes, paymentMode, amountPaid, payments, items } = req.body;
    const purchase = await Purchase.findById(req.params.id);
    if (!purchase) return res.status(404).json({ success: false, message: "Purchase not found" });
    const before = purchase.toObject();
    const oldGrandTotal = purchase.grandTotal;
    const oldAmountPaid = purchase.amountPaid || 0;

    if (Array.isArray(items)) {
      for (const oldItem of purchase.items) {
        if (oldItem.product) await addStockToWarehouse(oldItem.product, -oldItem.qty, oldItem.warehouse);
      }

      const enrichedItems = [];
      for (const item of items) {
        const qty = +item.qty;
        const rate = +item.rate;
        if (qty <= 0 || rate < 0) {
          return res.status(400).json({ success: false, message: "Valid qty and rate are required." });
        }

        let product = null;
        if (item.product) {
          product = await Product.findById(item.product);
          if (!product) return res.status(400).json({ success: false, message: "Product not found in purchase item." });
          if (rate > 0) {
            product.purchasePrice = rate;
            await product.save();
          }
        }

        const amounts = buildPurchaseItemPayload(item, product);
        enrichedItems.push({
          product: product?._id,
          productName: product?.name || item.productName || "",
          ...amounts,
        });
      }

      purchase.items = enrichedItems;
    }

    if (invoiceNo !== undefined)  purchase.invoiceNo  = invoiceNo;
    if (date)                     purchase.date       = new Date(date);
    if (notes !== undefined)      purchase.notes      = notes;
    if (paymentMode)              purchase.paymentMode = paymentMode;
    if (amountPaid !== undefined) purchase.amountPaid = Math.max(0, +amountPaid || 0);
    if (Array.isArray(payments)) {
      purchase.payments = payments
        .map((payment) => ({
          amount: +payment.amount || 0,
          paymentMode: payment.paymentMode || "Cash",
          date: payment.date || new Date(),
          notes: payment.notes || "",
        }))
        .filter((payment) => payment.amount > 0);
    }
    await purchase.save();
    if (purchase.amountPaid > purchase.grandTotal) {
      purchase.amountPaid = purchase.grandTotal;
      await purchase.save();
    }

    if (Array.isArray(items)) {
      for (const item of purchase.items) {
        if (item.product) await addStockToWarehouse(item.product, item.qty, item.warehouse);
      }
    }

    const Vendor = require("../models/Vendor");
    const VendorLedger = require("../models/VendorLedger");
    const billedDiff = purchase.grandTotal - oldGrandTotal;
    const paidDiff = (purchase.amountPaid || 0) - oldAmountPaid;
    if (billedDiff !== 0 || paidDiff !== 0) {
      await Vendor.findByIdAndUpdate(purchase.vendor, {
        $inc: { totalPurchased: billedDiff, totalPaid: paidDiff },
      });
    }
    const ledgerEntry = await VendorLedger.findOne({ vendor: purchase.vendor, invoiceNo: purchase.purchaseNo, type: "Purchase" });
    if (ledgerEntry) {
      ledgerEntry.amount = purchase.grandTotal;
      ledgerEntry.paid = purchase.amountPaid || 0;
      ledgerEntry.date = purchase.date;
      await ledgerEntry.save();
    }

    await purchase.populate("vendor", "name company");
    await purchase.populate("items.product", "name modelNumber hsnCode");
    const changes = toChanges(before, purchase, purchaseFields);
    if (changes.length > 0) {
      await logActivity(req, {
        action: "updated",
        entityType: "Purchase",
        entityId: purchase._id,
        entityLabel: purchase.purchaseNo,
        summary: `Updated purchase ${purchase.purchaseNo}`,
        changes,
      });
    }
    res.json({ success: true, data: purchase, message: "Purchase updated" });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// DELETE purchase (admin only) and reverse its accounting/stock effects
exports.deletePurchase = async (req, res) => {
  try {
    if (req.user?.role !== "admin") {
      return res.status(403).json({ success: false, message: "Only an admin can delete purchases." });
    }
    const purchase = await Purchase.findById(req.params.id);
    if (!purchase) return res.status(404).json({ success: false, message: "Purchase not found" });
    for (const item of purchase.items) {
      if (item.product) await addStockToWarehouse(item.product, -item.qty, item.warehouse);
    }
    const Vendor = require("../models/Vendor");
    const VendorLedger = require("../models/VendorLedger");
    if (purchase.vendor) {
      await Vendor.findByIdAndUpdate(purchase.vendor, {
        $inc: { totalPurchased: -purchase.grandTotal, totalPaid: -(purchase.amountPaid || 0) },
      });
      await VendorLedger.deleteMany({ vendor: purchase.vendor, invoiceNo: purchase.purchaseNo, type: "Purchase" });
    }
    await Purchase.findByIdAndDelete(purchase._id);
    await logActivity(req, {
      action: "deleted",
      entityType: "Purchase",
      entityId: purchase._id,
      entityLabel: purchase.purchaseNo,
      summary: `Deleted purchase ${purchase.purchaseNo}`,
      changes: purchaseFields.map((field) => ({ field, before: purchase[field], after: null })),
      metadata: { stockRemoved: true },
    });
    res.json({ success: true, message: "Purchase deleted successfully" });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
// PUT update sale details
exports.updateSaleDetails = async (req, res) => {
  try {
    const sale = await Sale.findById(req.params.id);
    if (!sale) return res.status(404).json({ success: false, message: "Sale not found" });
    const before = sale.toObject();

    const wasActive = sale.status !== "Cancelled";
    const oldCustomer = sale.customer;
    const oldBilled = wasActive ? sale.grandTotal : 0;
    const oldReceived = wasActive ? sale.amountPaid : 0;
    const itemsWereUpdated = Array.isArray(req.body.items);
    const requestedCancel = req.body.status === "Cancelled";

    if (wasActive && (itemsWereUpdated || requestedCancel)) {
      for (const item of sale.items) {
        await addStockToWarehouse(item.product, item.qty, item.warehouse);
      }
    }

    if (itemsWereUpdated) {
      const enrichedItems = [];
      for (const item of req.body.items) {
        const product = await resolveProduct(item, null);
        const rate = +item.rate;
        const billingRate = item.billingRate !== undefined && item.billingRate !== "" ? (+item.billingRate || 0) : rate;
        const qty = +item.qty;
        const discount = +(item.discount || 0);
        if (!product || qty <= 0 || rate < 0)
          return res.status(400).json({ success: false, message: "Valid product, qty and rate are required." });
        if (!Number.isFinite(discount) || discount < 0 || discount > 100)
          return res.status(400).json({ success: false, message: "Discount must be between 0% and 100%." });

        const gstRate = item.gstRate !== undefined ? +item.gstRate : (product.gstRate || 18);
        const grossAmount = rate * qty;
        const discountAmount = (grossAmount * discount) / 100;
        const itemTotal = grossAmount - discountAmount;
        const billingTotal = billingRate * qty;
        const gstAmt = (Math.max(0, billingTotal - discountAmount) * gstRate) / 100;
        const transportAmount = +item.transportAmount || 0;
        const transportGstRate = +item.transportGstRate || 0;

        enrichedItems.push({
          product: product._id,
          productName: product.name,
          description: String(item.description ?? product.description ?? "").trim(),
          qty,
          rate,
          billingRate,
          billingTotal,
          discount,
          discountAmount,
          total: itemTotal,
          warehouse: item.warehouse || undefined,
          gstRate,
          gstAmount: gstAmt,
          transportAmount,
          transportGstRate,
          transportGstAmount: (transportAmount * transportGstRate) / 100,
          productType: product.productType || "Manufacturing",
        });
      }
      sale.items = enrichedItems;
    }

    const {
      customer,
      customerName,
      saleType,
      paymentMode,
      date,
      isInterState,
      amountPaid,
      notes,
      status,
      invoiceDetails,
      salesEmployee,
    } = req.body;

    if (customer !== undefined) sale.customer = customer || undefined;
    if (customerName !== undefined) sale.customerName = customerName;
    if (saleType) sale.saleType = saleType;
    if (paymentMode) sale.paymentMode = paymentMode;
    if (date) sale.date = new Date(date);
    if (isInterState !== undefined) sale.isInterState = !!isInterState;
    if (amountPaid !== undefined) sale.amountPaid = Math.max(0, +amountPaid || 0);
    if (notes !== undefined) sale.notes = notes;
    if (invoiceDetails !== undefined) sale.invoiceDetails = invoiceDetails;
    if (salesEmployee !== undefined) sale.salesEmployee = salesEmployee || undefined;
    if (status === "Cancelled") sale.status = "Cancelled";
    else if (status) sale.status = "Pending";

    await sale.save();
    await applySaleIncentive(sale);
    await sale.save();

    if (status === "Paid" || sale.amountPaid > sale.grandTotal) {
      sale.amountPaid = sale.grandTotal;
      await sale.save();
    }

    if (sale.status !== "Cancelled" && (itemsWereUpdated || !wasActive)) {
      for (let idx = 0; idx < sale.items.length; idx += 1) {
        const item = sale.items[idx];
        const warehouse = await deductStockFromWarehouses(item.product, item.qty, item.warehouse);
        if (warehouse && !item.warehouse) sale.items[idx].warehouse = warehouse;
      }
      if (sale.items.some((item) => item.warehouse)) await sale.save();
    }

    if (oldCustomer) {
      await Customer.findByIdAndUpdate(oldCustomer, {
        $inc: { totalBilled: -oldBilled, totalReceived: -oldReceived },
      });
    }
    if (sale.customer && sale.status !== "Cancelled") {
      await Customer.findByIdAndUpdate(sale.customer, {
        $inc: { totalBilled: sale.grandTotal, totalReceived: sale.amountPaid },
      });
    }

    await sale.populate("customer", "name phone");
    await sale.populate("soldBy", "name username role");
    await sale.populate("items.product", "name modelNumber hsnCode gstRate");
    const changes = toChanges(before, sale, saleFields);
    if (changes.length > 0) {
      await logActivity(req, {
        action: status === "Cancelled" ? "cancelled" : "updated",
        entityType: "Sale",
        entityId: sale._id,
        entityLabel: sale.invoiceNo,
        summary: `Updated sale ${sale.invoiceNo}`,
        changes,
      });
    }
    res.json({ success: true, data: sale, message: "Sale updated" });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
