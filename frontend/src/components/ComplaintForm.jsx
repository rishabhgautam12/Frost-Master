import { useEffect, useState } from "react";
import { Btn, Modal, FormGroup, FormInput, FormSection, FormSelect } from "./Shared";
import { complaintAPI } from "../services/api";

export const CATEGORIES = ["Not Working", "Cooling Issue", "Damaged in Transit", "Body / Finish Defect", "Wrong Item", "Missing Parts", "Installation", "Other"];
export const PRIORITIES = ["Low", "Medium", "High", "Urgent"];
const now = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const day = value => value ? new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "";
const MODES = [["Order", "Customer order"], ["Purchase", "Purchase from vendor"], ["External", "No order in CRM"]];

const blank = () => ({
  item: "", affectedQty: 1, category: "", priority: "Medium", complaint: "",
  partyName: "", productName: "", phone: "", email: "", address: "", modelNumber: "", serialNumber: "",
  source: "Phone", externalComplaintNo: "", emailReference: "", receivedAt: now(), assignedEmployee: "", dueDate: "",
});

// Registers a complaint: pick the order, pick the item, describe the problem, assign someone.
export default function ComplaintForm({ employees, initialSearch = "", onClose, onCreated }) {
  const [mode, setMode] = useState("Order");
  const [form, setForm] = useState(blank);
  const [search, setSearch] = useState(initialSearch);
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [record, setRecord] = useState(null);
  const [purchaseNo, setPurchaseNo] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const set = (key, value) => setForm(p => ({ ...p, [key]: value }));

  const choose = next => {
    setRecord(next);
    setForm(p => ({
      ...p, affectedQty: 1, item: next?.items.length === 1 ? next.items[0]._id : "",
      phone: next?.phone || "", email: next?.email || "", address: next?.address || "",
      modelNumber: next?.items.length === 1 ? next.items[0].modelNumber : "",
    }));
  };

  // Search as the user types; an answer that arrives late for an older search is ignored.
  useEffect(() => {
    if (mode !== "Order" || record) return;
    let current = true;
    setSearching(true);
    const timer = setTimeout(() => {
      complaintAPI.searchReferences(search.trim())
        .then(r => {
          if (!current) return;
          setResults(r.data || []); setError("");
          const exact = (r.data || []).find(x => initialSearch && search === initialSearch && [x.orderNo, x.invoiceNo].includes(initialSearch));
          if (exact) choose(exact);
        })
        .catch(e => current && setError(e.message))
        .finally(() => current && setSearching(false));
    }, 300);
    return () => { current = false; clearTimeout(timer); };
  }, [mode, search, record, initialSearch]);

  const changeMode = next => { setMode(next); choose(null); setSearch(""); setError(""); };
  const findPurchase = async () => {
    setError(""); setSearching(true);
    try {
      const r = await complaintAPI.lookupInvoice({ type: "Purchase", invoice: purchaseNo });
      choose({ ...r.data, referenceType: "Purchase" });
    } catch (e) { setError(e.message); }
    setSearching(false);
  };
  const selected = record?.items.find(i => i._id === form.item);

  const submit = async e => {
    e.preventDefault(); setError("");
    if (mode !== "External" && !record) return setError(mode === "Order" ? "Select the order this complaint is about." : "Find the purchase this complaint is about.");
    if (mode !== "External" && !form.item) return setError("Select the item the complaint is about.");
    setSaving(true);
    try {
      const r = await complaintAPI.create({
        ...form, referenceType: record?.referenceType || "External", referenceId: record?.referenceId,
        item: form.item || undefined, affectedQty: record ? +form.affectedQty : undefined,
        receivedAt: form.receivedAt ? new Date(form.receivedAt).toISOString() : undefined,
        assignedEmployee: form.assignedEmployee || undefined, dueDate: form.dueDate || undefined,
      });
      onCreated(r.data);
    } catch (err) { setError(err.message); setSaving(false); }
  };

  const input = (label, key, props = {}) => <FormGroup label={label}><FormInput value={form[key]} onChange={e => set(key, e.target.value)} {...props} /></FormGroup>;

  return <Modal className="svc-modal svc-modal-create" open wide onClose={() => !saving && onClose()} title="Register a complaint">
    <form onSubmit={submit} className="svc-form">
      <FormSection title="1. Order and item" columns="minmax(0,1fr)">
        <div className="svc-modes" role="group" aria-label="What is the complaint about">
          {MODES.map(([value, label]) => <button key={value} type="button" aria-pressed={mode === value} onClick={() => changeMode(value)}>{label}</button>)}
        </div>

        {mode === "Order" && !record && <>
          <FormInput aria-label="Search orders" autoFocus value={search} onChange={e => setSearch(e.target.value)} placeholder="Order no., invoice no., customer name or phone" />
          <div className="svc-results" aria-busy={searching}>
            {results.map(r => <button key={r.referenceId} type="button" onClick={() => choose(r)}>
              <span><strong>{r.orderNo || r.invoiceNo}</strong>{r.orderNo && r.invoiceNo && <small>{r.invoiceNo}</small>}<small>{day(r.date)}{r.cancelled ? ", cancelled" : ""}</small></span>
              <span><strong>{r.partyName}</strong><small>{r.items.map(i => i.productName).join(", ")}</small></span>
              {r.openTickets.length > 0 && <em>{r.openTickets.length} open</em>}
            </button>)}
            {!results.length && <p>{searching ? "Searching..." : "No matching order. Check the number, or choose “No order in CRM”."}</p>}
          </div>
        </>}

        {mode === "Purchase" && !record && <div className="svc-find">
          <FormInput aria-label="Purchase number" value={purchaseNo} onChange={e => setPurchaseNo(e.target.value)} onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); findPurchase(); } }} placeholder="Purchase no. or vendor invoice no." />
          <Btn color="blue" disabled={searching || !purchaseNo.trim()} onClick={findPurchase}>{searching ? "Finding..." : "Find purchase"}</Btn>
        </div>}

        {record && <>
          <div className="svc-chosen"><div><strong>{[record.orderNo, record.invoiceNo].filter(Boolean).join(" / ")}</strong><span>{record.partyName}, {day(record.date)}</span></div><button type="button" className="svc-link" onClick={() => { setSearch(""); choose(null); }}>Change</button></div>
          {record.openTickets?.length > 0 && <div className="svc-caution">Already open on this order: {record.openTickets.map(t => `${t.complaintNo} (${t.productName})`).join(", ")}. Add an update there if it is the same problem.</div>}
          <fieldset className="svc-items"><legend>Which item has the problem?</legend>
            {record.items.map(item => <label key={item._id} className={form.item === item._id ? "selected" : ""}>
              <input type="radio" name="item" checked={form.item === item._id} onChange={() => setForm(p => ({ ...p, item: item._id, affectedQty: 1, modelNumber: item.modelNumber || "" }))} />
              <span><strong>{item.productName}</strong><small>{[item.modelNumber && `Model ${item.modelNumber}`, `Qty ${item.qty}`].filter(Boolean).join(", ")}</small></span>
            </label>)}
          </fieldset>
          {selected?.qty > 1 && <div style={{ maxWidth: 220 }}>{input(`Units affected (of ${selected.qty})`, "affectedQty", { type: "number", min: 1, max: selected.qty, required: true })}</div>}
        </>}

        {mode === "External" && <div className="svc-form-grid">{input("Customer name *", "partyName", { required: true })}{input("Product *", "productName", { required: true })}</div>}
      </FormSection>

      <FormSection title="2. Problem">
        <FormGroup label="Complaint type *"><FormSelect required value={form.category} onChange={e => set("category", e.target.value)}><option value="">Select type</option>{CATEGORIES.map(c => <option key={c}>{c}</option>)}</FormSelect></FormGroup>
        <FormGroup label="Priority"><FormSelect value={form.priority} onChange={e => set("priority", e.target.value)}>{PRIORITIES.map(p => <option key={p}>{p}</option>)}</FormSelect></FormGroup>
        <FormGroup full label="What is the complaint? *"><textarea required rows={3} value={form.complaint} onChange={e => set("complaint", e.target.value)} /></FormGroup>
      </FormSection>

      <FormSection title="3. Assignment" description="You can also assign someone later.">
        <FormGroup label="Assign to"><FormSelect value={form.assignedEmployee} onChange={e => set("assignedEmployee", e.target.value)}><option value="">Assign later</option>{employees.map(e => <option key={e._id} value={e._id}>{e.name}{e.role ? ` (${e.role})` : ""}</option>)}</FormSelect></FormGroup>
        {input("Target date to resolve", "dueDate", { type: "date", min: form.receivedAt.slice(0, 10) })}
      </FormSection>

      <FormSection title="4. Contact and source" last>
        {input("Phone", "phone", { type: "tel" })}
        {input("Email", "email", { type: "email" })}
        {input("Model number", "modelNumber")}
        {input("Serial number", "serialNumber")}
        <FormGroup label="Received through"><FormSelect value={form.source} onChange={e => set("source", e.target.value)}>{["Phone", "Email", "Walk-in", "Other"].map(s => <option key={s}>{s}</option>)}</FormSelect></FormGroup>
        {input("Received on", "receivedAt", { type: "datetime-local", max: now() })}
        {input("Customer's complaint no.", "externalComplaintNo")}
        {form.source === "Email" && input("Email subject", "emailReference")}
        <FormGroup full label="Service address"><textarea rows={2} value={form.address} onChange={e => set("address", e.target.value)} /></FormGroup>
      </FormSection>

      {error && <div className="svc-error" role="alert">{error}</div>}
      <div className="svc-form-footer"><button type="button" disabled={saving} onClick={onClose}>Cancel</button><button type="submit" disabled={saving}>{saving ? "Saving..." : "Register complaint"}</button></div>
    </form>
  </Modal>;
}

