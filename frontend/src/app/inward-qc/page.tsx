"use client";
import { useCloseOnOutside } from "@/lib/useCloseOnOutside";
import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { useMe } from "@/lib/useMe";
import { cachedList, invalidateListCache, listCacheKey } from "@/lib/listCache";
import { useImmediateThenDebounced } from "@/lib/useImmediateThenDebounced";
import type { QcDetail, QcListItem, QcManualCategory, QcMeta, SkuCode, QrGenerationDetail } from "@/lib/types";
import { TRAY_FAMILY_QC_CATEGORIES, QC_CATEGORY_LABELS } from "@/lib/types";
import MoreMenu from "@/components/inward-vehicle-inspection/MoreMenu";
import ConfirmDialog from "@/components/inward-vehicle-inspection/ConfirmDialog";
import CategoryPicker from "@/components/inward-qc/CategoryPicker";
import Wizard from "@/components/inward-qc/Wizard";
import RecordDetail from "@/components/inward-qc/RecordDetail";
import Pagination from "@/components/Pagination";
import QrGenerationPanel from "@/components/qr-generation/QrGenerationPanel";
import { useProduct } from "@/lib/productContext";
import { T, statusLabel } from "@/lib/terms";

const MODULE = "inward-qc";
// Reference data (checklist/sampling meta, SKU codes) barely ever changes --
// cache it much longer than the record list itself.
const REFERENCE_STALE_MS = 5 * 60_000;

const CATEGORY_LABELS = QC_CATEGORY_LABELS;

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = { draft: statusLabel("draft"), pending: statusLabel("pending"), accepted: statusLabel("accepted"), onhold: statusLabel("onhold") };
  return <span className={`badge ${status}`}>{map[status] || status}</span>;
}

export default function InwardQcPage() {
  return (
    <Suspense fallback={null}>
      <InwardQcPageContent />
    </Suspense>
  );
}

