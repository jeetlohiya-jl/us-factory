"use client";
import { useEffect, useMemo, useState } from "react";
import { api, ApiError } from "@/lib/api";
import type { GoodsOutwardDetail, SalesOrderSummary, SkuCode } from "@/lib/types";

/**
 * Goods Outward -- Sales orders on this record (migration 0141).
 * One record = one physical shipment = one packing list, and it can carry several sales orders (same customer). One sales order can
 * also be spread over several records: "Create another packing list" makes a new record for the trays not on any record yet.
 * Everything here goes through the API; the order summary (ordered / on records / remaining) is read from the sales_order_summary view.
 */
export default function SalesOrdersCard({
  record, canEdit, onChanged,
}: {
  record: GoodsOutwardDetail;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const [orders, setOrders] = useState<SalesOrderSummary[]>([]);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [skus, setSkus] = useState<SkuCode[]>([]);
  const [nf, setNf] = useState({ number: "", po: "", date: "", sku: "", trays: "" });
  const [loadTick, setLoadTick] = useState(0);

  useEffect(() => {
    let live = true;
    api.listSalesOrdersForCustomer(record.customer).then((r) => { if (live) setOrders(r); }).catch(() => { if (live) setOrders([]); });
    return () => { live = false; };
  }, [record.customer, record.line_items, loadTick]);

  useEffect(() => {
    if (!showNew || skus.length) return;
    api.skuCodes().then(setSkus).catch(() => setSkus([]));
  }, [showNew, skus.length]);

  const onRecord = useMemo(() => {
    const m = new Map<string, { id: string; number: string; po: string | null; trays: number; picked: boolean }>();
    for (const li of record.line_items) {
      if (!li.sales_order_id) continue;
      const cur = m.get(li.sales_order_id) ?? { id: li.sales_order_id, number: li.sales_order_number || "—", po: li.sales_order_customer_po, trays: 0, picked: false };
      cur.trays += li.ship_trays ?? li.po_trays ?? 0;
      cur.picked = cur.picked || li.picks.length > 0;
      m.set(li.sales_order_id, cur);
    }
    return Array.from(m.values());
  }, [record.line_items]);
  const summaryById = useMemo(() => new Map(orders.map((o) => [o.id, o])), [orders]);
  const available = orders.filter((o) => !onRecord.some((x) => x.id === o.id));

  async function run(fn: () => Promise<string | void>) {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const m = await fn();
      if (m) setMsg(m);
      setLoadTick((t) => t + 1);
    } catch (e) {
      setErr(e instanceof ApiError || e instanceof Error ? e.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }

  const noOrders = onRecord.length === 0 && !canEdit;
  if (noOrders) return null;

  return (
    <div className="detail-card">
      <h3>Sales Orders on this Packing List</h3>
      {err && <div className="error-banner" style={{ marginBottom: 8 }}>{err}</div>}
      {msg && <div className="hint-text" style={{ display: "block", color: "var(--green, #1f6b3a)", fontWeight: 700, marginBottom: 8 }}>{msg}</div>}
      {onRecord.length === 0 ? (
        <div className="hint-text">No sales order is linked to this record yet.</div>
      ) : (
        <table className="qc-obs-table">
          <thead>
            <tr><th>Sales Order</th><th>Customer PO</th><th>Trays here</th><th>Ordered</th><th>Not yet on a record</th><th>Records</th><th style={{ width: 230 }} /></tr>
          </thead>
          <tbody>
            {onRecord.map((o) => {
              const s = summaryById.get(o.id);
              return (
                <tr key={o.id}>
                  <td className="mono">{o.number}</td>
                  <td className="mono">{o.po || "—"}</td>
                  <td>{o.trays.toLocaleString()}</td>
                  <td>{s ? s.ordered_trays.toLocaleString() : "—"}</td>
                  <td>{s ? s.remaining_trays.toLocaleString() : "—"}</td>
                  <td>{s?.shipment_numbers || "—"}</td>
                  <td style={{ textAlign: "right" }}>
                    {canEdit && s && s.remaining_trays > 0 && (
                      <button className="btn btn-ghost" disabled={busy} title="A new Goods Outward record (its own packing list) for the trays not on any record yet"
                        onClick={() => {
                          if (!window.confirm(`Create another Goods Outward record for the ${s.remaining_trays.toLocaleString()} trays of ${o.number} that are not on any record yet?`)) return;
                          void run(async () => {
                            const r = await api.createGoodsOutwardForRemaining(o.id);
                            onChanged();
                            return `Created Goods Outward record ${r.shipment_number} (open it from the list to print its packing list).`;
                          });
                        }}>
                        Another packing list ({s.remaining_trays.toLocaleString()})
                      </button>
                    )}
                    {canEdit && !o.picked && (
                      <button className="btn btn-ghost" disabled={busy} onClick={() => {
                        if (!window.confirm(`Take ${o.number} off this record? Its trays go back to "not yet on a record".`)) return;
                        void run(async () => { await api.removeSalesOrderFromGoodsOutward(record.id, o.id); onChanged(); return `${o.number} removed.`; });
                      }}>Remove</button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {canEdit && (
        <div style={{ marginTop: 12 }}>
          <div className="form-grid">
            <div className="field" style={{ gridColumn: "1 / -1" }}>
              <label>Add a sales order to this packing list</label>
              <div style={{ display: "flex", gap: 8 }}>
                <select value={pick} onChange={(e) => setPick(e.target.value)} style={{ flex: 1 }}>
                  <option value="">Select a sales order ({record.customer})…</option>
                  {available.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.sales_order_number}{o.customer_po ? ` · PO ${o.customer_po}` : ""} · {o.ordered_trays.toLocaleString()} trays
                      {o.shipment_numbers ? ` · on ${o.shipment_numbers}` : " · not on a record"}
                    </option>
                  ))}
                </select>
                <button className="btn btn-primary" disabled={busy || !pick} onClick={() => {
                  void run(async () => {
                    const r = await api.addSalesOrderToGoodsOutward(record.id, pick);
                    setPick("");
                    onChanged();
                    return r.moved_lines || r.new_lines
                      ? `Added. ${r.moved_lines ? `${r.moved_lines} line(s) moved here from another record${r.records_removed ? " (the empty record was deleted)" : ""}. ` : ""}${r.new_lines ? `${r.new_lines} new line(s) created.` : ""}`
                      : "Added.";
                  });
                }}>Add</button>
              </div>
              <div className="hint-text" style={{ margin: "4px 0 0" }}>
                Trays of that order that are not picked yet move onto this record. Pallets already picked stay where they are.
              </div>
            </div>
          </div>
          <button className="btn btn-ghost" style={{ marginTop: 8 }} onClick={() => setShowNew((v) => !v)}>{showNew ? "Cancel new sales order" : "+ New sales order (not from Zoho)"}</button>
          {showNew && (
            <div className="form-grid" style={{ marginTop: 8 }}>
              <div className="field"><label>Sales Order No.</label><input value={nf.number} onChange={(e) => setNf({ ...nf, number: e.target.value })} /></div>
              <div className="field"><label>Customer PO</label><input value={nf.po} onChange={(e) => setNf({ ...nf, po: e.target.value })} /></div>
              <div className="field"><label>PO Date</label><input type="date" value={nf.date} onChange={(e) => setNf({ ...nf, date: e.target.value })} /></div>
              <div className="field">
                <label>SKU</label>
                <select value={nf.sku} onChange={(e) => setNf({ ...nf, sku: e.target.value })}>
                  <option value="">Select…</option>
                  {skus.map((s) => <option key={s.id} value={s.id}>{s.code}</option>)}
                </select>
              </div>
              <div className="field"><label>Trays ordered</label><input type="number" min={1} value={nf.trays} onChange={(e) => setNf({ ...nf, trays: e.target.value })} /></div>
              <div className="field" style={{ alignSelf: "end" }}>
                <button className="btn btn-primary" disabled={busy || !nf.number.trim() || !nf.sku || !(Number(nf.trays) > 0)} onClick={() => {
                  void run(async () => {
                    const so = await api.createSalesOrder({
                      customer: record.customer, sales_order_number: nf.number.trim(), customer_po: nf.po.trim() || null,
                      po_date: nf.date || null, lines: [{ sku_code_id: nf.sku, ordered_trays: Number(nf.trays) }],
                    });
                    await api.addSalesOrderToGoodsOutward(record.id, so.id);
                    setNf({ number: "", po: "", date: "", sku: "", trays: "" });
                    setShowNew(false);
                    onChanged();
                    return `${so.sales_order_number} created and added.`;
                  });
                }}>Create &amp; add</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
