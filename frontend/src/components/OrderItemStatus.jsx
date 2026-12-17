import { useState } from "react";
import { Badge, Btn, FormInput, FormSelect, Modal } from "./Shared";
import { salesAPI } from "../services/api";
import "./OrderItemStatus.css";

// Same names and rules as backend/utils/orderItems.js.
const READY = "Ready to Dispatch";
const DISPATCHED = "Dispatched";
const WORK_STATUSES = ["Pending", "Under Manufacture", "Being Imported", "Outsourced", READY];
const COLORS = { Pending: "gray", "Under Manufacture": "yellow", "Being Imported": "purple", Outsourced: "purple", [READY]: "blue", [DISPATCHED]: "green" };

const sentQty = item => +item.dispatchedQty || 0;
const leftQty = item => Math.max(0, (+item.qty || 0) - sentQty(item));
const isLive = order => order.status === "Open";
const statusOf = (order, item) => !leftQty(item) || order.status === "Converted" ? DISPATCHED : item.supplyStatus || (order.readyToDispatch ? READY : "Pending");
const nameOf = item => item.productName || item.product?.name || "Product";
const isoToday = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const dateText = value => new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
const timeText = value => new Date(value).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

// The whole order stays "Under process" until every item has been dispatched.
export function orderProgress(order) {
  const items = order.items || [];
  const open = items.filter(item => statusOf(order, item) !== DISPATCHED);
  const ready = open.filter(item => statusOf(order, item) === READY).length;
  const total = items.length, dispatched = total - open.length;
  const state = total && !open.length ? "dispatched" : open.length && ready === open.length ? "ready" : "process";
  const label = { dispatched: "All dispatched", ready: "Ready to dispatch", process: "Under process" }[state];
  return {
    state, label, total, dispatched, ready, notReady: open.length - ready,
    part: open.filter(sentQty).length,
    sentQty: items.reduce((sum, item) => sum + sentQty(item), 0),
    tracked: items.some(item => item.supplyStatus && item.supplyStatus !== "Pending"),
    color: { dispatched: "green", ready: "blue", process: "yellow" }[state],
    summary: order.status === "Cancelled" ? "Cancelled" : `${label}, ${dispatched} of ${total} items dispatched`,
  };
}

export function ItemStatusBadge({ order, item }) {
  const status = statusOf(order, item);
  return <div style={{ whiteSpace: "nowrap" }}>
    <Badge color={COLORS[status]}>{status}</Badge>
    {sentQty(item) > 0 && leftQty(item) > 0 && <div style={{ fontSize: 11, color: "#6b7392", marginTop: 3 }}>{sentQty(item)} of {item.qty} dispatched</div>}
  </div>;
}

