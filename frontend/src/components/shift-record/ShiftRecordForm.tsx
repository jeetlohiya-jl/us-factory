"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import CameraQrScanner from "@/components/storage/CameraQrScanner";
import type { Machine, ShiftRecordDetail, ShiftRecordScanPreview, ShiftRecordUnit, SkuCode } from "@/lib/types";
import { unitLabel } from "@/lib/units";

const SHIFTS = ["Shift A", "Shift B", "Shift C"];
const SUPERVISORS = ["Joe Castano", "Kevis Garcia", "Joel Camargo"];
const TRAY_CATEGORIES = ["tray", "lnp_tray", "fgtray"];
// What to ask per material: the units that make sense for the SKU's category (first = default).
const UNITS_BY_CATEGORY: Record<string, ShiftRecordUnit[]> = {
  tray: ["Trays", "Pallets"], lnp_tray: ["Trays", "Pallets"],
  pad: ["Pcs", "Boxes", "Pallets"],
  glue: ["Boxes", "Kgs", "Pallets"],
};
const DEFAULT_UNITS: ShiftRecordUnit[] = ["Pallets", "Pcs", "Units"];
const unitsFor = (category: string | null | undefined) => UNITS_BY_CATEGORY[category || ""] || DEFAULT_UNITS;
const UNIT_LABEL: Record<string, string> = { Trays: "No. of trays", Pcs: "No. of pcs", Boxes: "No. of boxes", Kgs: "Lbs", Pallets: "No. of pallets", Units: "Units" };
/** What one whole pallet holds in `unit`, when Goods Receipt recorded it. */
function capacity(pv: ShiftRecordScanPreview | null, unit: ShiftRecordUnit): number | null {
  if (!pv) return null;
  const v = unit === "Pallets" ? 1 : unit === "Trays" ? pv.trays_per_pallet : unit === "Pcs" ? pv.pcs_per_pallet : unit === "Boxes" ? pv.boxes_per_pallet
    : unit === "Kgs" ? (pv.boxes_per_pallet && pv.kg_per_box ? pv.boxes_per_pallet * pv.kg_per_box : null) : null;
  return v && v > 0 ? v : null;
}
/** The unit and quantity a freshly scanned pallet starts with: the whole pallet. */
function wholePallet(pv: ShiftRecordScanPreview, category: string | null): { unit: ShiftRecordUnit; quantity: string } {
  for (const u of unitsFor(category)) {
    const c = capacity(pv, u);
    if (c) return { unit: u, quantity: String(c) };
  }
  return { unit: "Pallets", quantity: "1" };
}

type Kind = "tray" | "pad" | "other";
type Line = {
  key: number;
  kind: Kind;
  skuId: string;
  scan: string;
  checked: ShiftRecordScanPreview | null;   // the scan, once confirmed against the SKU
  checking: boolean;
  lineError: string | null;
  quantity: string;
  unit: ShiftRecordUnit;
  fully: boolean;
};

let lineKey = 1;
const newLine = (kind: Kind): Line => ({ key: lineKey++, kind, skuId: "", scan: "", checked: null, checking: false, lineError: null, quantity: "1", unit: "Pallets", fully: true });
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

/**
 * New Shift Record: one shift on one machine. What was used (each material:
 * SKU -> its RM pallet QR -> quantity), what was produced (FG trays -> pallets,
 * worked out as Production does) and the scrap. Saving takes the materials off
 * Inventory, marks the pallets used and creates the FG pallets (migration 0103).
 */
