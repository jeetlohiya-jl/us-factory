"use client";
import { useCallback, useEffect, useState } from "react";
import { useProduct } from "@/lib/productContext";
import { api } from "@/lib/api";
import { useMe } from "@/lib/useMe";
import type { Category, QuantityUnit, SkuCode, SkuVersion } from "@/lib/types";
import { useExtraCategories } from "@/lib/categories";
import { QUANTITY_UNITS, skuFamily } from "@/lib/types";
import { MODULE_NAMES, T } from "@/lib/terms";
import { unitLabel } from "@/lib/units";

// Production Details reference attributes (migration 0013) -- entered once
// here per SKU Version, then autopopulated (never re-entered) on every
// Production record that uses that version. Field order/labels match the
// prototype's per-machine "Production Details" table exactly.
// 2026-09-25 -- "Total No. of Pcs/Pallet" is no longer manually entered
// here: it's mechanically determined by Trays/Sleeve x Sleeve/Combo (the
// same relationship the Packing List's own Trays/Combo column derives),
// so typing it separately just risked drifting out of sync. It's
// computed live in the modal below and saved automatically -- see
// computeTotalPcsPerPallet. Case Type is dropped entirely (no longer
// tracked anywhere).
const PROD_DETAIL_FIELDS: { key: keyof SkuVersion; label: string; numeric?: boolean }[] = [
  { key: "prod_weight", label: "Weight" },
  { key: "prod_pcs_per_sleeve", label: "Trays/Sleeve" },
  { key: "prod_sleeve_per_case", label: "Sleeve/Combo" },
  { key: "prod_total_pallets", label: "Total Quantity", numeric: true },
  { key: "prod_target_shots", label: "Target Shots" },
  { key: "prod_pad_type", label: "Pad Type" },
  { key: "prod_pad_color", label: "Pad Color" },
  // 2026-09-25 -- Packing List packaging specs (migration 0058). Not used
  // by Production's own table -- read only by the Goods Outward "Print
  // Packing List" step (packing_list_service.generate_packing_list_pdf).
  { key: "hs_code", label: "HS Code" },
  { key: "case_size", label: "Case Size (inch)" },
  // Not used by Production's own table -- read only by IPQC's
  // autopopulation (Dimensions of Pad, Absorption Rate), off this same
  // per-SKU-Version reference data (migration 0015).
  { key: "prod_dimensions", label: "Dimensions of Pad" },
  { key: "prod_absorption_rate", label: "Absorption Rate" },
];

// Falcon only (migration 0086) -- lamination-machine attributes,
// entered once per SKU Version here and auto-populated on Production.
const INDIA_PROD_DETAIL_FIELDS: { key: keyof SkuVersion; label: string; options?: string[] }[] = [
  { key: "prod_mould_number", label: "Mould Number" },
  { key: "prod_design", label: "Design (Old / New)", options: ["Old", "New"] },
  { key: "prod_liner_thickness", label: "Liner Thickness" },
];

function computeTotalPcsPerPallet(form: ProdDetailsForm): number | null {
  const trays = Number((form.prod_pcs_per_sleeve || "").trim());
  const sleeves = Number((form.prod_sleeve_per_case || "").trim());
  if (!trays || !sleeves || !Number.isFinite(trays) || !Number.isFinite(sleeves)) return null;
  return trays * sleeves;
}

type ProdDetailsForm = Partial<Record<string, string>>;

/** Falcon: pick the films and pads that go with a tray SKU. */
function CompatibleMaterialsModal({
  tray, options, selected, onClose, onSave,
}: {
  tray: SkuCode;
  options: SkuCode[];
  selected: string[];
  onClose: () => void;
  onSave: (ids: string[]) => Promise<void>;
}) {
  const [ids, setIds] = useState<string[]>(selected);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = (id: string) => setIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  async function handleSave() {
    setSaving(true); setError(null);
    try { await onSave(ids); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : "Failed to save"); }
    finally { setSaving(false); }
  }
  const group = (cat: string, title: string) => {
    const list = options.filter((m) => m.category === cat).sort((a, b) => a.code.localeCompare(b.code));
    return (
      <div className="field" style={{ marginBottom: 12 }}>
        <label>{title}</label>
        {list.length === 0 ? <div className="hint-text">No active {title.toLowerCase()} SKUs yet.</div> : list.map((m) => (
          <label key={m.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 400 }}>
            <input type="checkbox" checked={ids.includes(m.id)} onChange={() => toggle(m.id)} />
            {m.code}{m.description ? <span className="hint-text"> — {m.description}</span> : null}
          </label>
        ))}
      </div>
    );
  };
  return (
    <>
      <div className="panel-overlay open" onClick={onClose} />
      <div className="side-panel open">
        <div className="sp-head">
          <div>
            <h2>Compatible Film / Pad</h2>
            <div className="sub mono">{tray.code}</div>
          </div>
          <button className="sp-close" onClick={onClose}>×</button>
        </div>
        <div className="sp-body">
          <div className="hint-text" style={{ marginBottom: 12 }}>Tick the films and pads that can be used with this tray.</div>
          {group("film", "Film")}
          {group("pad", "Pad")}
          {error && <div className="error-banner">{error}</div>}
        </div>
        <div className="sp-foot">
          <button className="btn btn-ghost" disabled={saving} onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={saving} onClick={handleSave}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </>
  );
}

