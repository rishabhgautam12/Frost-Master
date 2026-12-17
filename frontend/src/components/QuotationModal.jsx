import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Badge, Btn, Modal, formatRoundOff } from "./Shared";
// Inlined as a data URI so the same markup works on screen, in print and as an image.
import logo from "../assets/frost-master-logo.webp?inline";

const COMPANY = {
  name: "FROST MASTER PRIVATE LIMITED",
  address: "Plot No. B-307/A, Kh. No. 16/5, Ground Floor, Block-B, Rajeev Nagar, New\u00a0Delhi\u00a0-\u00a0110086, Delhi, India",
  phone: "+91 99991 82411, +91 95401 82411",
  email: "support@frostmaster.in",
  website: "www.frostmaster.in",
  gstin: "07AAECF4100D1ZC",
  cin: "U52520DL2021PTC375927",
  stateCode: "07",
};

const amount = value => (+value || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rupees = value => `₹${amount(value)}`;
const longDate = value => value ? new Date(value).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "-";

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

// Indian numbering: crore, lakh, thousand, hundred.
function numberToWords(n) {
  for (const [size, label] of [[1e7, "Crore"], [1e5, "Lakh"], [1e3, "Thousand"], [100, "Hundred"]]) {
    if (n >= size) return `${numberToWords(Math.floor(n / size))} ${label} ${numberToWords(n % size)}`.trim();
  }
  return (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]} ${ONES[n % 10]}`).trim();
}

function amountInWords(value) {
  const totalPaise = Math.round((+value || 0) * 100);
  const paise = totalPaise % 100;
  return `Rupees ${numberToWords(Math.floor(totalPaise / 100)) || "Zero"}${paise ? ` and ${numberToWords(paise)} Paise` : ""} Only`;
}

// Notes are often typed as one paragraph: "Intro 1. First 2. Second". Split only on
// numbers that run 1, 2, 3… so figures inside a sentence are left alone.
function parseTerms(notes) {
  const text = String(notes || "").trim();
  const marks = [];
  let from = 0;
  for (let n = 1; ; n++) {
    const match = new RegExp(`(^|\\s)${n}[.)]\\s*(?=\\D)`).exec(text.slice(from));
    if (!match) break;
    marks.push({ start: from + match.index, end: from + match.index + match[0].length });
    from = marks[marks.length - 1].end;
  }
  if (marks.length < 2) return { intro: text, terms: [] };
  return {
    intro: text.slice(0, marks[0].start).trim(),
    terms: marks.map((mark, i) => text.slice(mark.end, marks[i + 1]?.start).trim()),
  };
}

// The tax split follows the quotation's inter-state setting. If that disagrees with the
// delivery state, the split is unknown, so the document shows one combined GST line.
function taxInfo(record) {
  const { shipTo = {}, billTo = {} } = record.invoiceDetails || {};
  const code = [shipTo.stateCode, shipTo.gstin?.slice(0, 2), billTo.stateCode, billTo.gstin?.slice(0, 2), record.customer?.gstin?.slice(0, 2)]
    .map(value => String(value || "").trim()).find(value => /^\d{1,2}$/.test(value))?.padStart(2, "0");
  const mismatch = !!code && (code !== COMPANY.stateCode) !== !!record.isInterState;
  const gst = +record.totalGST || 0;
  if (!gst) return { mismatch: false, lines: [] };
  // Name the percentage only when one rate explains the whole tax amount.
  const rates = new Set((record.items || []).flatMap(item => [+item.gstRate || 0, ...(+item.transportAmount ? [+item.transportGstRate || 0] : [])]));
  const [rate] = rates;
  const taxable = (+record.subtotal || 0) - (+record.totalDiscount || 0) + (+record.transportTotal || 0);
  const uniform = rates.size === 1 && Math.abs(taxable * rate / 100 - gst) < 1;
  const label = (name, share) => uniform ? `${name} @ ${rate * share}%` : name;
  if (mismatch) return { mismatch, lines: [[label("GST", 1), gst]] };
  return { mismatch, lines: record.isInterState ? [[label("IGST", 1), gst]] : [[label("CGST", 0.5), gst / 2], [label("SGST", 0.5), gst / 2]] };
}

const css = `
.fmq, .fmq * { box-sizing: border-box; margin: 0; padding: 0; }
.fmq { width: 794px; padding: 40px 44px; background: #fff; color: #1f2328; font: 400 12px/1.5 "Segoe UI", Arial, Helvetica, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.fmq table { width: 100%; border-collapse: collapse; }
.fmq .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 32px; padding-bottom: 16px; border-bottom: 2px solid #b01c1c; }
.fmq .head img { display: block; width: 250px; height: auto; }
.fmq .company { text-align: right; font-size: 11px; color: #4b5158; max-width: 380px; }
.fmq .company b { display: block; font-size: 14px; color: #111; margin-bottom: 3px; }
.fmq .title { display: flex; justify-content: space-between; align-items: flex-start; gap: 32px; padding: 20px 0 18px; }
.fmq h1 { font-size: 25px; line-height: 1.2; font-weight: 600; color: #111; }
.fmq .meta { width: auto; }
.fmq .meta td { padding: 1px 0 1px 20px; vertical-align: top; }
.fmq .meta td:first-child { color: #656c74; }
.fmq .meta td:last-child { font-weight: 600; text-align: right; max-width: 260px; }
.fmq .parties { display: flex; background: #f6f7f8; border: 1px solid #d3d7dc; margin-bottom: 20px; break-inside: avoid; }
.fmq .party { flex: 1 1 0; min-width: 0; padding: 12px 14px; overflow-wrap: anywhere; }
.fmq .party + .party { border-left: 1px solid #d3d7dc; }
.fmq .label { font-size: 11px; font-weight: 600; color: #656c74; margin-bottom: 4px; }
.fmq .party .name { font-size: 14px; font-weight: 600; color: #111; }
.fmq .pre { white-space: pre-line; }
.fmq .items thead { display: table-header-group; }
.fmq .items th { background: #24292f; color: #fff; font-size: 11px; font-weight: 600; text-align: left; padding: 8px; white-space: nowrap; }
.fmq .items td { padding: 10px 8px; vertical-align: top; border-bottom: 1px solid #d3d7dc; }
.fmq .items tr { break-inside: avoid; }
.fmq .items .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.fmq .items .product { width: 100%; overflow-wrap: anywhere; }
.fmq .items .product b { font-size: 13px; font-weight: 600; color: #111; }
.fmq .items .product div { color: #4b5158; font-size: 11px; margin-top: 2px; }
.fmq .totals { display: flex; justify-content: space-between; gap: 36px; padding-top: 14px; break-inside: avoid; }
.fmq .words { flex: 1; padding-top: 4px; }
.fmq .words p { font-weight: 600; }
.fmq .sum { width: 300px; flex: none; }
.fmq .sum td { padding: 4px 8px; }
.fmq .sum td:last-child { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.fmq .sum .grand td { background: #24292f; color: #fff; padding: 9px 8px; font-size: 15px; font-weight: 700; }
.fmq .lead { font-weight: 600; color: #1f2328; }
.fmq .terms { margin-top: 24px; }
.fmq h2 { font-size: 13px; font-weight: 600; color: #111; padding-bottom: 5px; margin-bottom: 8px; border-bottom: 1px solid #d3d7dc; break-after: avoid; }
.fmq .terms p, .fmq .terms li { font-size: 11px; color: #33383e; }
.fmq .terms ol { list-style: decimal; padding-left: 18px; margin-top: 4px; }
.fmq .terms li { padding: 0 0 3px 3px; break-inside: avoid; }
.fmq .sign { display: flex; justify-content: space-between; gap: 60px; margin-top: 24px; break-inside: avoid; }
.fmq .sign > div { width: 270px; }
.fmq .sign .line { margin-top: 48px; padding-top: 5px; border-top: 1px solid #656c74; font-size: 11px; color: #4b5158; }
.fmq .foot { margin-top: 16px; padding-top: 8px; border-top: 1px solid #d3d7dc; font-size: 10px; color: #656c74; text-align: center; break-inside: avoid; }
`;

const printCss = number => `
@page { size: A4; margin: 12mm 12mm 16mm;
  @bottom-left { content: ${JSON.stringify(String(number || ""))}; font: 9px Arial, sans-serif; color: #656c74; }
  @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 9px Arial, sans-serif; color: #656c74; } }
body { margin: 0; }
.fmq { width: 100%; padding: 0; zoom: 0.88; }
`;

// "Payment Terms: 100% advance" reads faster with its lead-in emphasised.
function Labelled({ text }) {
  const match = /^([^:.]{2,32}?)\s*:\s*(\S[\s\S]*)$/.exec(text);
  return match ? <><span className="lead">{match[1]}:</span> {match[2]}</> : text;
}

function Party({ label, party, phone }) {
  const state = [party.stateName, party.stateCode && `(Code: ${party.stateCode})`].filter(Boolean).join(" ");
  return <div className="party">
    <div className="label">{label}</div>
    <div className="name">{party.name}</div>
    {party.address && <div className="pre">{party.address}</div>}
    {state && <div>State: {state}</div>}
    {party.gstin && <div>GSTIN: {party.gstin}</div>}
    {phone && <div>Phone: {phone}</div>}
  </div>;
}

function QuotationDocument({ record, docRef }) {
  const details = record.invoiceDetails || {};
  const items = record.items || [];
  const customer = record.customer || {};
  const branded = record.saleType === "GST Invoice";
  const base = { name: customer.name || record.customerName || "Customer" };
  const filled = party => Object.fromEntries(Object.entries(party || {}).filter(([, value]) => value));
  const billTo = { ...base, address: customer.address || customer.city, gstin: customer.gstin, ...filled(details.billTo) };
  // With no separate delivery address, goods ship to the billing address.
  const shipTo = details.shipTo?.address ? { ...base, ...filled(details.shipTo) } : { ...billTo, ...filled(details.shipTo) };
  const hsnOf = item => item.hsnCode || item.product?.hsnCode;
  const hasHsn = items.some(hsnOf);
  const hasDiscount = items.some(item => +item.discountAmount);
  const { intro, terms } = parseTerms(record.notes);
  const salesPerson = record.salesEmployee?.name || record.salesEmployeeName;
  const meta = [
    ["Quotation No.", record.quotationNo], ["Date", longDate(record.date)], ["Sales Contact", salesPerson],
    ["Destination", details.destination], ["Dispatch Through", details.dispatchedThrough],
  ].filter(([, value]) => value);
  const sums = [
    ["Subtotal", rupees(record.subtotal)],
    ...(+record.totalDiscount ? [["Less: Discount", `-${rupees(record.totalDiscount)}`]] : []),
    ...(+record.transportTotal ? [["Transportation", rupees(record.transportTotal)]] : []),
    ...taxInfo(record).lines.map(([label, value]) => [label, rupees(value)]),
    ...(+record.roundOff ? [["Round Off", formatRoundOff(record.roundOff)]] : []),
  ];

  return <div className="fmq" ref={docRef}>
    <style>{css}</style>
    {branded && <div className="head">
      <img src={logo} alt="Frost Master" />
      <div className="company">
        <b>{COMPANY.name}</b>
        <div>{COMPANY.address}</div>
        <div>{COMPANY.phone}</div>
        <div>{COMPANY.email} | {COMPANY.website}</div>
        <div>GSTIN: {COMPANY.gstin} | CIN: {COMPANY.cin}</div>
      </div>
    </div>}
    <div className="title">
      <h1>Quotation</h1>
      <table className="meta"><tbody>{meta.map(([label, value]) => <tr key={label}><td>{label}</td><td>{value}</td></tr>)}</tbody></table>
    </div>
    <div className="parties">
      <Party label="Bill To" party={billTo} phone={customer.phone} />
      <Party label="Ship To" party={shipTo} />
    </div>
    <table className="items">
      <thead><tr><th>No.</th><th>Description</th>{hasHsn && <th>HSN</th>}<th className="num">Qty</th><th className="num">Rate (₹)</th>{hasDiscount && <th className="num">Disc.</th>}<th className="num">GST</th><th className="num">Amount (₹)</th></tr></thead>
      <tbody>{items.map((item, i) => <tr key={item._id || i}>
        <td>{i + 1}</td>
        <td className="product">
          <b>{item.productName || item.product?.name || "Product"}</b>
          {item.product?.modelNumber && <div>Model: {item.product.modelNumber}</div>}
          {String(item.description || "").split("\n").map(line => line.trim().replace(/,$/, "")).filter(Boolean).map((line, j) => <div key={j}><Labelled text={line} /></div>)}
        </td>
        {hasHsn && <td>{hsnOf(item) || "-"}</td>}
        <td className="num">{item.qty}</td>
        <td className="num">{amount(item.rate)}</td>
        {hasDiscount && <td className="num">{+item.discount || 0}%</td>}
        <td className="num">{+item.gstRate || 0}%</td>
        <td className="num">{amount(item.total)}</td>
      </tr>)}</tbody>
    </table>
    <div className="totals">
      <div className="words"><div className="label">Amount in Words</div><p>{amountInWords(record.grandTotal)}</p></div>
      <table className="sum"><tbody>
        {sums.map(([label, value]) => <tr key={label}><td>{label}</td><td>{value}</td></tr>)}
        <tr className="grand"><td>Grand Total</td><td>{rupees(record.grandTotal)}</td></tr>
        {+record.amountPaid > 0 && <>
          <tr><td>Advance Received</td><td>{rupees(record.amountPaid)}</td></tr>
          <tr><td>Balance Payable</td><td>{rupees(record.grandTotal - record.amountPaid)}</td></tr>
        </>}
      </tbody></table>
    </div>
    {(intro || terms.length > 0) && <div className="terms">
      <h2>Terms and Conditions</h2>
      {intro && <p className="pre">{intro}</p>}
      {terms.length > 0 && <ol>{terms.map((term, i) => <li key={i} className="pre"><Labelled text={term} /></li>)}</ol>}
    </div>}
    <div className="sign">
      <div><div className="label">Customer Acceptance</div><div className="line">Name, signature, stamp and date</div></div>
      <div><div className="label">{branded ? `For ${COMPANY.name}` : "Issued By"}</div><div className="line">Authorised Signatory</div></div>
    </div>
    <div className="foot">
      {branded && <div>For any questions about this quotation, contact us at {COMPANY.phone} or {COMPANY.email}.</div>}
      <div>This document is a quotation and not a tax invoice.</div>
    </div>
  </div>;
}

// Keeps the app's global table styles away from the document, so the preview matches the printout.
function Isolated({ children }) {
  const [root, setRoot] = useState(null);
  const attach = node => { if (node) setRoot(node.shadowRoot || node.attachShadow({ mode: "open" })); };
  return <div ref={attach}>{root && createPortal(children, root)}</div>;
}

function printDocument(node, number) {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  frame.onload = () => {
    // Browsers suggest the page title as the PDF file name.
    const pageTitle = document.title;
    const cleanUp = () => { document.title = pageTitle; setTimeout(() => frame.remove(), 1000); };
    frame.contentWindow.addEventListener("afterprint", cleanUp, { once: true });
    document.title = number;
    frame.contentDocument.title = number;
    frame.contentWindow.focus();
    frame.contentWindow.print();
  };
  frame.srcdoc = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body>${node.outerHTML}<style>${printCss(number)}</style></body></html>`;
  document.body.appendChild(frame);
}

async function downloadImage(node, number) {
  const width = node.offsetWidth, height = node.offsetHeight, scale = 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}"><foreignObject width="${width}" height="${height}">${new XMLSerializer().serializeToString(node)}</foreignObject></svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width * scale; canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0);
  const link = document.createElement("a");
  link.download = `${String(number || "quotation").replace(/[^a-z0-9_-]+/gi, "-")}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
}

export default function QuotationModal({ record, onClose }) {
  const docRef = useRef(null);
  const frameRef = useRef(null);
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState("");

  // Shrink the A4 page to fit small screens.
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setZoom(Math.min(1, entry.contentRect.width / 794)));
    observer.observe(frameRef.current);
    return () => observer.disconnect();
  }, []);

  const saveImage = async () => {
    setError("");
    try { await downloadImage(docRef.current, record.quotationNo); }
    catch { setError("The image could not be created. Please use Print / Save as PDF instead."); }
  };
  const payments = record.payments || [];
  const cell = { padding: 8, borderBottom: "1px solid #e6e9f2", textAlign: "left" };

  return <Modal open wide title={`Quotation - ${record.quotationNo}`} onClose={onClose}>
    <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
      <Btn color="cancel" onClick={saveImage}>Download as Image</Btn>
      <Btn color="teal" onClick={() => printDocument(docRef.current, record.quotationNo)}>Print / Save as PDF</Btn>
    </div>
    {error && <div role="alert" style={{ color: "#d0433d", marginBottom: 12 }}>{error}</div>}
    {taxInfo(record).mismatch && <div style={{ background: "#fdf1dc", color: "#7a4d00", padding: 10, borderRadius: 8, marginBottom: 12 }}>The delivery state does not match this quotation's inter-state setting, so tax is shown as one GST line. Check the state code, or the inter-state box, using Edit.</div>}
    <div style={{ background: "#eef0f4", borderRadius: 8, padding: "clamp(6px, 2vw, 20px)" }}>
      <div ref={frameRef}><div style={{ zoom, width: 794, margin: "0 auto", boxShadow: "0 1px 6px rgba(15,21,53,0.18)" }}>
        <Isolated><QuotationDocument record={record} docRef={docRef} /></Isolated>
      </div></div>
    </div>

    <div style={{ marginTop: 20 }}>
      <strong>Internal details</strong> <span style={{ color: "#6b7392", fontSize: 12 }}>(not printed)</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 28px", margin: "10px 0", fontSize: 12 }}>
        <span>Status: <Badge color={record.status === "Converted" ? "green" : "yellow"}>{record.status}</Badge></span>
        <span>Sale type: <strong>{record.saleType}</strong></span>
        <span>Payment mode: <strong>{record.paymentMode || "-"}</strong></span>
        <span>Created by: <strong>{record.createdByName || "-"}</strong></span>
      </div>
      <div style={{ overflowX: "auto" }}><table style={{ width: "100%", minWidth: 560, borderCollapse: "collapse", fontSize: 12 }}>
        <thead><tr>{["Product", "Type", "Warehouse", "Billing Rate", "Transport"].map(h => <th key={h} style={{ ...cell, background: "#f7f8fc" }}>{h}</th>)}</tr></thead>
        <tbody>{(record.items || []).map((item, i) => <tr key={item._id || i}>{[item.productName || item.product?.name || "Product", item.productType || "Manufacturing", item.warehouse || "-", rupees(item.billingRate), rupees(item.transportAmount)].map((value, j) => <td key={j} style={cell}>{value}</td>)}</tr>)}</tbody>
      </table></div>
      {payments.map((p, i) => <div key={p._id || i} style={{ fontSize: 12, padding: 8 }}>Advance: {longDate(p.date)}, {p.paymentMode}, <strong>{rupees(p.amount)}</strong>{p.notes ? `, ${p.notes}` : ""}</div>)}
    </div>
  </Modal>;
}