function InwardQcPageContent() {
  const me = useMe();
  const isUs = useProduct() === "falcon";
  const router = useRouter();
  const searchParams = useSearchParams();
  const [meta, setMeta] = useState<QcMeta | null>(null);
  const [skuCodes, setSkuCodes] = useState<SkuCode[]>([]);
  const [items, setItems] = useState<QcListItem[]>([]);
  const [matchedCount, setMatchedCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  useCloseOnOutside(filtersOpen, setFiltersOpen);
  const [fDate, setFDate] = useState("");
  const [fCategory, setFCategory] = useState("");
  const [fStatus, setFStatus] = useState("");
  const [page, setPage] = useState(1);

  const [showCategoryPicker, setShowCategoryPicker] = useState(false);
  const [wizardState, setWizardState] = useState<{ id: string; detail: QcDetail; isNew: boolean } | null>(null);
  const [detailState, setDetailState] = useState<QcDetail | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<QcListItem | null>(null);
  const [deleteBlockedMsg, setDeleteBlockedMsg] = useState<string | null>(null);
  // Falcon: RM QR panel for an approved record (asks how many QRs).
  const [qrState, setQrState] = useState<{ title: string; detail: QrGenerationDetail } | null>(null);

  const perms = me?.permissions.inward_qc;
  const activeFilterCount = (fDate ? 1 : 0) + (fCategory ? 1 : 0) + (fStatus ? 1 : 0);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const key = listCacheKey(MODULE, { search, status: fStatus, category: fCategory, date: fDate, page, pendingFirst: isUs ? "1" : "" });
      const res = await cachedList(key, () => api.listQc({ search, status: fStatus, category: fCategory, date: fDate, page, pendingFirst: isUs }));
      setItems(res.items);
      setMatchedCount(res.matched_count);
      setTotalCount(res.total_count);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load records");
    } finally {
      setLoading(false);
    }
  }, [search, fStatus, fCategory, fDate, page, isUs]);

  useEffect(() => {
    cachedList("inward-qc-meta:meta", () => api.qcMeta(), REFERENCE_STALE_MS).then(setMeta).catch(() => setMeta(null));
    cachedList("inward-qc-meta:skuCodes", () => api.skuCodes(), REFERENCE_STALE_MS).then(setSkuCodes).catch(() => setSkuCodes([]));
  }, []);

  useImmediateThenDebounced(refresh, [refresh]);

  useEffect(() => setPage(1), [search, fStatus, fCategory, fDate]);

  const refreshAfterMutation = useCallback(() => {
    invalidateListCache(MODULE);
    refresh();
  }, [refresh]);

  async function handleCategoryChosen(category: QcManualCategory) {
    try {
      const detail = await api.createQcDraft(category);
      setShowCategoryPicker(false);
      setWizardState({ id: detail.id, detail, isNew: true });
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to create record");
    }
  }

  const openDetail = useCallback(async (id: string) => {
    try {
      const detail = await api.getQc(id);
      setDetailState(detail);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load record");
    }
  }, []);

  // Deep-link support: RM/FG Storage Record's "Source Inward QC" link lands
  // here as /inward-qc?open=<id>. Open that record's detail panel on arrival,
  // then strip the query param so a refresh/back-nav doesn't re-open it.
  useEffect(() => {
    const openId = searchParams.get("open");
    if (openId) {
      openDetail(openId);
      router.replace("/inward-qc");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  async function openEdit(id: string) {
    try {
      const detail = await api.getQc(id);
      setDetailState(null);
      setWizardState({ id: detail.id, detail, isNew: false });
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load record");
    }
  }

  async function openQr(batchId: string, shipment: string) {
    try {
      const detail = await api.getRmQr(batchId);
      setDetailState(null);
      setQrState({ title: `RM QR · ${shipment}`, detail });
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load QR batch");
    }
  }

  async function generateQr(quantity?: number) {
    if (!qrState) return;
    const updated = await api.generateRmQr(qrState.detail.id, quantity);
    setQrState({ ...qrState, detail: updated });
    refreshAfterMutation();
  }

  function handleRowClick(item: QcListItem) {
    // "The user does NOT click + New Record to create this Tray QC. The user
    // simply opens the existing Pending Tray QC" — a still-Pending Tray QC
    // opens straight into the observation form; anything else opens the
    // read-only Record Details view (with Edit available from there / More menu).
    // Falcon: every Pending record was created from a Goods Receipt entry
    // and opens straight into its observations.
    if ((isUs || TRAY_FAMILY_QC_CATEGORIES.includes(item.category)) && item.status === "pending") {
      openEdit(item.id);
    } else {
      openDetail(item.id);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    try {
      await api.deleteQc(deleteTarget.id);
      setDeleteTarget(null);
      refreshAfterMutation();
    } catch (e) {
      setDeleteBlockedMsg(e instanceof ApiError ? e.message : (e instanceof Error ? e.message : "Failed to delete record"));
    }
  }

  if (!meta) {
    return <div className="loading-line">Loading…</div>;
  }

  return (
    <>
      <div className="page-head2">
        <div>
          <h1>Inward QC</h1>
          <div className="desc">{isUs
            ? "Inwarded Goods Receipt entries appear here as Pending. Upload the COA, complete the checks and approve, then generate the pallet QR codes."
            : "Every Inward QC record created to date, across LNP Tray, Soaker Pad, Polybag and CFB."}</div>
        </div>
        {/* Falcon: records appear here automatically (Pending) once a
            Goods Receipt entry is inwarded -- there is nothing to add by hand. */}
        {!isUs && (
          <button
            className="btn btn-primary"
            disabled={!perms || !perms.can_create}
            title={perms && !perms.can_create ? "Only users with Create permission can add new records." : ""}
            onClick={() => setShowCategoryPicker(true)}
          >
            + New Record
          </button>
        )}
      </div>

      <div className="toolbar">
        <div className="toolbar-left">
          <div className="search-box">
            <svg viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="1.8" /><path d="M21 21l-4.3-4.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
            <input type="text" placeholder="Search shipment no…" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="filter-pop-wrap">
            <button className={`filter-btn ${activeFilterCount ? "has-active" : ""}`} onClick={() => setFiltersOpen((v) => !v)}>
              Filters {activeFilterCount > 0 && <span className="filter-count">{activeFilterCount}</span>}
            </button>
            <div className={`filter-panel ${filtersOpen ? "open" : ""}`}>
              <div className="f-row"><label>Date</label><input type="date" value={fDate} onChange={(e) => setFDate(e.target.value)} /></div>
              <div className="f-row"><label>Category</label>
                <select value={fCategory} onChange={(e) => setFCategory(e.target.value)}>
                  <option value="">All</option>
                  {isUs && <option value="tray">{CATEGORY_LABELS.tray}</option>}
                  <option value="lnp_tray">LNP Tray</option>
                  {isUs && <option value="film">{CATEGORY_LABELS.film}</option>}
                  {isUs && <option value="corner_protector">{CATEGORY_LABELS.corner_protector}</option>}
                  <option value="pad">Soaker Pad</option>
                  <option value="polybag">Polybag</option>
                  <option value="cfb">CFB</option>
                  <option value="glue">Glue</option>
                </select>
              </div>
              <div className="f-row"><label>Status</label>
                <select value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
                  <option value="">All</option>
                  <option value="draft">Draft</option>
                  <option value="pending">Pending</option>
                  <option value="accepted">Approve</option>
                  <option value="onhold">On Hold</option>
                </select>
              </div>
              <div className="f-actions">
                <button className="btn-tertiary" onClick={() => { setFDate(""); setFCategory(""); setFStatus(""); }}>Clear all</button>
              </div>
            </div>
          </div>
        </div>
        <div className="showing-count">
          {loading ? "Loading…" : `Showing ${matchedCount} of ${totalCount} records`}
        </div>
      </div>

      {loadError && <div className="error-banner">{loadError}</div>}

      <div className="card card-flush">
        <table className="data">
          <thead>
            <tr><th>{T.shipmentNumber}</th><th>Category</th>{isUs && <th>{T.sku}</th>}<th>COA</th><th>Status</th><th>Date</th><th></th></tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr className="empty-row"><td colSpan={isUs ? 7 : 6}>{loading ? "Loading…" : "No records match your search/filters."}</td></tr>
            ) : (
              items.map((r) => (
                <tr key={r.id} className={r.status === "pending" ? "row-pending" : ""} style={{ cursor: "pointer" }} onClick={() => handleRowClick(r)}>
                  <td className="mono">{r.shipment_number}</td>
                  <td>{CATEGORY_LABELS[r.category]}</td>
                  {isUs && <td className="mono">{r.sku_code_snapshot || "—"}{r.sku_version_snapshot ? ` · ${r.sku_version_snapshot}` : ""}</td>}
                  <td>{r.coa_filename || "—"}</td>
                  <td><StatusBadge status={r.status} /></td>
                  <td>{new Date(r.created_at).toLocaleDateString()}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <MoreMenu
                      canEdit={!!perms?.can_edit}
                      canDelete={!!perms?.can_delete}
                      onEdit={() => openEdit(r.id)}
                      onDelete={() => setDeleteTarget(r)}
                    />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <Pagination page={page} pageSize={50} matchedCount={matchedCount} onPageChange={setPage} loading={loading} />
      </div>

      {showCategoryPicker && (
        <CategoryPicker onNext={handleCategoryChosen} onCancel={() => setShowCategoryPicker(false)} />
      )}

      {wizardState && perms && (
        <Wizard
          qcId={wizardState.id}
          initialDetail={wizardState.detail}
          meta={meta}
          skuCodes={skuCodes}
          permissions={perms}
          onClose={() => { setWizardState(null); refreshAfterMutation(); }}
          onSaved={refreshAfterMutation}
          onSubmitted={(d) => {
            // Failed the criteria -> straight to its Hold & Release record.
            if (d.status === "onhold") openDetail(d.id);
            // Approved -> straight on to "how many QR codes?" (Falcon).
            if (d.status === "accepted" && d.rm_qr_batch_id && me?.permissions.rm_qr_generation?.can_edit) {
              openQr(d.rm_qr_batch_id, d.shipment_number);
            }
          }}
          isNew={wizardState.isNew}
        />
      )}

      {detailState && (
        <RecordDetail
          detail={detailState}
          canEdit={!!perms?.can_edit}
          onClose={() => setDetailState(null)}
          onEdit={() => { const id = detailState.id; setDetailState(null); openEdit(id); }}
          onOpenQr={isUs ? (batchId) => openQr(batchId, detailState.shipment_number) : undefined}
        />
      )}

      {qrState && (
        <QrGenerationPanel
          title={qrState.title}
          detail={qrState.detail}
          canGenerate={!!me?.permissions.rm_qr_generation?.can_edit}
          onGenerate={generateQr}
          onClose={() => setQrState(null)}
        />
      )}

      {deleteTarget && !deleteBlockedMsg && (
        <ConfirmDialog
          title="Delete this record?"
          message={`This will permanently delete the Inward QC record for shipment "${deleteTarget.shipment_number}". This cannot be undone.`}
          confirmLabel="Delete"
          danger
          onConfirm={confirmDelete}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
      {deleteBlockedMsg && (
        <ConfirmDialog
          title="Can't delete this record"
          message=""
          blockedNote={deleteBlockedMsg}
          onCancel={() => { setDeleteBlockedMsg(null); setDeleteTarget(null); }}
        />
      )}
    </>
  );
}
