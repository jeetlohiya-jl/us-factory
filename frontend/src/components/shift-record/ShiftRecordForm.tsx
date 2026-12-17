"use client";
import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import type { Machine, ShiftRecordDetail, SkuCode } from "@/lib/types";
import MachineSection, { type SectionHandle } from "./MachineSection";

const SHIFTS = ["Shift A", "Shift B", "Shift C"];
const SUPERVISORS = ["Joe Castano", "Kevis Garcia", "Joel Camargo"];
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const newRequestId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
let sectionKey = 1;

/**
 * Shift Record form: the shared shift details (date, shift, supervisor) and one or more MACHINE SECTIONS (MachineSection.tsx).
 * A new form can have several machines; one Save creates one linked record per machine section, all or nothing (migration 0139).
 * Editing changes one record (one machine section), keeping its SR number.
 */
export default function ShiftRecordForm({ onClose, onSaved, editing, initialDate, initialShift, initialSupervisor, notice, onSavedAndNew }: {
  onClose: () => void; onSaved: (id: string) => void; editing?: ShiftRecordDetail | null;
  /** "Save & Create New" starts the next form on the same date, shift and supervisor. */
  initialDate?: string; initialShift?: string; initialSupervisor?: string; notice?: string | null;
  onSavedAndNew?: (saved: { id: string; display_id: string; date: string; shift: string; supervisor: string; count: number }) => void;
}) {
  // One id per form: a double click or a retry of the same save returns the records already saved instead of making new ones.
  const requestId = useRef(newRequestId());
  const [machines, setMachines] = useState<Machine[]>([]);
  const [skus, setSkus] = useState<SkuCode[]>([]);
  const [date, setDate] = useState(editing?.record_date || initialDate || today());
  const [shift, setShift] = useState(editing?.shift || initialShift || "");
  const [supervisor, setSupervisor] = useState(editing?.shift_supervisor || initialSupervisor || "");
  const [sectionKeys, setSectionKeys] = useState<number[]>(() => [sectionKey++]);
  const refs = useRef<Record<number, SectionHandle | null>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.machines().then(setMachines).catch(() => {});
    api.skus().then((all) => setSkus(all.filter((s) => s.category !== ("fgtray" as string)))).catch(() => {});
  }, []);

  async function handleSave(andNew = false) {
    setError(null);
    if (!date) return setError("Select the Date.");
    if (!shift) return setError("Select a Shift.");
    const handles = sectionKeys.map((k) => refs.current[k]).filter((h): h is SectionHandle => !!h);
    for (const h of handles) {
      const problem = h.validate();
      if (problem) return setError(problem);
    }
    setSaving(true);
    try {
      const head = { record_date: date, shift, shift_supervisor: supervisor || null };
      if (editing) {
        const res = await api.updateShiftRecord(editing.id, { ...head, ...handles[0].payload() });
        onSaved(res.id);
        return;
      }
      const sections = handles.map((h) => h.payload());
      const res = sections.length === 1
        ? await api.saveShiftRecord({ ...head, ...sections[0], request_id: requestId.current })
        : await api.saveShiftRecordMulti({ ...head, request_id: requestId.current, sections });
      const first = "records" in res ? res.records[0] : res;
      const count = "records" in res ? res.records.length : 1;
      if (andNew && onSavedAndNew) onSavedAndNew({ id: first.id, display_id: first.display_id, date, shift, supervisor, count });
      else onSaved(first.id);
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : "Failed to save the Shift Record");
    } finally {
      setSaving(false);
    }
  }

  const multi = sectionKeys.length > 1;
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
                <label>Shift Supervisor</label>
                <select value={supervisor} onChange={(e) => setSupervisor(e.target.value)}>
                  <option value="">Select</option>
                  {(supervisor && !SUPERVISORS.includes(supervisor) ? [...SUPERVISORS, supervisor] : SUPERVISORS).map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
            </div>
            {!editing && <div className="hint-text" style={{ marginTop: 8 }}>Add a machine section for each machine that ran this shift. Each machine has its own materials, FG SKU, trays, scrap and hold, and is saved as its own record (own SR number and FG QRs).</div>}
          </div>

          {sectionKeys.map((k, i) => (
            <MachineSection
              key={k}
              ref={(h) => { refs.current[k] = h; }}
              editing={editing}
              machines={machines}
              skus={skus}
              title={`Machine ${i + 1}`}
              onRemove={!editing && multi ? () => setSectionKeys((ks) => ks.filter((x) => x !== k)) : undefined}
            />
          ))}

          {!editing && (
            <button type="button" className="btn btn-secondary" style={{ marginBottom: 14 }} onClick={() => setSectionKeys((ks) => (ks.length >= 20 ? ks : [...ks, sectionKey++]))}>+ Add another machine</button>
          )}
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
            <button className="btn btn-ghost" disabled={saving} onClick={() => handleSave(true)} title="Saves, then opens a blank form for the same date, shift and supervisor">{saving ? "Saving…" : "Save & Create New"}</button>
          )}
          <button className="btn btn-primary" disabled={saving} onClick={() => handleSave(false)}>
            {saving ? "Saving…" : editing ? "Save Changes" : multi ? `Save ${sectionKeys.length} Machine Records` : "Save Shift Record"}
          </button>
        </div>
      </div>
    </>
  );
}
