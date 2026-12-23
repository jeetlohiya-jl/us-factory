"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useMe } from "@/lib/useMe";
import { cachedList, invalidateListCache, listCacheKey } from "@/lib/listCache";
import { useImmediateThenDebounced } from "@/lib/useImmediateThenDebounced";
import type { InventoryListItem, InventoryDetail, FgInventoryRow } from "@/lib/types";
import { useProduct } from "@/lib/productContext";
import InventoryDetailPanel from "@/components/inventory/InventoryDetailPanel";
import InventoryFormPanel from "@/components/inventory/InventoryFormPanel";
import InventoryUpdateStockPanel from "@/components/inventory/InventoryUpdateStockPanel";
import Pagination from "@/components/Pagination";
import { MODULE_NAMES } from "@/lib/terms";
import { invUnitLabel as unitLabel } from "@/lib/units";

const MODULE = "inventory";

/**
 * Inventory (2026-09-28) -- SKU-centric raw-material stock. The main
 * table is deliberately just SKU / SKU Code / UOM / Quantity (no Cirkla
 * Entity) -- opening a row is where the supplier/country/PO detail behind
 * that clubbed quantity lives (InventoryDetailPanel). Quantity here is
 * kept current automatically: every Goods Receipt container inward grows
 * the matching SKU's quantity (see migration 0059's
 * inventory_apply_receipt, called from goods_receipt_inward /
 * _inward_remaining) with no separate step needed on this screen.
 */