const newRequestId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export default function ShiftRecordForm({ onClose, onSaved, editing, initialDate, initialShift, notice, onSavedAndNew }: {
  onClose: () => void; onSaved: (id: string) => void; editing?: ShiftRecordDetail | null;
  /** "Save & Create New" starts the next form on the same date and shift. */
  initialDate?: string; initialShift?: string; notice?: string | null;
  onSavedAndNew?: (saved: { id: string; display_id: string; date: string; shift: string }) => void;
}) {
  // One id per form: a double click or a retry of the same save returns the record already saved instead of making a second one.
  const requestId = useRef(newRequestId());
  const [machines, setMachines] = useState<Machine[]>([]);
  const [date, setDate] = useState(editing?.record_date || initialDate || today());
  const [shift, setShift] = useState(editing?.shift || initialShift || "");
  const [machineId, setMachineId] = useState(editing?.machine_id || "");
  const [supervisor, setSupervisor] = useState(editing?.shift_supervisor || "");
  const [skus, setSkus] = useState<SkuCode[]>([]);
  const [lines, setLines] = useState<Line[]>(() => editing && editing.material_lines.length > 0
    ? editing.material_lines.map((m) => ({
        key: lineKey++, kind: (TRAY_CATEGORIES.includes(m.category || "") ? "tray" : m.category === "pad" ? "pad" : "other") as Kind, skuId: m.sku_code_id || "", scan: m.pallet_display_id || "", checked: null, checking: false, lineError: null,
        quantity: String(m.quantity), unit: (m.unit as ShiftRecordUnit), fully: m.fully_consumed,
      }))
    : [newLine("tray"), newLine("pad")]);
  const [trays, setTrays] = useState(editing && editing.trays_produced > 0 ? String(editing.trays_produced) : "");
  const [perOverride, setPerOverride] = useState(editing?.total_pcs_per_pallet ? String(editing.total_pcs_per_pallet) : "");
  const [defaultPer, setDefaultPer] = useState<number | null>(null);
  const [scrapReason, setScrapReason] = useState(editing?.scrap_reason || "");
  const [carryIn, setCarryIn] = useState(0);
  const [scrap, setScrap] = useState(editing && editing.scrap_trays > 0 ? String(editing.scrap_trays) : "");
  const [hold, setHold] = useState(editing && editing.hold_trays > 0 ? String(editing.hold_trays) : "");
  const [cumYes, setCumYes] = useState<"" | "yes" | "no">(editing?.cum_hold_yes == null ? "" : editing.cum_hold_yes ? "yes" : "no");
  const [cumFg, setCumFg] = useState(editing && editing.cum_hold_fg_trays > 0 ? String(editing.cum_hold_fg_trays) : "");
  const [cumScrap, setCumScrap] = useState(editing && editing.cum_hold_scrap_trays > 0 ? String(editing.cum_hold_scrap_trays) : "");
  const [cumHeld, setCumHeld] = useState(0);
  const [notes, setNotes] = useState(editing?.notes || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scanRefs = useRef<Record<number, HTMLInputElement | null>>({});
  const [cameraFor, setCameraFor] = useState<number | null>(null);

  useEffect(() => {
    api.machines().then(setMachines).catch(() => {});
    api.skus().then((all) => setSkus(all.filter((s) => s.category !== ("fgtray" as string)))).catch(() => {});
  }, []);


  // Editing: re-read each pallet this record used, so its capacity and category are known. Quantities stay as saved.
  useEffect(() => {
    if (!editing) return;
    lines.forEach((l) => {
      if (!l.scan.trim()) return;
      api.previewShiftRecordScan(l.scan, l.skuId || null, editing.id)
        .then((pv) => setLines((ls) => ls.map((o) => (o.key === l.key ? { ...o, checked: pv, skuId: o.skuId || pv.sku_code_id || "" } : o))))
        .catch((e) => setLines((ls) => ls.map((o) => (o.key === l.key ? { ...o, lineError: e instanceof Error ? e.message : "Could not check this pallet." } : o))));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const skuById = useMemo(() => new Map(skus.map((s) => [s.id, s])), [skus]);
  const traySkus = useMemo(() => skus.filter((s) => TRAY_CATEGORIES.includes(s.category || "")), [skus]);
  const padSkus = useMemo(() => skus.filter((s) => s.category === "pad"), [skus]);
  const isTraySku = (id: string) => TRAY_CATEGORIES.includes(skuById.get(id)?.category || "");

  // The FG SKU is whichever tray was scanned; its Total Pcs per Pallet is Production's own number.
  const trayLine = lines.find((l) => (l.checked ? TRAY_CATEGORIES.includes(l.checked.category || "") : isTraySku(l.skuId)));
  const fgVersionId = trayLine?.checked?.sku_version_id || null;
  const traySkuId = trayLine ? (trayLine.checked?.sku_code_id || trayLine.skuId) : "";
  useEffect(() => {
    setDefaultPer(null);
    if (fgVersionId) api.getShiftRecordPcsPerPallet(fgVersionId).then(setDefaultPer).catch(() => {});
    else if (traySkuId) api.getSkuPcsPerPallet(traySkuId).then(setDefaultPer).catch(() => {});
  }, [fgVersionId, traySkuId]);
  useEffect(() => {
    setCarryIn(0);
    if (traySkuId) api.getShiftRecordCarryIn(traySkuId, editing?.id).then(setCarryIn).catch(() => {});
  }, [traySkuId]);
  useEffect(() => {
    setCumHeld(0);
    if (traySkuId) api.getShiftRecordCumHold(traySkuId, editing?.id).then(setCumHeld).catch(() => {});
  }, [traySkuId]);

  const traysN = Number(trays) || 0;
  const per = Number(perOverride) > 0 ? Math.trunc(Number(perOverride)) : defaultPer;
  // Trays used on this record (all tray pallets, possibly several of the same SKU): produced + scrap - hold must equal it.
  const traysUsed = lines.reduce((sum, l) => {
    const isTray = l.checked ? TRAY_CATEGORIES.includes(l.checked.category || "") : isTraySku(l.skuId);
    if (!isTray) return sum;
    const q = Number(l.quantity) || 0;
    if (l.unit === "Trays") return sum + q;
    if (l.unit === "Pallets") return sum + q * (l.checked?.trays_per_pallet || 0);
    return sum;
  }, 0);
  const scrapN = Number(scrap) || 0;
  const holdN = Number(hold) || 0;
  // Hold is finished goods with quality in question, so it is also material consumed: used = finished + scrap + hold.
  const accounted = traysN + scrapN + holdN;
  const balanced = traysUsed > 0 && accounted === traysUsed;
  // Cumulative Hold record: separate from the formula above. Released FG trays join this shift's pallets.
  const cumFgN = cumYes === "yes" ? Number(cumFg) || 0 : 0;
  const cumScrapN = cumYes === "yes" ? Number(cumScrap) || 0 : 0;
  const cumAvailable = cumHeld + holdN;   // held so far for this SKU, including the hold on this record

  // As Production: full pallets only (trays / Total Pcs per Pallet); the rest are loose trays.
  const makes = traysN + cumFgN > 0;
  const pool = traysN + cumFgN + (makes ? carryIn : 0);
  const fgPallets = makes && per && per > 0 ? Math.floor(pool / per) : 0;
  const looseTrays = makes && per && per > 0 ? pool - fgPallets * per : 0;

  function patch(key: number, p: Partial<Line>) {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  }

  function onSkuChange(l: Line, skuId: string) {
    patch(l.key, { skuId, checked: null, lineError: null, scan: "", unit: unitsFor(skuById.get(skuId)?.category)[0], quantity: "", fully: true });
  }

  async function check(l: Line, scanText?: string) {
    const scan = (scanText ?? l.scan).trim();
    if (!scan) return;
    patch(l.key, { checking: true, lineError: null });
    try {
      const pv = await api.previewShiftRecordScan(scan, l.skuId || null, editing?.id);
      setCameraFor(null);
      const dup = lines.find((o) => o.key !== l.key && o.checked?.pallet_id === pv.pallet_id);
      if (dup) throw new Error(`Pallet ${pv.display_id} is already on this record.`);
      // Picking the pallet first? Fill the SKU in from what was scanned.
      // Start from the whole pallet (e.g. 2112 trays, 5000 pcs); the person lowers it if only some was used.
      patch(l.key, { checking: false, checked: pv, skuId: l.skuId || pv.sku_code_id || "", scan: pv.display_id, fully: true, ...wholePallet(pv, pv.category) });
    } catch (e) {
      setCameraFor(null);
      patch(l.key, { checking: false, checked: null, scan, lineError: e instanceof Error ? e.message : "Could not check this pallet." });
    }
  }

  async function handleSave(andNew = false) {
    setError(null);
    if (!date) return setError("Select the Date.");
    if (!shift) return setError("Select a Shift.");
    const used = lines.filter((l) => l.scan.trim() || l.skuId || l.checked);
    if (used.length === 0) return setError("Add at least one material used.");
    for (const [i, l] of used.entries()) {
      if (!l.skuId && !l.checked) return setError(`Material ${i + 1}: select the SKU.`);
      if (l.scan.trim() && !l.checked) return setError(`Material ${i + 1}: check the pallet QR (press Enter) or clear it.`);
      if (!(Number(l.quantity) > 0)) return setError(`Material ${i + 1}: enter the quantity used.`);
    }
    if (traysUsed > 0 && accounted !== traysUsed) return setError(`Trays produced (${traysN}) + scrap (${scrapN}) + hold (${holdN}) = ${accounted}, but ${traysUsed} trays were used. They must be equal.`);
    if (traySkuId && !cumYes) return setError("Cumulative Hold record: select Quality Check Passed? Yes or No.");
    if (cumYes === "yes") {
      if (cumFgN + cumScrapN <= 0) return setError("Cumulative Hold record: enter the FG trays and/or Scrap, or select No.");
      if (cumFgN + cumScrapN > cumAvailable) return setError(`Cumulative Hold record: FG trays (${cumFgN}) + scrap (${cumScrapN}) is more than the ${cumAvailable} trays held so far for this SKU.`);
    }
    if (makes && !(per && per > 0)) return setError("Trays per Pallet is not set for this tray SKU — enter it so the pallets can be worked out.");
    setSaving(true);
    try {
      const payload = {
        request_id: editing ? undefined : requestId.current,
        record_date: date, shift, machine_id: machineId || null, shift_supervisor: supervisor || null, client_time: new Date().toLocaleString(), notes: notes.trim() || undefined,
        trays_produced: traysN, scrap_trays: Number(scrap) || 0, hold_trays: holdN, cum_hold_yes: cumYes === "" ? null : cumYes === "yes", cum_hold_fg_trays: cumFgN, cum_hold_scrap_trays: cumScrapN, scrap_reason: scrapReason.trim() || undefined, total_pcs_per_pallet: Number(perOverride) > 0 ? Math.trunc(Number(perOverride)) : null,
        materials: used.map((l) => ({
          sku_code_id: l.skuId || l.checked?.sku_code_id || null, scan: l.scan.trim(), quantity: Number(l.quantity), unit: l.unit, fully_consumed: l.fully,
        })),
      };
      const res = editing ? await api.updateShiftRecord(editing.id, payload) : await api.saveShiftRecord(payload);
      if (andNew && !editing && onSavedAndNew) onSavedAndNew({ id: res.id, display_id: res.display_id, date, shift });
      else onSaved(res.id);
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : "Failed to save the Shift Record");
    } finally {
      setSaving(false);
    }
  }

  const skuLabel = (s: SkuCode) => (s.sku_code && s.sku_code !== s.code ? `${s.code} (${s.sku_code})` : s.code);

  const balanceLine = traysUsed > 0 ? (
    <div className="hint-text" style={{ marginBottom: 10, color: balanced ? "var(--green, #15803d)" : "var(--red, #b91c1c)" }}>
      Trays used {traysUsed.toLocaleString()} = finished {traysN.toLocaleString()} + scrap {scrapN.toLocaleString()} + hold {holdN.toLocaleString()} ({accounted.toLocaleString()})
      {balanced ? " ✓" : ` — ${accounted > traysUsed ? "over" : "short"} by ${Math.abs(traysUsed - accounted).toLocaleString()}`}
    </div>
  ) : null;
  const renderLine = (l: Line, i: number, list: SkuCode[], label: string) => {
              const category = l.checked?.category || skuById.get(l.skuId)?.category || null;
              const units = unitsFor(category);
              const cap = capacity(l.checked, l.unit);
              const q = Number(l.quantity) || 0;
              return (
                <div key={l.key} style={{ border: "1px solid var(--border, #e5e7eb)", borderRadius: 8, padding: 10, marginBottom: 10 }}>
                  <div className="form-grid">
                    <div className="field">
                      <label>{label} {i + 1} <span style={{ color: "var(--red)" }}>*</span></label>
                      <select value={l.skuId} onChange={(e) => onSkuChange(l, e.target.value)}>
                        <option value="">Select</option>
                        {list.map((s) => <option key={s.id} value={s.id}>{skuLabel(s)}</option>)}
                      </select>
                    </div>
                    <div className="field">
                      <label>RM Pallet QR <span className="hint-text">(optional)</span> {l.checked && <span style={{ color: "var(--green, #15803d)" }}>✓</span>}</label>
                      {cameraFor === l.key ? (
                        <CameraQrScanner onDetected={(text) => check(l, text)} onCancel={() => setCameraFor(null)} />
                      ) : (
                        <div style={{ display: "flex", gap: 6 }}>
                          <input
                            ref={(el) => { scanRefs.current[l.key] = el; }}
                            className="mono" placeholder="Scan or type, then Enter" value={l.scan} style={{ flex: 1 }}
                            onChange={(e) => patch(l.key, { scan: e.target.value, checked: null, lineError: null })}
                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); check(l); } }}
                            onBlur={() => { if (l.scan.trim() && !l.checked && !l.checking && !l.lineError) check(l); }}
                          />
                          <button type="button" className="btn btn-secondary" onClick={() => setCameraFor(l.key)}>📷 Scan</button>
                        </div>
                      )}
                    </div>
                    <div className="field">
                      <label>Pallets</label>
                      <div className="readonly-val">1 <span className="hint-text">(this QR)</span></div>
                    </div>
                    <div className="field">
                      <label>{(l.unit === "Kgs" ? unitLabel("Kgs") : UNIT_LABEL[l.unit]) || unitLabel(l.unit)} used</label>
                      <input type="number" min="0" step="any" value={l.quantity} onChange={(e) => patch(l.key, { quantity: e.target.value })} />
                    </div>
                    <div className="field">
                      <label>Counted in</label>
                      <select value={l.unit} onChange={(e) => {
                        const unit = e.target.value as ShiftRecordUnit;
                        const c = capacity(l.checked, unit);
                        patch(l.key, { unit, quantity: c ? String(c) : unit === "Pallets" ? "1" : "" });
                      }}>
                        {units.map((u) => <option key={u} value={u}>{unitLabel(u)}</option>)}
                      </select>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6, gap: 10 }}>
                    {l.checked ? (
                    <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={cap ? q >= cap : l.fully}
                        disabled={l.unit === "Pallets" && !!cap}
                        onChange={(e) => {
                          if (cap) patch(l.key, { fully: e.target.checked, quantity: e.target.checked ? String(cap) : "" });
                          else patch(l.key, { fully: e.target.checked });
                        }}
                      />
                      Pallet fully used
                    </label>
                    ) : <span className="hint-text">No QR scanned: the quantity comes off Inventory by SKU; no pallet is marked used.</span>}
                    {lines.length > 1 && <button className="btn-tertiary" onClick={() => setLines((ls) => ls.filter((o) => o.key !== l.key))}>Remove</button>}
                  </div>
                  {l.checked && <div className="hint-text" style={{ marginTop: 4 }}>
                    <b>Pallet fully used</b> — tick it when nothing is left on this pallet: it is marked consumed and cannot be used again.
                    Untick it when some is left: the pallet stays in stock (it only leaves its shelf) and only the quantity you enter comes off Inventory.
                    {cap ? ` A full pallet holds ${cap.toLocaleString()} ${unitLabel(l.unit).toLowerCase()}; entering that much ticks it for you.` : ""}
                  </div>}
                  {l.checking && <div className="hint-text">Checking…</div>}
                  {l.checked && <div className="hint-text">{l.checked.display_id} · {l.checked.sku_code || "—"}{l.checked.shipment_number ? ` · ${l.checked.shipment_number}` : ""}</div>}
                  {l.lineError && <div className="error-banner" style={{ marginTop: 6 }}>{l.lineError}</div>}
                </div>
              );
  };
  const section = (kind: Kind, title: string, hint: string, list: SkuCode[], label: string, addLabel: string) => {
    const ls = lines.filter((l) => l.kind === kind);
    return (
      <div className="detail-card">
        <h3>{title}</h3>
        <div className="hint-text" style={{ marginBottom: 10 }}>{hint}</div>
        {ls.map((l, i) => renderLine(l, i, list, label))}
        <button className="btn btn-ghost" onClick={() => setLines((o) => [...o, newLine(kind)])}>{addLabel}</button>
      </div>
    );
  };

  return (
    <>
      <div className="panel-overlay open" onClick={onClose} />
      <div className="side-panel open" style={{ width: "min(760px, 100vw)" }}>
        <div className="sp-head">
          <div><h2>{editing ? `Edit ${editing.display_id}` : "New Shift Record"}</h2></div>
          <button className="sp-close" onClick={onClose}>×</button>
        </div>
        <div className="sp-body">
          {notice && <div className="success-banner" style={{ marginBottom: 12 }}>{notice}</div>}
          <div className="detail-card">
            <h3>Shift</h3>
            <div className="form-grid">
              <div className="field">
                <label>Date <span style={{ color: "var(--red)" }}>*</span></label>
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </div>
              <div className="field">
                <label>Shift <span style={{ color: "var(--red)" }}>*</span></label>
                <select value={shift} onChange={(e) => setShift(e.target.value)}>
                  <option value="">Select</option>
                  {SHIFTS.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div className="field">
                <label>Machine</label>
                <select value={machineId} onChange={(e) => setMachineId(e.target.value)}>
                  <option value="">Select</option>
                  {machines.map((m) => <option key={m.id} value={m.id}>{m.code}</option>)}
                </select>
              </div>
              <div className="field">
                <label>Shift Supervisor</label>
                <select value={supervisor} onChange={(e) => setSupervisor(e.target.value)}>
                  <option value="">Select</option>
                  {(supervisor && !SUPERVISORS.includes(supervisor) ? [...SUPERVISORS, supervisor] : SUPERVISORS).map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
            </div>
          </div>

          {section("tray", "Trays Used", "Pick the tray SKU, optionally scan its RM pallet QR, then enter how many trays were used.", traySkus, "Tray SKU", "+ Add tray")}
          {section("pad", "Pads Used", "Pick the pad SKU, optionally scan its RM pallet QR, then enter how much was used.", padSkus, "Pad SKU", "+ Add pad")}
          {lines.some((l) => l.kind === "other") && section("other", "Other Materials (from the original record)", "These were recorded before Materials Used was limited to trays and pads. They stay as recorded.", skus, "SKU", "+ Add other")}

          <div className="detail-card">
            <h3>Trays Produced (Finished)</h3>
            <div className="hint-text" style={{ marginBottom: 10 }}>
              Enter the finished trays produced. FG Pallets is worked out from it (trays / Trays per Pallet, full pallets only); the rest are loose trays, which the next shift of the same SKU picks up.
              {" The FG pallets and QRs are made at the end, from the record, by Generate FG QRs; loose trays left over from earlier shifts of the same SKU are added in then."}
              {traysN > 0 && !trayLine && " Pick the tray SKU in Trays Used above — the FG tray SKU comes from it."}
            </div>
            <div className="form-grid">
              <div className="field">
                <label>Trays Produced (Finished)</label>
                <input type="number" min="0" step="1" value={trays} onChange={(e) => setTrays(e.target.value)} />
              </div>
              <div className="field">
                <label>Trays per Pallet {defaultPer ? <span className="hint-text">(SKU: {defaultPer})</span> : null}</label>
                <input type="number" min="1" step="1" placeholder={defaultPer ? String(defaultPer) : "—"} value={perOverride} onChange={(e) => setPerOverride(e.target.value)} />
              </div>
              <div className="field">
                <label>FG Pallets <span className="hint-text">(auto)</span></label>
                <div className="readonly-val mono"><b>{makes && per ? fgPallets : "—"}</b></div>
              </div>
              <div className="field">
                <label>Loose Trays <span className="hint-text">(not a full pallet)</span></label>
                <div className="readonly-val mono">{makes && per ? looseTrays : "—"}</div>
              </div>
              <div className="field">
                <label>Hold trays passed <span className="hint-text">(Quality Check Passed)</span></label>
                <div className="readonly-val mono">{traySkuId ? cumFgN.toLocaleString() : "—"}</div>
              </div>
              <div className="field">
                <label>Loose trays from previous shift {traySkuId && skuById.get(traySkuId) ? <span className="hint-text">({skuById.get(traySkuId)!.code})</span> : null}</label>
                <div className="readonly-val mono">{traySkuId ? carryIn.toLocaleString() : "—"}</div>
              </div>
            </div>
            {makes && (carryIn > 0 || cumFgN > 0) && (
              <div className="hint-text" style={{ marginTop: 8 }}>
                FG pallet pool: {traysN.toLocaleString()} finished{cumFgN > 0 ? ` + ${cumFgN.toLocaleString()} hold trays passed` : ""}{carryIn > 0 ? ` + ${carryIn.toLocaleString()} loose trays from the previous shift` : ""} = {pool.toLocaleString()} trays to make pallets from.
              </div>
            )}
          </div>

          <div className="detail-card">
            <h3>Scrap</h3>
            {balanceLine}
            <div className="form-grid">
              <div className="field">
                <label>Scrap Trays</label>
                <input type="number" min="0" step="1" value={scrap} onChange={(e) => setScrap(e.target.value)} />
              </div>
              <div className="field">
                <label>Reason</label>
                <input value={scrapReason} onChange={(e) => setScrapReason(e.target.value)} placeholder="Optional" />
              </div>
            </div>
          </div>

          <div className="detail-card">
            <h3>Hold</h3>
            {balanceLine}
            <div className="hint-text" style={{ marginBottom: 10 }}>
              Finished goods set aside because their quality is in question. Hold is also material consumed: trays used = finished + scrap + hold. Hold trays do not become FG pallets.
            </div>
            <div className="form-grid">
              <div className="field">
                <label>Hold Trays</label>
                <input type="number" min="0" step="1" value={hold} onChange={(e) => setHold(e.target.value)} />
              </div>
              <div className="field">
                <label>Notes</label>
                <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" />
              </div>
            </div>
          </div>
          <div className="detail-card">
            <h3>Cumulative Hold record <span style={{ color: "var(--red)" }}>*</span></h3>
            <div className="hint-text" style={{ marginBottom: 10 }}>
              Compulsory for the tray SKU selected on this record{traySkuId && skuById.get(traySkuId) ? ` (${skuById.get(traySkuId)!.code})` : ""}.
              Held so far for this SKU: <b>{cumAvailable.toLocaleString()}</b> trays (the hold from every Shift Record of this SKU{holdN > 0 ? `, including ${holdN.toLocaleString()} on this record` : ""}, less what was already released).
              Has the held stock passed the Quality Check? If Yes, enter how many trays are now good (FG trays: added to the FG pallets of this shift) and how many are Scrap. This has nothing to do with the trays-used formula.
            </div>
            <div className="form-grid">
              <div className="field">
                <label>Quality Check Passed? <span style={{ color: "var(--red)" }}>*</span></label>
                <select value={cumYes} onChange={(e) => setCumYes(e.target.value as "" | "yes" | "no")} disabled={!traySkuId}>
                  <option value="">{traySkuId ? "Select" : "Pick the tray SKU first"}</option>
                  <option value="yes">Yes</option>
                  <option value="no">No</option>
                </select>
              </div>
              {cumYes === "yes" && (
                <>
                  <div className="field">
                    <label>FG Trays</label>
                    <input type="number" min="0" step="1" value={cumFg} onChange={(e) => setCumFg(e.target.value)} />
                  </div>
                  <div className="field">
                    <label>Scrap</label>
                    <input type="number" min="0" step="1" value={cumScrap} onChange={(e) => setCumScrap(e.target.value)} />
                  </div>
                </>
              )}
            </div>
            {cumYes === "yes" && cumFgN + cumScrapN > cumAvailable && (
              <div className="hint-text" style={{ marginTop: 8, color: "var(--red, #b91c1c)" }}>FG trays + scrap is more than the {cumAvailable.toLocaleString()} trays held.</div>
            )}
            {cumYes === "yes" && cumFgN > 0 && per ? (
              <div className="hint-text" style={{ marginTop: 8 }}>
                These {cumFgN.toLocaleString()} FG trays are added to this shift&apos;s pallets: FG Pallets above is now {fgPallets} ({pool.toLocaleString()} trays in the pool).
              </div>
            ) : null}
          </div>
          {editing && (
            <div className="hint-text">
              Saving replaces this record: the old material use is reversed and the new one applied, keeping {editing.display_id}.
              {editing.fg_generated_at ? " Its FG QRs are removed and must be generated again (refused if any FG pallet was already picked or shipped)." : ""}
            </div>
          )}
          {error && <div className="error-banner">{error}</div>}
        </div>
        <div className="sp-foot">
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          {!editing && onSavedAndNew && (
            <button className="btn btn-ghost" disabled={saving} onClick={() => handleSave(true)} title="Saves this record, then opens a blank one for the same date and shift">{saving ? "Saving…" : "Save & Create New"}</button>
          )}
          <button className="btn btn-primary" disabled={saving} onClick={() => handleSave(false)}>{saving ? "Saving…" : editing ? "Save Changes" : "Save Shift Record"}</button>
        </div>
      </div>
    </>
  );
}
