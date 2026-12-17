// Tracks each order line from pending to dispatched, including part quantities.
// `supplyStatus` describes the quantity still to be dispatched; it is "Dispatched" once nothing remains.
const READY = "Ready to Dispatch";
const DISPATCHED = "Dispatched";
const WORK_STATUSES = ["Pending", "Under Manufacture", "Being Imported", "Outsourced", READY];
const ITEM_STATUSES = [...WORK_STATUSES, DISPATCHED];

const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
const nameOf = item => item.productName || "Item";
const remainingQty = item => Math.max(0, (+item.qty || 0) - (+item.dispatchedQty || 0));

// Orders saved before item tracking have no item status; the whole-order ready flag speaks for them.
function itemStatus(order, item) {
  if (item.supplyStatus) return item.supplyStatus;
  return order.readyToDispatch ? READY : "Pending";
}

function record(item, status, by, extra = {}) {
  item.statusHistory.push({ status, at: new Date(), by: by?._id, byName: by?.name || by?.username || "Staff", ...extra });
}

// Writes down the status older orders only implied, so it survives once one item changes.
function materialize(order) {
  order.items.forEach(item => { if (!item.supplyStatus) item.supplyStatus = itemStatus(order, item); });
}

function setStatus(item, status, by, notes) {
  if (!WORK_STATUSES.includes(status)) fail("Choose a valid item status.");
  if (!remainingQty(item)) fail(`${nameOf(item)} is fully dispatched. Undo a dispatch before changing its status.`);
  if (item.supplyStatus === status && !notes) return false;
  item.supplyStatus = status;
  record(item, status, by, { qty: remainingQty(item), notes });
  return true;
}

function dispatchItem(item, { qty, date, notes, sale }, by) {
  const remaining = remainingQty(item);
  const amount = qty === undefined || qty === "" ? remaining : +qty;
  if (!remaining) fail(`${nameOf(item)} is already fully dispatched.`);
  if (!Number.isFinite(amount) || amount <= 0 || amount > remaining) fail(`${nameOf(item)}: dispatch quantity must be between 1 and ${remaining}.`);
  const when = date ? new Date(date) : new Date();
  if (Number.isNaN(when.getTime())) fail("Enter a valid dispatch date.");
  if (when.getTime() > Date.now() + 86400000) fail("Dispatch date cannot be in the future.");
  const statusBefore = item.supplyStatus;
  item.dispatches.push({ qty: amount, date: when, notes, sale, statusBefore, byName: by?.name || by?.username || "Staff" });
  item.dispatchedQty = (+item.dispatchedQty || 0) + amount;
  if (!remainingQty(item)) item.supplyStatus = DISPATCHED;
  record(item, DISPATCHED, by, { qty: amount, notes });
}

// Takes back a dispatch entered by mistake. The history keeps both the dispatch and its reversal.
function undoDispatch(item, dispatch, by, notes) {
  const wasComplete = !remainingQty(item);
  item.dispatchedQty = Math.max(0, (+item.dispatchedQty || 0) - dispatch.qty);
  if (wasComplete) item.supplyStatus = WORK_STATUSES.includes(dispatch.statusBefore) ? dispatch.statusBefore : "Pending";
  record(item, item.supplyStatus, by, { qty: dispatch.qty, notes: notes || "Dispatch entry undone" });
  item.dispatches.pull(dispatch._id);
}

// The order is ready when everything still to be dispatched is ready.
function syncReady(order, by) {
  const open = order.items.filter(remainingQty);
  const ready = open.length > 0 && open.every(item => itemStatus(order, item) === READY);
  if (ready === !!order.readyToDispatch) return;
  order.readyToDispatch = ready;
  order.readyAt = ready ? new Date() : undefined;
  order.readyByName = ready ? (by?.name || by?.username || "Staff") : undefined;
}

// Editing an order rebuilds its lines from the form. This carries tracking over to the matching line
// and refuses edits that would erase something already dispatched.
function carryTracking(order, requested, built, by) {
  const previous = [...order.items];
  const used = new Set();
  const sentIds = requested.some(row => row._id);
  const result = built.map((row, index) => {
    const match = previous.find(item => !used.has(item) && (sentIds
      ? String(item._id) === String(requested[index]._id)
      : String(item.product) === String(row.product)));
    if (!match) return row;
    used.add(match);
    const done = +match.dispatchedQty || 0;
    if (String(match.product) !== String(row.product)) {
      if (done) fail(`${nameOf(match)} has dispatched quantity, so its product cannot be changed.`);
      return row;
    }
    if (row.qty < done) fail(`${nameOf(match)}: ${done} already dispatched, so the quantity cannot be less than ${done}.`);
    const { _id, supplyStatus, dispatchedQty, dispatches, statusHistory } = match.toObject();
    let status = supplyStatus;
    if (done && row.qty === done) status = DISPATCHED;
    else if (status === DISPATCHED) status = "Pending"; // quantity was increased after full dispatch
    const history = [...(statusHistory || [])];
    if (status !== supplyStatus) history.push({ status, qty: row.qty - done, at: new Date(), by: by?._id, byName: by?.name || by?.username || "Staff", notes: `Quantity changed from ${match.qty} to ${row.qty}` });
    return { ...row, _id, supplyStatus: status, dispatchedQty, dispatches, statusHistory: history };
  });
  const lost = previous.find(item => !used.has(item) && +item.dispatchedQty > 0);
  if (lost) fail(`${nameOf(lost)} has dispatched quantity, so it cannot be removed from the order.`);
  return result;
}

module.exports = { READY, DISPATCHED, WORK_STATUSES, ITEM_STATUSES, remainingQty, itemStatus, materialize, setStatus, dispatchItem, undoDispatch, syncReady, carryTracking };
