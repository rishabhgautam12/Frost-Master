const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Order = require("../models/Order");
const { READY, DISPATCHED, materialize, setStatus, dispatchItem, undoDispatch, syncReady, carryTracking, itemStatus } = require("../utils/orderItems");

const by = { name: "Tester" };
const line = (productName, qty, extra = {}) => ({ product: new mongoose.Types.ObjectId(), productName, qty, rate: 100, total: 100 * qty, ...extra });
const edited = order => order.items.map(i => ({ _id: String(i._id), product: i.product, productName: i.productName, qty: i.qty, rate: i.rate, total: i.total }));
const rebuilt = rows => rows.map(({ _id, ...row }) => row);

test("older orders keep their ready flag meaning without stored item statuses", () => {
  const ready = new Order({ readyToDispatch: true, items: [line("A", 1), line("B", 2)] });
  assert.equal(ready.items[0].supplyStatus, undefined);
  assert.equal(itemStatus(ready, ready.items[0]), READY);
  materialize(ready);
  setStatus(ready.items[1], "Under Manufacture", by);
  syncReady(ready, by);
  assert.equal(ready.items[0].supplyStatus, READY);
  assert.equal(ready.readyToDispatch, false);
});

test("part dispatches add up, can be undone, and leave a full history", () => {
  const order = new Order({ items: [line("Freezer", 12), line("Oven", 1)] });
  materialize(order);
  const [freezer, oven] = order.items;
  setStatus(freezer, "Outsourced", by, "Vendor X");
  dispatchItem(freezer, { qty: 5 }, by);
  assert.equal(freezer.supplyStatus, "Outsourced");
  for (const qty of [0, -1, 8, "x"]) assert.throws(() => dispatchItem(freezer, { qty }, by), /between 1 and 7/);
  dispatchItem(freezer, {}, by);
  assert.equal(freezer.dispatchedQty, 12);
  assert.equal(freezer.supplyStatus, DISPATCHED);
  assert.throws(() => setStatus(freezer, "Pending", by), /fully dispatched/);
  assert.equal(order.readyToDispatch, false);
  setStatus(oven, READY, by); syncReady(order, by);
  assert.equal(order.readyToDispatch, true); // all that remains is ready
  undoDispatch(freezer, freezer.dispatches[1], by); syncReady(order, by);
  assert.equal(freezer.dispatchedQty, 5);
  assert.equal(freezer.supplyStatus, "Outsourced");
  assert.equal(order.readyToDispatch, false);
  assert.equal(freezer.statusHistory.length, 4);
  assert.equal(order.validateSync(), undefined);
});

test("editing an order keeps tracking and protects dispatched quantity", () => {
  const order = new Order({ items: [line("A", 4), line("B", 1), line("C", 1)] });
  materialize(order); dispatchItem(order.items[0], { qty: 2 }, by); setStatus(order.items[1], "Being Imported", by);
  const ids = order.items.map(i => String(i._id)), apply = rows => carryTracking(order, rows, rebuilt(rows), by);
  const rows = edited(order);
  const same = apply([rows[2], rows[0], rows[1]]); // order of lines does not matter
  assert.deepEqual(same.map(i => String(i._id)), [ids[2], ids[0], ids[1]]);
  assert.equal(same[1].dispatchedQty, 2); assert.equal(same[1].dispatches.length, 1); assert.equal(same[2].supplyStatus, "Being Imported");
  assert.throws(() => apply(rows.slice(1)), /cannot be removed/);
  assert.throws(() => apply([{ ...rows[0], qty: 1 }, rows[1]]), /already dispatched/);
  assert.throws(() => apply([{ ...rows[0], product: new mongoose.Types.ObjectId() }, rows[1]]), /cannot be changed/);
  assert.equal(apply([{ ...rows[0], qty: 2 }])[0].supplyStatus, DISPATCHED);
  assert.equal(apply([...rows, { product: new mongoose.Types.ObjectId(), productName: "D", qty: 1 }])[3].supplyStatus, undefined);
  const withoutIds = rows.map(({ _id, ...row }) => row); // a browser still running the old page
  assert.equal(carryTracking(order, withoutIds, withoutIds, by)[0].dispatchedQty, 2);
  order.items = same; assert.equal(order.validateSync(), undefined);
  assert.equal(String(order.items[1]._id), ids[0]);
});