export default function InventoryPage() {
  const me = useMe();
  const perms = me?.permissions.inventory;
  const canUpdateStock = !!me?.permissions.inventory_update_stock?.can_edit;
  const isFactory = useProduct() === "factory";
  // FG heading (Factory): finished goods produced from Shift Records
  const [fg, setFg] = useState<FgInventoryRow[] | null>(null);
  const [fgError, setFgError] = useState<string | null>(null);
  useEffect(() => {
    if (!isFactory) return;
    let live = true;
    api.getFgInventory().then((r) => { if (live) setFg(r); }).catch((e) => { if (live) setFgError(e instanceof Error ? e.message : "Failed to load FG"); });
    return () => { live = false; };
  }, [isFactory]);

  const [items, setItems] = useState<InventoryListItem[]>([]);
  const [matchedCount, setMatchedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);

  const [showAdd, setShowAdd] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);
  const [openItem, setOpenItem] = useState<InventoryDetail | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const key = listCacheKey(MODULE, { search, page });
      const res = await cachedList(key, () => api.listInventory(search, page));
      setItems(res.items);
      setMatchedCount(res.matched_count);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load inventory");
    } finally {
      setLoading(false);
    }
  }, [search, page]);

  useImmediateThenDebounced(refresh, [refresh]);
  useEffect(() => setPage(1), [search]);

  const refreshAfterMutation = useCallback(() => {
    invalidateListCache(MODULE);
    refresh();
  }, [refresh]);

  async function openInventoryItem(id: string) {
    try {
      const item = await api.getInventoryItem(id);
      setOpenItem(item);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Failed to load inventory item");
    }
  }

  return (
    <>
      <div className="page-head2">
        <div>
          <h1>{MODULE_NAMES.inventory}</h1>
          <div className="desc">Raw-material stock on hand, clubbed by SKU across every supplier. Everything is counted in Pcs. Grows automatically as Goods Receipt containers are inwarded; use Update Stock to enter the current count, or Add Non-PO Items for stock with no PO.</div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            className="btn btn-secondary"
            disabled={!canUpdateStock}
            title={canUpdateStock ? undefined : "Update Stock is limited to admins. Ask an admin to allow it for you in Setup > Users."}
            onClick={() => setShowUpdate(true)}
          >Update Stock</button>
          <button className="btn btn-primary" disabled={!perms?.can_create} onClick={() => setShowAdd(true)}>Add Non-PO Items</button>
        </div>
      </div>

      <div className="toolbar">
        <div className="toolbar-left">
          <div className="search-box">
            <svg viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="1.8" /><path d="M21 21l-4.3-4.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
            <input type="text" placeholder="Search SKU, SKU Code…" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>
        <div className="showing-count">{loading ? "Loading…" : `Showing ${matchedCount} item${matchedCount === 1 ? "" : "s"}`}</div>
      </div>

      {loadError && <div className="error-banner">{loadError}</div>}

      {isFactory && (
        <div className="card card-flush" style={{ marginBottom: 16 }}>
          <h3 style={{ margin: "14px 16px 4px" }}>FG — Finished Goods</h3>
          <div className="hint-text" style={{ margin: "0 16px 8px" }}>
            Produced from Shift Records. Pallets with Open PO = pallets that open Goods Outward records still need to pick for that SKU. Pcs in Stock = FG pallets in storage plus Loose Pcs (the leftover that did not fill a whole pallet, carried into the next Shift Record). Hold Pcs are held back for quality and not yet released; they are not in stock.
          </div>
          {fgError && <div className="error-banner" style={{ margin: "0 16px 8px" }}>{fgError}</div>}
          <table className="data">
            <thead><tr><th>SKU</th><th>SKU Code</th><th>Pallets in Stock</th><th>Pallets with Open PO</th><th>Pcs in Stock</th><th>Loose Pcs</th><th>Hold Pcs</th><th>Last Produced</th></tr></thead>
            <tbody>
              {!fg || fg.length === 0 ? (
                <tr className="empty-row"><td colSpan={8}>{fg ? "No finished goods yet." : "Loading…"}</td></tr>
              ) : fg.map((r) => (
                <tr key={r.sku_code_id}>
                  <td>{r.sku}</td><td className="mono">{r.sku_code}</td>
                  <td>{r.pallets_in_stock.toLocaleString()}</td><td>{r.reserved.toLocaleString()}</td>
                  <td>{r.trays_in_stock.toLocaleString()}</td><td>{r.loose_trays.toLocaleString()}</td><td>{(r.hold_trays ?? 0).toLocaleString()}</td>
                  <td>{r.last_produced ? new Date(r.last_produced + "T00:00:00").toLocaleDateString() : "Not produced yet"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isFactory && <h3 style={{ margin: "0 0 8px" }}>Raw Materials</h3>}
      <div className="card card-flush">
        <table className="data">
          <thead><tr><th>SKU</th><th>SKU Code</th><th>UOM</th><th>Quantity</th><th>Date Updated</th></tr></thead>
          <tbody>
            {items.length === 0 ? (
              <tr className="empty-row"><td colSpan={5}>{loading ? "Loading…" : "No inventory items yet."}</td></tr>
            ) : (
              items.map((it) => (
                <tr key={it.id} style={{ cursor: "pointer" }} onClick={() => openInventoryItem(it.id)}>
                  <td>{it.sku}</td>
                  <td className="mono">{it.sku_code}</td>
                  <td>{unitLabel(it.uom)}</td>
                  <td>{it.quantity.toLocaleString()}</td>
                  <td>{it.updated_at ? new Date(it.updated_at).toLocaleDateString() : <span className="hint-text">No stock yet</span>}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <Pagination page={page} pageSize={50} matchedCount={matchedCount} onPageChange={setPage} loading={loading} />
      </div>

      {showAdd && (
        <InventoryFormPanel
          onClose={() => setShowAdd(false)}
          onSaved={() => { setShowAdd(false); refreshAfterMutation(); }}
        />
      )}

      {showUpdate && (
        <InventoryUpdateStockPanel
          onClose={() => setShowUpdate(false)}
          onSaved={() => { setShowUpdate(false); refreshAfterMutation(); }}
        />
      )}

      {openItem && (
        <InventoryDetailPanel
          item={openItem}
          canEdit={!!perms?.can_edit}
          onClose={() => setOpenItem(null)}
          onChanged={(updated) => { setOpenItem(updated); refreshAfterMutation(); }}
        />
      )}
    </>
  );
}