function SkuVersionDetailsModal({
  skuCode, version, onClose, onSave,
}: {
  skuCode: string;
  version: SkuVersion;
  onClose: () => void;
  onSave: (patch: Record<string, string | number | null>) => Promise<void>;
}) {
  const isIndia = useProduct() === "falcon";
  // Factory: no Trays/Sleeve or Sleeve/Combo -- Trays per Pallet is entered directly (it is what Shift Record and Goods Outward use).
  const FACTORY_FIELDS = [
    ...PROD_DETAIL_FIELDS.filter((f) => f.key !== "prod_pcs_per_sleeve" && f.key !== "prod_sleeve_per_case"),
  ];
  FACTORY_FIELDS.splice(1, 0, { key: "prod_total_pcs_per_pallet", label: "Trays per Pallet", numeric: true });
  const fields: { key: keyof SkuVersion; label: string; numeric?: boolean; options?: string[] }[] = isIndia
    ? [PROD_DETAIL_FIELDS[0], ...INDIA_PROD_DETAIL_FIELDS, ...PROD_DETAIL_FIELDS.slice(1)]
    : FACTORY_FIELDS;
  const [form, setForm] = useState<ProdDetailsForm>(() => {
    const init: ProdDetailsForm = {};
    for (const f of fields) init[f.key] = version[f.key] != null ? String(version[f.key]) : "";
    return init;
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSave() {
    setSaving(true);
    setError(null);
    try {
      const patch: Record<string, string | number | null> = {};
      for (const f of fields) {
        const raw = (form[f.key] || "").trim();
        patch[f.key] = raw === "" ? null : (f.numeric ? Number(raw) : raw);
      }
      // 2026-09-25 -- no longer a PROD_DETAIL_FIELDS-driven input; always
      // derived from Trays/Sleeve x Sleeve/Combo, see computeTotalPcsPerPallet.
      if (isIndia) patch.prod_total_pcs_per_pallet = computeTotalPcsPerPallet(form);
      await onSave(patch);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save Production Details");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="panel-overlay open" onClick={onClose} />
      <div className="side-panel open">
        <div className="sp-head">
          <div>
            <h2>Production Details</h2>
            <div className="sub mono">{skuCode} · {version.version}</div>
          </div>
          <button className="sp-close" onClick={onClose}>×</button>
        </div>
        <div className="sp-body">
          {fields.map((f) => (
            <div key={f.key}>
              <div className="field">
                <label>{f.label}</label>
                {f.options ? (
                  <select value={form[f.key] || ""} onChange={(e) => setForm((prev) => ({ ...prev, [f.key]: e.target.value }))}>
                    <option value="">—</option>
                    {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : (
                  <input
                    type={f.numeric ? "number" : "text"}
                    value={form[f.key] || ""}
                    onChange={(e) => setForm((prev) => ({ ...prev, [f.key]: e.target.value }))}
                  />
                )}
              </div>
              {isIndia && f.key === "prod_sleeve_per_case" && (
                <div className="field">
                  <label>Total No. of Pcs/Pallet</label>
                  <div className="readonly-val">
                    {computeTotalPcsPerPallet(form)?.toLocaleString() ?? "— enter Trays/Sleeve and Sleeve/Combo —"}
                  </div>
                </div>
              )}
            </div>
          ))}
          {error && <div className="error-banner">{error}</div>}
        </div>
        <div className="sp-foot">
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={saving} onClick={handleSave}>{saving ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </>
  );
}

// An SKU belongs to a material FAMILY, not a stage (migration 0049): one
// Tray SKU (e.g. 3P) serves RM, LNP Tray and FG -- the stage is
// chosen on each record, never here.
const MATERIAL_LABELS: Record<string, string> = {
  tray: "Tray (RM / LNP Tray / FG)", film: "Film", pad: "Soaker Pad", polybag: "Polybag", cfb: "CFB", glue: "Glue",
  corner_protector: "Corner Protector",
};
const MANAGED_CATEGORIES: Category[] = ["tray", "film", "pad", "polybag", "cfb", "glue", "corner_protector"];
const MATERIAL_SHORT: Record<string, string> = { ...MATERIAL_LABELS, tray: "Tray" };

/**
 * Admin screen for the per-category SKU Name + Version master list backing
 * every SKU picker in the app (Inward Vehicle Inspection line items, Inward
 * QC, RM/FG QR Generation filters). Mirrors /vendors: same permission gate
 * (inward_vehicle_inspection's can_edit), same active/inactive pattern.
 */
export default function SkusPage() {
  // Corner Protector is an Falcon material (it has an inward QC report).
  const isUs = useProduct() === "falcon";
  const me = useMe();
  const perms = me?.permissions.inward_vehicle_inspection;
  const canEdit = !!perms?.can_edit;

  const [skus, setSkus] = useState<SkuCode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<Category>("tray");
  const extraCats = useExtraCategories();
  const [newDescription, setNewDescription] = useState("");
  const [newCode, setNewCode] = useState("");
  const [newSkuCode, setNewSkuCode] = useState("");
  const [newInitialVersion, setNewInitialVersion] = useState("");
  const [showInactive, setShowInactive] = useState(false);
  const [newVersionBySkuId, setNewVersionBySkuId] = useState<Record<string, string>>({});
  const [detailsTarget, setDetailsTarget] = useState<{ skuCode: string; version: SkuVersion } | null>(null);
  // Falcon: compatible film / pad per tray SKU
  const [compat, setCompat] = useState<{ tray_sku_code_id: string; material_sku_code_id: string }[]>([]);
  const [compatTarget, setCompatTarget] = useState<SkuCode | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setSkus(await api.skus({ includeInactive: true }));
      if (isUs) setCompat(await api.skuCompatibleMaterials().catch(() => []));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load SKUs");
    } finally {
      setLoading(false);
    }
  }, [isUs]);

  useEffect(() => { refresh(); }, [refresh]);

  async function handleAddSku() {
    const code = newCode.trim();
    if (!code) return;
    setError(null);
    try {
      const created = await api.createSku(category, code);
      // SKU Code (a separate, alphanumeric field from both SKU Name above
      // and the numeric-only Batch Number further down this same table --
      // "my sku code has numbers and alphabets : batch number is onky the
      // numbers without the alphabet") and initial Version(s) are both
      // optional and both reuse the exact same updateSku/addSkuVersion
      // calls their table row controls already use -- not new concepts,
      // just available at creation time too instead of requiring a second
      // trip to the table. Versions may be a comma-separated list so more
      // than one can be added in one go.
      const skuCode = newSkuCode.trim();
      const description = newDescription.trim();
      if (skuCode || description) {
        await api.updateSku(created.id, { sku_code: skuCode || null, description: description || null });
      }
      const initialVersions = newInitialVersion.split(",").map((v) => v.trim()).filter(Boolean);
      for (const v of initialVersions) {
        await api.addSkuVersion(created.id, v);
      }
      setNewCode("");
      setNewSkuCode("");
      setNewDescription("");
      setNewInitialVersion("");
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to add SKU");
    }
  }

  async function handleDescriptionChange(s: SkuCode, value: string) {
    try {
      await api.updateSku(s.id, { description: value.trim() || null });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update SKU");
    }
  }

  async function toggleSkuActive(s: SkuCode) {
    try {
      await api.updateSku(s.id, { is_active: !s.is_active });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update SKU");
    }
  }

  async function handleBatchNumberChange(s: SkuCode, value: string) {
    const batch_number = value.trim() || null;
    try {
      await api.updateSku(s.id, { batch_number });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update SKU");
    }
  }

  async function handleSkuCodeChange(s: SkuCode, value: string) {
    const sku_code = value.trim() || null;
    try {
      await api.updateSku(s.id, { sku_code });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update SKU");
    }
  }

  // 2026-09-30 -- fallback unit used only when a Zoho-synced line doesn't
  // carry a usable unit of its own (see migration 0077 -- some Zoho Items
  // have no Unit set at all, which no text-mapping fix can work around).
  async function handleDefaultUnitChange(s: SkuCode, value: string) {
    const default_unit = (value || null) as QuantityUnit | null;
    try {
      await api.updateSku(s.id, { default_unit });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update SKU");
    }
  }

  async function handleDeleteSku(s: SkuCode) {
    if (!confirm(`Delete "${s.code}" and all its versions? This cannot be undone.`)) return;
    try {
      await api.deleteSku(s.id);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete SKU");
    }
  }

  async function handleAddVersion(skuId: string) {
    const version = (newVersionBySkuId[skuId] || "").trim();
    if (!version) return;
    setError(null);
    try {
      await api.addSkuVersion(skuId, version);
      setNewVersionBySkuId((prev) => ({ ...prev, [skuId]: "" }));
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to add version");
    }
  }

  async function toggleVersionActive(versionId: string, isActive: boolean) {
    try {
      await api.updateSkuVersion(versionId, { is_active: !isActive });
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update version");
    }
  }

  async function handleDeleteVersion(versionId: string, version: string) {
    if (!confirm(`Delete version "${version}"?`)) return;
    try {
      await api.deleteSkuVersion(versionId);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to delete version");
    }
  }

  const visible = skus.filter((s) => showInactive || s.is_active);

  return (
    <>
      <div className="page-head2">
        <div>
          <h1>{MODULE_NAMES.skus}</h1>
          <div className="desc">One SKU per product — a Tray SKU (e.g. 3P) is used for RM, LNP Tray and FG alike.</div>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}

      {canEdit && (
        <div className="card" style={{ marginBottom: 20, padding: 18 }}>
          <div className="section-label">Add {T.sku}</div>
          <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
            <div className="field" style={{ maxWidth: 200 }}>
              <label>Material</label>
              <select value={category} onChange={(e) => setCategory(e.target.value as Category)}>
                {MANAGED_CATEGORIES.filter((c) => isUs || c !== "corner_protector").map((c) => <option key={c} value={c}>{MATERIAL_LABELS[c]}</option>)}
                {extraCats.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </div>
            <div className="field" style={{ flex: 1, minWidth: 220 }}>
              <label>{T.sku}</label>
              <input
                value={newCode} placeholder="e.g. 3P"
                onChange={(e) => setNewCode(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddSku()}
              />
            </div>
            <div className="field" style={{ minWidth: 140 }}>
              <label>{T.skuCode} (optional)</label>
              <input
                className="mono" value={newSkuCode} placeholder="e.g. CMP0003P"
                onChange={(e) => setNewSkuCode(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddSku()}
              />
            </div>
            <div className="field" style={{ flex: 2, minWidth: 260 }}>
              <label>Name (optional)</label>
              <input
                value={newDescription} placeholder="e.g. Cirkla Fiber Overwrap 3P Tray - Processor"
                onChange={(e) => setNewDescription(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddSku()}
              />
            </div>
            <div className="field" style={{ minWidth: 160 }}>
              <label>Version(s) (optional)</label>
              <input
                value={newInitialVersion} placeholder="e.g. R7"
                onChange={(e) => setNewInitialVersion(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddSku()}
              />
            </div>
            <button className="btn btn-primary" disabled={!newCode.trim()} onClick={handleAddSku}>+ Add {T.sku}</button>
          </div>
        </div>
      )}

      <div className="toolbar">
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5 }}>
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
          Show inactive SKUs
        </label>
        <div className="showing-count">{loading ? "Loading…" : `${visible.length} SKU${visible.length === 1 ? "" : "s"}`}</div>
      </div>

      <div className="card card-flush">
        <table className="data">
          <thead><tr><th>Material</th><th>{T.sku}</th><th>{T.skuCode}</th><th>Default Unit</th><th>Name</th><th>Batch Number</th><th>Versions</th>{isUs && <th>Compatible Film / Pad</th>}<th>Status</th><th></th></tr></thead>
          <tbody>
            {visible.length === 0 ? (
              <tr className="empty-row"><td colSpan={isUs ? 10 : 9}>{loading ? "Loading…" : "No SKUs yet — add one above."}</td></tr>
            ) : (
              visible.map((s) => (
                <tr key={s.id}>
                  <td>{MATERIAL_SHORT[skuFamily(s.category)] || s.category}</td>
                  <td className="mono">{s.code}</td>
                  <td>
                    {canEdit ? (
                      <input
                        className="mono" style={{ width: 100 }} placeholder="e.g. SC-4821A" defaultValue={s.sku_code || ""}
                        onBlur={(e) => e.target.value !== (s.sku_code || "") && handleSkuCodeChange(s, e.target.value)}
                      />
                    ) : (s.sku_code || "—")}
                  </td>
                  <td title="Used only when a Zoho-synced line doesn't carry its own unit">
                    {canEdit ? (
                      <select value={s.default_unit || ""} onChange={(e) => handleDefaultUnitChange(s, e.target.value)}>
                        <option value="">—</option>
                        {QUANTITY_UNITS.map((u) => <option key={u} value={u}>{unitLabel(u)}</option>)}
                      </select>
                    ) : (s.default_unit || "—")}
                  </td>
                  <td>
                    {canEdit ? (
                      <input
                        style={{ minWidth: 220 }} placeholder="Full name" defaultValue={s.description || ""}
                        onBlur={(e) => e.target.value !== (s.description || "") && handleDescriptionChange(s, e.target.value)}
                      />
                    ) : (s.description || "—")}
                  </td>
                  <td>
                    {canEdit ? (
                      <input
                        className="mono" style={{ width: 80 }} placeholder="e.g. 03170" defaultValue={s.batch_number || ""}
                        onBlur={(e) => e.target.value !== (s.batch_number || "") && handleBatchNumberChange(s, e.target.value)}
                      />
                    ) : (s.batch_number || "—")}
                  </td>
                  <td>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                      {s.versions.filter((v) => showInactive || v.is_active).map((v) => (
                        <span key={v.id} className={`badge ${v.is_active ? "accepted" : "draft"}`} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          {v.version}
                          {canEdit && (
                            <>
                              <a style={{ cursor: "pointer", opacity: 0.7 }} onClick={() => setDetailsTarget({ skuCode: s.code, version: v })}>
                                Details
                              </a>
                              <a style={{ cursor: "pointer", opacity: 0.7 }} onClick={() => toggleVersionActive(v.id, v.is_active)}>
                                {v.is_active ? "⏸" : "▶"}
                              </a>
                              <a style={{ cursor: "pointer", opacity: 0.7, color: "var(--red)" }} onClick={() => handleDeleteVersion(v.id, v.version)}>✕</a>
                            </>
                          )}
                        </span>
                      ))}
                      {canEdit && (
                        <span style={{ display: "flex", gap: 4 }}>
                          <input
                            style={{ width: 70, fontSize: 12 }}
                            placeholder="+ Version"
                            value={newVersionBySkuId[s.id] || ""}
                            onChange={(e) => setNewVersionBySkuId((prev) => ({ ...prev, [s.id]: e.target.value }))}
                            onKeyDown={(e) => e.key === "Enter" && handleAddVersion(s.id)}
                          />
                          <a className="btn-tertiary" style={{ cursor: "pointer" }} onClick={() => handleAddVersion(s.id)}>Add</a>
                        </span>
                      )}
                    </div>
                  </td>
                  {isUs && (
                    <td>
                      {skuFamily(s.category) === "tray" ? (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                          {compat.filter((c) => c.tray_sku_code_id === s.id).map((c) => skus.find((m) => m.id === c.material_sku_code_id)).filter((m): m is SkuCode => !!m)
                            .sort((a, b) => a.code.localeCompare(b.code)).map((m) => <span key={m.id} className="badge draft">{m.code}</span>)}
                          {compat.every((c) => c.tray_sku_code_id !== s.id) && <span className="hint-text">none set</span>}
                          {canEdit && <a className="btn-tertiary" style={{ cursor: "pointer" }} onClick={() => setCompatTarget(s)}>Edit</a>}
                        </div>
                      ) : "—"}
                    </td>
                  )}
                  <td><span className={`badge ${s.is_active ? "accepted" : "draft"}`}>{s.is_active ? "Active" : "Inactive"}</span></td>
                  <td style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                    {canEdit && (
                      <>
                        <a className="btn-tertiary" style={{ cursor: "pointer" }} onClick={() => toggleSkuActive(s)}>
                          {s.is_active ? "Deactivate" : "Reactivate"}
                        </a>
                        <a className="btn-tertiary" style={{ cursor: "pointer", color: "var(--red)" }} onClick={() => handleDeleteSku(s)}>
                          Delete
                        </a>
                      </>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {compatTarget && (
        <CompatibleMaterialsModal
          tray={compatTarget}
          options={skus.filter((m) => m.is_active && (m.category === "film" || m.category === "pad"))}
          selected={compat.filter((c) => c.tray_sku_code_id === compatTarget.id).map((c) => c.material_sku_code_id)}
          onClose={() => setCompatTarget(null)}
          onSave={async (ids) => { await api.setSkuCompatibleMaterials(compatTarget.id, ids); await refresh(); }}
        />
      )}

      {detailsTarget && (
        <SkuVersionDetailsModal
          skuCode={detailsTarget.skuCode}
          version={detailsTarget.version}
          onClose={() => setDetailsTarget(null)}
          onSave={async (patch) => {
            await api.updateSkuVersion(detailsTarget.version.id, patch);
            refresh();
          }}
        />
      )}
    </>
  );
}
