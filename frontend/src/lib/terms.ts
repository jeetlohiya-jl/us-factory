/**
 * The ONE source of display names across the Factory platform (and the US
 * Factory screens it shares). Every concept has exactly one name:
 *
 *   RM                      Raw Material -- the short form is the name, never spelled out
 *   FG                      Finished Goods -- likewise
 *   LNP Tray                never "LNP Tray" / "LNPG" / "LNPG"
 *   RM                      also the label for the "tray" category (see 2026-09-29 note below)
 *   SKU                     the product (e.g. 3P) -- never "SKU Name" / "SKU Code" for it
 *   SKU Code                only the item code (e.g. CMP0003P)
 *   Shipment Number         never "Shipment No."
 *   Pallet Number           never "Pallet ID"
 *   Quantity                never "Qty"
 *   RM Requisition          never "RM Consumption" / "Material Consumption"
 *   On Hold                 never "hold" / "Hold"
 *
 * 2026-09-25 -- LNP was renamed to LNP and the FG zone code was renamed to
 * FG platform-wide, including already-stored data (category values and
 * location zone codes/display_ids -- see migration 0057). Unlike most of
 * this file, that rename does reach the database and physical location QR
 * labels, which need reprinting; see migration 0057's header for the full
 * list of tables touched. "SKU Version" is no longer shown in the UI at all
 * (removed, not renamed) -- the constant is kept only for any internal code
 * that still needs the words for logic, not display.
 *
 * 2026-09-29 -- the "tray" category, previously labeled "Base Tray", is now
 * labeled plain "RM" (`T.baseTray`), on request, even though `T.rawMaterial`
 * is also "RM". This is an intentional exception to "every concept has
 * exactly one name": the two constants stay separate in code (`rawMaterial`
 * vs `baseTray`) so a future change to either doesn't have to touch the
 * other, but they render identically, so "RM" now appears both as the
 * general Raw Material label and as this one specific tray category. No
 * stored data changes: the "tray" category code and the "TRAY" location
 * zone code are untouched, this is a display-label-only rename.
 */

export const T = {
  rawMaterial: "RM",
  finishedGoods: "FG",
  baseTray: "RM",
  lnpTray: "LNP Tray",
  sku: "SKU",
  skus: "SKUs",
  skuCode: "SKU Code",
  skuVersion: "SKU Version",
  shipmentNumber: "Shipment Number",
  palletNumber: "Pallet Number",
  palletNumbers: "Pallet Numbers",
  quantity: "Quantity",
  location: "Location",
  machine: "Machine",
  category: "Category",
  vendor: "Vendor",
  customer: "Customer",
  poNumber: "PO Number",
  batchCode: "Batch Code",
  status: "Status",
} as const;

/** Module / screen names: sidebar, page headings, permissions. */
export const MODULE_NAMES = {
  goods_receipt: "Goods Receipt",
  inward_vehicle_inspection: "Inward Vehicle Inspection",
  inward_qc: "Inward QC",
  rm_qr_generation: `${T.rawMaterial} QR Generation`,
  rm_storage: `${T.rawMaterial} Storage`,
  material_consumption: `${T.rawMaterial} Requisition`,
  production: "Production",
  ipqc: "IPQC",
  rqc: "RQC",
  rqc_fg_qr: `RQC & ${T.finishedGoods} QR`,
  fg_qr_generation: `${T.finishedGoods} QR Generation`,
  fg_storage: `${T.finishedGoods} Storage`,
  customer_shipment: "Customer Shipment",
  shipment_picking: "Shipment Picking",
  goods_outward: "Goods Outward",
  outward_vehicle_inspection: "Outward Vehicle Inspection",
  inventory: "Inventory",
  inventory_update_stock: "Inventory — Update Stock",
  shift_record: "Shift Record",
  machine_downtime: "Machine Downtime",
  traceability: "Traceability",
  // Setup
  vendors: "Vendors",
  customers: "Customers",
  skus: T.skus,
  locations: "Locations",
  machines: "Machines",
  users: "Users",
  portfolio_access: "Portfolio Access",
} as const;

/** Category labels (database value -> name). "fgtray" is the legacy value
 * for LNP Tray; "fg" appears on finished-goods pallets. */
export const CATEGORY_LABELS: Record<string, string> = {
  tray: T.baseTray,
  lnp_tray: T.lnpTray,
  fgtray: T.lnpTray,
  film: "Film",
  corner_protector: "Corner Protector",
  pad: "Soaker Pad",
  polybag: "Polybag",
  cfb: "CFB",
  glue: "Glue",
  fg: T.finishedGoods,
  // 2026-09-30 -- non-RM secondary materials that sync into Goods Receipt
  // via Zoho the same way RM does, but never go through Inward Vehicle
  // Inspection / Inward QC (see INWARD_CATEGORY_LABELS in lib/types.ts,
  // which deliberately only covers the 7 QC categories -- these three are
  // display-only labels for everywhere else, e.g. GoodsReceiptDetailPanel).
  packaging: "Packaging",
  ppe: "PPE",
  pallet: "Pallets",
};
export const categoryLabel = (c: string | null | undefined): string => (c ? CATEGORY_LABELS[c] ?? c : "—");

/** Record status labels (database value -> name), shared by every module.
 * ("partial" / "received" differ per module -- Goods Receipt and Shipment
 * Picking label those in their own badges.) */
export const STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  pending: "Pending",
  saved: "Saved",
  approved: "Approved",
  accepted: "Approved",   // Inward QC's "accepted" = passed, same as everywhere else
  hold: "On Hold",
  onhold: "On Hold",
  rejected: "Rejected",
  completed: "Completed",
  inwarded: "Inwarded",
  generated: "Generated",
  picked: "Picked",
  shipped: "Shipped",
};
export const statusLabel = (s: string | null | undefined): string => (s ? STATUS_LABELS[s] ?? s.charAt(0).toUpperCase() + s.slice(1) : "—");
