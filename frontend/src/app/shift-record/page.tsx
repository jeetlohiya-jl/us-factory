"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useMe } from "@/lib/useMe";
import { cachedList, invalidateListCache, listCacheKey } from "@/lib/listCache";
import { useImmediateThenDebounced } from "@/lib/useImmediateThenDebounced";
import type { ShiftRecordDetail, ShiftRecordListItem, ShiftRecordListRow, ShiftRecordGroupSku, ShiftRecordGroupMaterial } from "@/lib/types";
import ShiftRecordForm from "@/components/shift-record/ShiftRecordForm";
import ShiftRecordDetailPanel from "@/components/shift-record/ShiftRecordDetail";
import ConfirmDialog from "@/components/inward-vehicle-inspection/ConfirmDialog";
import Pagination from "@/components/Pagination";
import { MODULE_NAMES } from "@/lib/terms";

const MODULE = "shift-record";

/** Shift Record -- per shift and machine: materials used, FG trays produced, scrap. Migration 0103. */
export default function ShiftRecordPage() {
  const me = useMe();
  const perms = me?.permissions.shift_record;
  const [rows, setRows] = useState<ShiftRecordListRow[]>([]);
  // consolidated groups the user has opened: their original records, SKU-wise breakdown and materials
  const [expanded, setExpanded] = useState<Record<string, { loading: boolean; error?: string; records?: ShiftRecordListItem[]; skus?: ShiftRecordGroupSku[]; materials?: ShiftRecordGroupMaterial[] }>>({});
  // "Save & Create New": the next blank form keeps the date and shift
  const [nextForm, setNextForm] = useState<{ key: number; date: string; shift: string; supervisor: string; notice: string } | null>(null);
  const [matchedCount, setMatchedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [date, setDate] = useState("");
  const [page, setPage] = useState(1);
  const [showNew, setShowNew] = useState(false);
  const [open, setOpen] = useState<ShiftRecordDetail | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; display_id: string } | null>(null);
  const [editing, setEditing] = useState<ShiftRecordDetail | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const key = listCacheKey(MODULE, { search, date, page });
      const res = await cachedList(key, () => api.listShiftRecordRows({ search, date, page }));
      setRows(res.items);
      setExpanded({});
      setMatchedCount(res.matched_count);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load Shift Records");
    } finally {
      setLoading(false);
    }
  }, [search, date, page]);

  useImmediateThenDebounced(refresh, [refresh]);
  useEffect(() => setPage(1), [search, date]);

  async function toggleGroup(row: ShiftRecordListRow) {
    const k = row.key;
    if (expanded[k] && !expanded[k].loading && !expanded[k].error) { setExpanded((e) => { const n = { ...e }; delete n[k]; return n; }); return; }
    setExpanded((e) => ({ ...e, [k]: { loading: true } }));
    try {
      const g = await api.getShiftRecordGroup(row.group.record_date, row.group.shift);
      setExpanded((e) => ({ ...e, [k]: { loading: false, ...g } }));
    } catch (err) {
      setExpanded((e) => ({ ...e, [k]: { loading: false, error: err instanceof Error ? err.message : "Failed to load the records" } }));
    }
  }

  async function openRecord(id: string) {
    setGenerateError(null);
    try { setOpen(await api.getShiftRecord(id)); }
    catch (e) { setError(e instanceof Error ? e.message : "Failed to load the Shift Record"); }
  }

  async function doGenerate() {
    if (!open) return;
    setGenerating(true); setGenerateError(null);
    try {
      await api.generateShiftRecordFg(open.id);
      invalidateListCache(MODULE); refresh();
      await openRecord(open.id);
    } catch (e) {
      setGenerateError(e instanceof Error ? e.message : "Failed to generate the FG QRs");
    } finally { setGenerating(false); }
  }

  async function startEdit(id: string) {
    setError(null);
    try { setOpen(null); setEditing(await api.getShiftRecord(id)); }
    catch (e) { setError(e instanceof Error ? e.message : "Failed to load the Shift Record"); }
  }

  async function doDelete() {
    if (!deleteTarget) return;
    try {
      await api.deleteShiftRecord(deleteTarget.id);
      setDeleteTarget(null); setOpen((o) => (o && o.id === deleteTarget.id ? null : o));
      invalidateListCache(MODULE); refresh();
    } catch (e) {
      setDeleteTarget(null);
      setDeleteError(e instanceof Error ? e.message : "Failed to delete the Shift Record");
    }
  }

  function recordRow(r: ShiftRecordListItem, nested: boolean) {
    return (
      <tr key={(nested ? "n-" : "") + r.id} style={{ cursor: "pointer" }} onClick={() => openRecord(r.id)}>
        <td className="mono">{r.display_id}{r.record_no != null && <div className="hint-text">Record {r.record_no} of this shift</div>}{!nested && <span className="badge individual">Individual</span>}</td>
        <td>{r.record_date}</td>
        <td>{r.shift}</td>
        <td className="mono">{r.machine || "Not specified"}</td>
        <td>{r.shift_supervisor || "Not specified"}</td>
        <td>{r.materials || "None"}</td>
        <td className="mono">{r.fg_sku_code || "None"}</td>
        <td>{r.trays_produced}</td>
        <td>{r.fg_generated_at ? r.fg_pallets : r.trays_produced > 0 ? "Pending" : 0}</td>
        <td>{r.fg_generated_at ? r.loose_trays : r.trays_produced > 0 ? "Pending" : 0}</td>
        <td>{r.fg_generated_at ? <span className="badge approved">Generated</span> : r.trays_produced + r.cum_hold_fg_trays > 0 ? <span className="badge draft">Pending</span> : "None"}</td>
        <td>{r.scrap_trays}</td>
        <td>{r.hold_trays}</td>
        <td>{r.recorded_by || "—"}<div className="hint-text">{new Date(r.recorded_at).toLocaleString()}</div></td>
        <td style={{ whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
          {perms?.can_edit && <button className="btn-tertiary" onClick={() => startEdit(r.id)}>Edit</button>}
          {perms?.can_delete && <button className="btn-tertiary" style={{ color: "var(--red)", marginLeft: 8 }} onClick={() => setDeleteTarget({ id: r.id, display_id: r.display_id })}>Delete</button>}
        </td>
      </tr>
    );
  }

  return (
    <>
      <div className="page-head2">
        <div>
          <h1>{MODULE_NAMES.shift_record}</h1>
          <div className="desc">Records per shift and machine: what was used, the FG trays produced and the scrap. Inventory and pallets update automatically. Several records can share a date and shift; two days after the production date they are shown together as one consolidated record (the individual records stay available inside it).</div>
        </div>
        <button className="btn btn-primary" disabled={!perms?.can_create} onClick={() => { setNextForm(null); setShowNew(true); }}>+ New Record</button>
      </div>

      <div className="toolbar">
        <div className="toolbar-left">
          <div className="search-box">
            <svg viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="1.8" /><path d="M21 21l-4.3-4.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
            <input type="text" placeholder="Search record, shift, SKU…" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="field" style={{ margin: "0 0 0 8px", width: 170 }}><input type="date" aria-label="Filter by date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        </div>
        <div className="showing-count">{loading ? "Loading…" : `Showing ${rows.length} of ${matchedCount} date & shift groups`}</div>
      </div>

      {error && <div className="error-banner">{error}</div>}

      <div className="card card-flush">
        <table className="data compact">
          <thead>
            <tr><th>Record</th><th>Date</th><th>Shift</th><th>Machine</th><th>Supervisor</th><th>Materials Used</th><th>FG SKU</th><th>Trays Produced (Finished)</th><th>FG Pallets</th><th>Loose</th><th>FG QRs</th><th>Scrap</th><th>Hold</th><th>By</th><th></th></tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr className="empty-row"><td colSpan={15}>{loading ? "Loading…" : "No Shift Records yet."}</td></tr>
            ) : rows.map((row) => {
              const g = row.group;
              if (!g.consolidated) return (row.records || []).map((r) => recordRow(r, false));
              const ex = expanded[row.key];
              const isOpen = !!ex && !ex.error;
              const matText = row.materials.map((m) => `${m.sku_code} ${m.quantity.toLocaleString(undefined, { maximumFractionDigits: 3 })} ${m.unit}`).join(", ");
              const qr = g.records_qr_pending > 0 ? <span className="badge draft">{g.records_generated} of {g.records_generated + g.records_qr_pending} generated</span>
                : g.records_generated > 0 ? <span className="badge approved">Generated</span> : "None";
              return [
                <tr key={row.key} className="sr-consolidated" style={{ cursor: "pointer" }} onClick={() => toggleGroup(row)}>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <button className="sr-chevron" aria-label={isOpen ? "Collapse" : "Expand"} onClick={(e) => { e.stopPropagation(); toggleGroup(row); }}>{isOpen ? "▼" : "▶"}</button>
                    <span className="badge consolidated">Consolidated</span>
                    <div className="hint-text">{g.record_count} {g.record_count === 1 ? "record" : "records"}</div>
                  </td>
                  <td>{g.record_date}</td>
                  <td>{g.shift}</td>
                  <td className="mono">{g.machines || "Not specified"}</td>
                  <td>{g.supervisors || "Not specified"}</td>
                  <td>{matText || "None"}</td>
                  <td className="mono">{g.fg_sku_codes || "None"}</td>
                  <td>{g.trays_produced}</td>
                  <td>{g.records_generated > 0 ? g.fg_pallets : "Pending"}</td>
                  <td>{g.records_generated > 0 ? g.loose_trays : "Pending"}</td>
                  <td>{qr}</td>
                  <td>{g.scrap_trays}</td>
                  <td>{g.hold_trays}</td>
                  <td>{g.recorded_by_names || "—"}<div className="hint-text">{new Date(g.first_recorded_at).toLocaleString()}{g.record_count > 1 ? ` – ${new Date(g.last_recorded_at).toLocaleString()}` : ""}</div></td>
                  <td />
                </tr>,
                ex && (
                  <tr key={row.key + "-x"} className="sr-expanded">
                    <td colSpan={15}>
                      {ex.loading ? <div className="sr-expand-box"><div className="loading-line">Loading…</div></div> : (
                        <div className="sr-expand-box">
                          <div>
                            <h4>By FG SKU</h4>
                            <table className="data compact">
                              <thead><tr><th>FG SKU</th><th>Records</th><th>Trays Produced</th><th>FG Pallets</th><th>Loose</th><th>Scrap</th><th>Hold</th></tr></thead>
                              <tbody>{(ex.skus || []).map((k) => (
                                <tr key={k.fg_sku_code}><td className="mono">{k.fg_sku_code}</td><td>{k.record_count}</td><td>{k.trays_produced}</td><td>{k.fg_pallets}</td><td>{k.loose_trays}</td><td>{k.scrap_trays}</td><td>{k.hold_trays}</td></tr>
                              ))}</tbody>
                            </table>
                          </div>
                          {(ex.materials || []).length > 0 && (
                            <div>
                              <h4>Materials used (all records)</h4>
                              <table className="data compact">
                                <thead><tr><th>SKU</th><th>Quantity</th><th>Lines</th></tr></thead>
                                <tbody>{(ex.materials || []).map((m) => (
                                  <tr key={m.sku_code + m.unit}><td>{m.sku_code}</td><td>{m.quantity.toLocaleString(undefined, { maximumFractionDigits: 3 })} {m.unit}</td><td>{m.lines}</td></tr>
                                ))}</tbody>
                              </table>
                            </div>
                          )}
                          <div>
                            <h4>Individual records ({(ex.records || []).length})</h4>
                            <table className="data compact">
                              <thead><tr><th>Record</th><th>Date</th><th>Shift</th><th>Machine</th><th>Supervisor</th><th>Materials Used</th><th>FG SKU</th><th>Trays Produced (Finished)</th><th>FG Pallets</th><th>Loose</th><th>FG QRs</th><th>Scrap</th><th>Hold</th><th>By</th><th></th></tr></thead>
                              <tbody>{(ex.records || []).map((r) => recordRow(r, true))}</tbody>
                            </table>
                          </div>
                          <div className="hint-text">Totals add up the records above; loose trays are only those still waiting (not already carried into a later record). Open a record to view, edit, generate or reprint its QRs.</div>
                        </div>
                      )}
                    </td>
                  </tr>
                ),
                ex?.error && (<tr key={row.key + "-e"}><td colSpan={15}><div className="error-banner" style={{ margin: 8 }}>{ex.error}</div></td></tr>),
              ];
            })}
          </tbody>
        </table>
        <Pagination page={page} pageSize={25} matchedCount={matchedCount} onPageChange={setPage} loading={loading} />
      </div>

      {showNew && (
        <ShiftRecordForm
          key={nextForm ? nextForm.key : "new"}
          initialDate={nextForm?.date} initialShift={nextForm?.shift} initialSupervisor={nextForm?.supervisor} notice={nextForm?.notice}
          onClose={() => { setShowNew(false); setNextForm(null); }}
          onSaved={(id) => { setShowNew(false); setNextForm(null); invalidateListCache(MODULE); refresh(); openRecord(id); }}
          onSavedAndNew={(saved) => {
            invalidateListCache(MODULE); refresh();
            setNextForm({ key: Date.now(), date: saved.date, shift: saved.shift, supervisor: saved.supervisor, notice: `${saved.count > 1 ? `${saved.count} machine records saved (from ${saved.display_id})` : `${saved.display_id} saved`}. Its FG QRs can be generated and printed from the list (open the record). Enter the next record for ${saved.shift}, ${saved.date}.` });
          }}
        />
      )}
      {editing && (
        <ShiftRecordForm
          editing={editing}
          onClose={() => setEditing(null)}
          onSaved={(id) => { setEditing(null); invalidateListCache(MODULE); refresh(); openRecord(id); }}
        />
      )}
      {open && (
        <ShiftRecordDetailPanel record={open} onOpenRecord={(id) => openRecord(id)} canDelete={!!perms?.can_delete} canEdit={!!perms?.can_edit} onEdit={() => startEdit(open.id)} canGenerate={!!perms?.can_create} generating={generating} generateError={generateError} onGenerate={doGenerate} onClose={() => setOpen(null)} onDelete={() => setDeleteTarget({ id: open.id, display_id: open.display_id })} />
      )}
      {deleteTarget && (
        <ConfirmDialog
          title={`Delete ${deleteTarget.display_id}?`}
          message="This puts the materials back on Inventory and the pallets back in stock, and removes the FG pallets it created (refused if any was already picked or shipped). This cannot be undone."
          confirmLabel="Delete" danger onConfirm={doDelete} onCancel={() => setDeleteTarget(null)}
        />
      )}
      {deleteError && <ConfirmDialog title="Can't delete this record" message="" blockedNote={deleteError} onCancel={() => setDeleteError(null)} />}
    </>
  );
}
