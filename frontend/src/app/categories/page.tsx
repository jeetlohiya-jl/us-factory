"use client";
import { useState } from "react";
import { useMe } from "@/lib/useMe";
import { useProduct } from "@/lib/productContext";
import { addCategory, setCategoryActive, useCategories } from "@/lib/categories";

/**
 * Setup > Categories. The material categories used by SKUs, Vendors and Goods Receipt. The built-in ones are fixed;
 * add a new one here (or let the Zoho PO sync add it when a PO brings an item from a category we don't have yet).
 */
export default function CategoriesPage() {
  const me = useMe();
  const isFactory = useProduct() === "factory";
  const canEdit = !!(isFactory ? me?.permissions.goods_receipt?.can_edit : me?.permissions.inward_vehicle_inspection?.can_edit);
  const cats = useCategories();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    const n = name.trim();
    if (!n) return;
    setBusy(true); setError(null);
    try { await addCategory(n); setName(""); } catch (e) { setError(e instanceof Error ? e.message : "Could not add the category"); } finally { setBusy(false); }
  }
  async function toggle(key: string, active: boolean) {
    setError(null);
    try { await setCategoryActive(key, active); } catch (e) { setError(e instanceof Error ? e.message : "Could not update the category"); }
  }

  return (
    <>
      <div className="page-head2">
        <div>
          <h1>Categories</h1>
          <div className="desc">Material categories for SKUs and Vendors. A new category can be added here, or is added automatically when a Zoho PO brings an item whose category we don&apos;t have yet. New categories are stocked in Inventory like Pallets and PPE; they have no QC form.</div>
        </div>
      </div>
      {error && <div className="error-banner">{error}</div>}
      {canEdit && (
        <div className="card" style={{ marginBottom: 20, padding: 18 }}>
          <div className="section-label">Add Category</div>
          <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
            <div className="field" style={{ flex: 1, minWidth: 220 }}>
              <label>Category Name</label>
              <input value={name} placeholder="e.g. Wooden Crates" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
            </div>
            <button className="btn btn-primary" disabled={busy || !name.trim()} onClick={add}>Add</button>
          </div>
        </div>
      )}
      <div className="card card-flush">
        <table className="data">
          <thead><tr><th>Category</th><th>Type</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {!cats ? (
              <tr className="empty-row"><td colSpan={4}>Loading…</td></tr>
            ) : cats.map((c) => (
              <tr key={c.key}>
                <td>{c.label}</td>
                <td>{c.is_system ? "Built-in" : "Added"}</td>
                <td>{c.is_active ? "Active" : "Inactive"}</td>
                <td>{!c.is_system && canEdit && <button className="btn btn-ghost" onClick={() => toggle(c.key, !c.is_active)}>{c.is_active ? "Deactivate" : "Activate"}</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