export default function OrderItemStatus({ order, onSaved, onClose }) {
  const [drafts, setDrafts] = useState({}); // only rows the user has touched
  const [bulk, setBulk] = useState("");
  const [expanded, setExpanded] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const live = isLive(order);
  const progress = orderProgress(order);
  const open = order.items.filter(leftQty);

  const draftFor = (item, status) => ({ status, qty: leftQty(item), date: isoToday(), notes: drafts[item._id]?.notes || "" });
  const pick = (item, status) => setDrafts(p => ({ ...p, [item._id]: draftFor(item, status) }));
  const change = (item, key, value) => setDrafts(p => ({ ...p, [item._id]: { ...(p[item._id] || draftFor(item, statusOf(order, item))), [key]: value } }));
  const applyBulk = status => {
    setBulk("");
    if (status) setDrafts(p => Object.fromEntries(open.map(item => [item._id, { ...draftFor(item, status), notes: p[item._id]?.notes || "" }])));
  };
  const pending = open.filter(item => {
    const draft = drafts[item._id];
    return draft && (draft.status !== statusOf(order, item) || draft.notes.trim());
  });
  const close = () => { if (!saving && (!pending.length || window.confirm("Close without saving your item changes?"))) onClose(); };

  const run = async task => {
    setSaving(true); setError("");
    try { const res = await task(); setDrafts({}); onSaved(res.data, res.message); }
    catch (err) { setError(err.message); }
    setSaving(false);
  };
  const save = () => run(() => salesAPI.updateOrderItems(order._id, pending.map(item => {
    const { status, qty, date, notes } = drafts[item._id];
    return status === DISPATCHED ? { item: item._id, status, qty: +qty, date, notes } : { item: item._id, status, notes };
  })));
  const undo = (item, dispatch) => {
    if (pending.length) return setError("Save or clear your other changes before undoing a dispatch.");
    if (window.confirm(`Undo the dispatch of ${dispatch.qty} × ${nameOf(item)}?`)) run(() => salesAPI.undoOrderDispatch(order._id, item._id, dispatch._id));
  };

  return <Modal open wide title={`Item status - ${order.orderNo}`} onClose={close}>
    <div className="ois-head">
      <div><strong>{order.customer?.name || order.customerName || "Walk-in"}</strong><span>{progress.dispatched} of {progress.total} items dispatched</span></div>
      <Badge color={progress.color}>{progress.label}</Badge>
    </div>
    <div className="ois-bar" role="img" aria-label={`${progress.dispatched} of ${progress.total} items dispatched`}><span style={{ width: `${progress.total ? progress.dispatched / progress.total * 100 : 0}%` }} /></div>

    {live && open.length > 1 && <label className="ois-bulk">Set all remaining items to
      <FormSelect value={bulk} onChange={e => applyBulk(e.target.value)}><option value="">Choose status</option>{[...WORK_STATUSES, DISPATCHED].map(s => <option key={s}>{s}</option>)}</FormSelect>
    </label>}

    <ul className="ois-list">{order.items.map((item, index) => {
      const draft = drafts[item._id], left = leftQty(item), status = draft?.status || statusOf(order, item);
      const history = [...(item.statusHistory || [])].reverse();
      return <li key={item._id} className={pending.includes(item) ? "changed" : ""}>
        <div className="ois-row">
          <div className="ois-name"><strong>{index + 1}. {nameOf(item)}</strong>
            <span>{[item.product?.modelNumber, `Qty ${item.qty}`, sentQty(item) > 0 && left > 0 && `${sentQty(item)} dispatched, ${left} left`].filter(Boolean).join(" | ")}</span>
            {history[0]?.notes && <span>Last note: {history[0].notes}</span>}
            {(history.length > 0 || item.dispatches?.length > 0) && <button type="button" className="ois-link" aria-expanded={expanded === item._id} onClick={() => setExpanded(expanded === item._id ? null : item._id)}>{expanded === item._id ? "Hide history" : "History"}</button>}
          </div>
          {live && left > 0 ? <div className="ois-fields">
            <label>Status<FormSelect value={status} onChange={e => pick(item, e.target.value)}>{[...WORK_STATUSES, DISPATCHED].map(s => <option key={s}>{s}</option>)}</FormSelect></label>
            {draft?.status === DISPATCHED && <>
              <label>Qty sent now<FormInput type="number" min={1} max={left} value={draft.qty} onChange={e => change(item, "qty", e.target.value)} /></label>
              <label>Dispatch date<FormInput type="date" max={isoToday()} value={draft.date} onChange={e => change(item, "date", e.target.value)} /></label>
            </>}
            <label className="ois-note">Note<FormInput value={draft?.notes || ""} onChange={e => change(item, "notes", e.target.value)} placeholder={status === DISPATCHED ? "Vehicle, transporter or LR no." : "Supplier, expected date or other detail"} /></label>
          </div> : <ItemStatusBadge order={order} item={item} />}
        </div>
        {expanded === item._id && <div className="ois-history">
          {item.dispatches?.length > 0 && <><h4>Dispatches</h4>{item.dispatches.map(d => <p key={d._id}><strong>{d.qty} sent</strong> on {dateText(d.date)} by {d.byName}{d.notes ? `. ${d.notes}` : ""} {live && <button type="button" className="ois-link" disabled={saving} onClick={() => undo(item, d)}>Undo</button>}</p>)}</>}
          {history.length > 0 && <><h4>All changes</h4>{history.map(h => <p key={h._id}><strong>{h.status}</strong>{h.qty ? ` (qty ${h.qty})` : ""}, {timeText(h.at)} by {h.byName}{h.notes ? `. ${h.notes}` : ""}</p>)}</>}
        </div>}
      </li>;
    })}</ul>

    {error && <div className="ois-error" role="alert">{error}</div>}
    <div className="ois-foot">
      <span>Stock is reduced when the order is converted to a sale.</span>
      <Btn color="cancel" disabled={saving} onClick={close}>Close</Btn>
      {live && <Btn color="teal" disabled={saving || !pending.length} onClick={save}>{saving ? "Saving..." : pending.length ? `Save ${pending.length} change${pending.length > 1 ? "s" : ""}` : "Save changes"}</Btn>}
    </div>
  </Modal>;
}