// Fixes ticket details. The service history itself is never edited.
export function ComplaintEdit({ ticket, onClose, onSaved }) {
  const [form, setForm] = useState(() => ({
    priority: ticket.priority, category: ticket.category || "Other", dueDate: ticket.dueDate?.slice(0, 10) || "",
    phone: ticket.phone || "", email: ticket.email || "", modelNumber: ticket.modelNumber || "", serialNumber: ticket.serialNumber || "", address: ticket.address || "",
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const bind = key => ({ value: form[key], onChange: e => setForm(p => ({ ...p, [key]: e.target.value })) });
  const submit = async e => {
    e.preventDefault(); setError(""); setSaving(true);
    try { const r = await complaintAPI.update(ticket._id, form); onSaved(r.data); }
    catch (err) { setError(err.message); setSaving(false); }
  };
  return <Modal className="svc-modal svc-modal-action" open wide onClose={() => !saving && onClose()} title={`Edit details - ${ticket.complaintNo}`}>
    <form onSubmit={submit} className="svc-form">
      <div className="svc-form-grid">
        <FormGroup label="Complaint type"><FormSelect {...bind("category")}>{CATEGORIES.map(c => <option key={c}>{c}</option>)}</FormSelect></FormGroup>
        <FormGroup label="Priority"><FormSelect {...bind("priority")}>{PRIORITIES.map(p => <option key={p}>{p}</option>)}</FormSelect></FormGroup>
        <FormGroup label="Target date to resolve"><FormInput type="date" {...bind("dueDate")} /></FormGroup>
        <FormGroup label="Phone"><FormInput type="tel" {...bind("phone")} /></FormGroup>
        <FormGroup label="Email"><FormInput type="email" {...bind("email")} /></FormGroup>
        <FormGroup label="Model number"><FormInput {...bind("modelNumber")} /></FormGroup>
        <FormGroup label="Serial number"><FormInput {...bind("serialNumber")} /></FormGroup>
      </div>
      <FormGroup label="Service address"><textarea rows={2} {...bind("address")} /></FormGroup>
      {error && <div className="svc-error" role="alert">{error}</div>}
      <div className="svc-form-footer"><button type="button" disabled={saving} onClick={onClose}>Cancel</button><button type="submit" disabled={saving}>{saving ? "Saving..." : "Save changes"}</button></div>
    </form>
  </Modal>;
}
