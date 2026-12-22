import { CATEGORY_LABELS } from "./terms";
// "tray" displays as "RM" and "lnp_tray" as "LNP Tray" -- together
// these are Inward Vehicle Inspection's "tray options" (renamed/expanded
// per the updated spec); "film" is a new material option alongside them.
// See components/inward-vehicle-inspection/Wizard.tsx's CATEGORY_LABELS.
export type Category = "tray" | "lnp_tray" | "film" | "pad" | "polybag" | "cfb" | "glue" | "corner_protector";
export type InspectionStatus = "draft" | "hold" | "approved";

// An Inward QC record auto-created from an approved Tray-family Vehicle
// Inspection carries the SAME category the inspection used ("tray" or
// "lnp_tray") -- it is never remapped to a different label, so the same
// category flows unchanged from Inward Vehicle Inspection all the way
// through Inward QC, Material Consumption, Production, QR Generation and
// Storage. "fgtray" is kept in this set only so QC records created before
// this passthrough existed still render/behave correctly; no new record is
// ever created with that value. Every place that used to special-case
// `category === "fgtray"` should check `TRAY_FAMILY_QC_CATEGORIES.includes(category)`
// instead, and every category label lookup should go through
// QC_CATEGORY_LABELS so "RM"/"LNP Tray" are never spelled a second,
// inconsistent way (the old "FG Non-Padded Tray" / "FG NonPadded Tray" /
// "LNPG" wording is retired).
export const TRAY_FAMILY_QC_CATEGORIES: string[] = ["tray", "lnp_tray", "fgtray"];

/** SKUs belong to a material FAMILY, not a stage: the same tray (3P) is a
 * RM when raw, an LNP Tray with film attached and FG once padded --
 * one SKU. Every SKU picker matches on family (migration 0049). */
export function skuFamily(category: string | null | undefined): string {
  return category && TRAY_FAMILY_QC_CATEGORIES.includes(category) ? "tray" : (category || "");
}
export function skuMatchesCategory(skuCategory: string | null | undefined, recordCategory: string | null | undefined): boolean {
  return !!recordCategory && skuFamily(skuCategory) === skuFamily(recordCategory);
}
// Inward material categories, in Falcon's Inward Vehicle Inspection
// order and wording (its Wizard.tsx CATEGORY_LABELS) -- used by Factory's
// Goods Receipt Category picker.
// Both come from the one central list (lib/terms.ts CATEGORY_LABELS).
export const INWARD_CATEGORY_LABELS: Record<Category, string> = {
  tray: CATEGORY_LABELS.tray, lnp_tray: CATEGORY_LABELS.lnp_tray, film: CATEGORY_LABELS.film,
  pad: CATEGORY_LABELS.pad, polybag: CATEGORY_LABELS.polybag, cfb: CATEGORY_LABELS.cfb, glue: CATEGORY_LABELS.glue,
  corner_protector: CATEGORY_LABELS.corner_protector,
};
export const QC_CATEGORY_LABELS: Record<string, string> = CATEGORY_LABELS;

export interface SkuVersion {
  id: string;
  version: string;
  is_active: boolean;
  // Production Details reference attributes (migration 0013) -- entered
  // once via the SKU Names admin screen, then autopopulated (never
  // re-entered) on every Production record that uses this version,
  // matching the prototype's SKU_PRODUCTION_DETAILS lookup.
  prod_weight?: string | null;
  prod_pcs_per_sleeve?: string | null;
  prod_sleeve_per_case?: string | null;
  prod_total_pcs_per_pallet?: number | null;
  prod_total_pallets?: number | null;
  prod_target_shots?: string | null;
  prod_pad_type?: string | null;
  prod_pad_color?: string | null;
  prod_case_type?: string | null;
  // Completes SKU_PRODUCTION_DETAILS (migration 0015) -- not used by
  // Production, but IPQC's autopopulation (Dimensions of Pad, Absorption
  // Rate) reads these off the same per-SKU-Version reference data.
  prod_dimensions?: string | null;
  prod_absorption_rate?: string | null;
  // Migration 0086 -- Falcon lamination-machine attributes.
  prod_mould_number?: string | null;
  prod_design?: string | null;
  prod_liner_thickness?: string | null;
  // 2026-09-25 -- Packing List packaging specs, same "entered once via the
  // SKU Names admin screen" convention as the prod_* fields above.
  hs_code?: string | null;
  case_size?: string | null;
}

export interface SkuCode {
  id: string;
  code: string;
  description?: string | null;
  category: Category;
  is_active: boolean;
  // Section 11 -- admin-supplied 5-digit SKU number, the first segment of
  // the FG Storage Batch Code. Populated later by the business.
  batch_number: string | null;
  // Section 11 (correction) -- a separate, alphanumeric "SKU Code" field.
  // Distinct from `code` (SKU Name, above) and from `batch_number` (numeric
  // -only): "my sku code has numbers and alphabets : batch number is onky
  // the numbers without the alphabet."
  sku_code: string | null;
  // 2026-09-30 -- fallback unit for this SKU's Zoho-synced Goods Receipt
  // lines, used only when Zoho's own line doesn't carry a usable unit (an
  // empty "unit" field on the Zoho Item -- confirmed on CIPO-00537's
  // PET Strap/Corner Protector/Stretch wrap lines, not just an unrecognized
  // value: zoho_unit() can't map a blank string no matter how many units it
  // knows about). See migration 0077. Zoho's own unit always wins when it
  // sends one -- this only fills the gap when it sends nothing.
  default_unit: QuantityUnit | null;
  versions: SkuVersion[];
}

export interface Vendor {
  id: string;
  category: Category;
  name: string;
  country: string | null;
  is_active: boolean;
}

// 2026-09-24 -- Customer master data for Goods Outward's Customer /
// Recipient dropdown (backend/app/db/models.py's Customer model). Unlike
// Vendor, this is served straight through FastAPI (backend/app/api/
// customers.py), not Supabase-direct -- there's no existing Supabase RLS
// wiring to reuse for a brand-new table, and CRUD-via-FastAPI is simpler
// and equally correct here.
export interface Customer {
  id: string;
  name: string;
  is_active: boolean;
  // 2026-09-25 -- Packing List's "Address" row, and the default starting
  // value for "Ship To" on every shipment for this customer.
  address?: string | null;
}

export interface ChecklistItemRef {
  id: string;
  label: string;
  sort_order: number;
  // "Vehicle arrived within scheduled time window" is informational only
  // (migration 0022) -- affects_status=false there. Carried through so
  // ChecklistStep's status-preview banner can exclude it from Hold/Approved,
  // matching the backend's compute_status() exactly.
  affects_status: boolean;
}

// "Pallets" | "Kgs" | "Units" | "Bags" -- migration 0031's quantity-unit
// dropdown, used wherever the app records a quantity (see api.ts's various
// Unit fields and QUANTITY_UNITS below). "Bags" added for the Material
// Consumption scanning redesign (partial-consumption quantity entry).
// "Rolls" | "Pairs" | "Sets" added 2026-09-30 for the new packaging/PPE/
// pallet secondary materials (PET Strap, Corner Protector, Shoe Cover,
// etc.) synced in from Zoho -- see zoho_unit() in migration 0054, extended
// the same day to map Zoho's own unit text onto these. zoho_unit() maps
// any kg-like unit to the existing "Kgs" (not a new "Kg"), to avoid two
// near-duplicate options here. The backend stores `unit` as plain text
// with no matching enum, so this list is the only thing that has to stay
// in sync with zoho_unit()'s mapping.
// "Pcs" added 2026-09-30 (migration 0080) -- zoho_unit() has mapped
// pcs/piece/pieces/nos/no/unit/units to 'Pcs' since migration 0076, and
// several SKUs' Setup > SKUs Default Unit were backfilled to 'Pcs' by
// migration 0077, but this type (and the backend's own unit whitelists in
// goods_receipt_save/goods_receipt_inward) never actually gained it --
// meaning any of those entries would have failed to save or inward with
// "unknown unit" the moment someone tried. Added here, and to both SQL
// whitelists, together.
export type QuantityUnit = "Pallets" | "Kgs" | "Units" | "Bags" | "Rolls" | "Pairs" | "Sets" | "Pcs";
export const QUANTITY_UNITS: QuantityUnit[] = ["Pallets", "Kgs", "Units", "Bags", "Rolls", "Pairs", "Sets", "Pcs"];

export interface LineItem {
  id: string;
  sku_code_id: string | null;
  sku_version_id: string | null;
  quantity: string | number;
  unit: QuantityUnit;
  sku_code: string | null;
  sku_version: string | null;
}

export type ImageType = "container" | "truck" | "seal" | "condition" | "damage" | "empty_container";

export interface InspectionImage {
  id: string;
  image_type: ImageType;
  public_url: string | null;
  ocr_extracted_value: string | null;
  ocr_confidence: number | null;
  ocr_status: "success" | "low_confidence" | "failed" | null;
  sort_order: number;
}

export interface ChecklistAnswer {
  checklist_item_id: string;
  label: string;
  answer: "ok" | "not_ok" | null;
  affects_status: boolean;
}

export interface InspectionListItem {
  id: string;
  shipment_number: string;
  invoice_number: string | null;
  container_number: string | null;
  status: InspectionStatus;
  category: Category;
  created_at: string;
}

export interface InspectionDetail {
  id: string;
  shipment_number: string;
  is_auto_shipment_number: boolean;
  category: Category;
  truck_number: string | null;
  container_number: string | null;
  vendor_name: string | null;
  invoice_number: string | null;
  transporter_name: string | null;
  seal_number: string | null;
  // Migration 0097 -- Factory Inward: from the Zoho PO (Trays/40HQ, and Trays/40HQ / Combo boxes/40HQ), editable.
  trays_per_pallet: string | number | null;
  trays_per_container: string | number | null;
  total_quantity: string | number | null;
  inspection_passed_quantity: string | null;
  remarks: string | null;
  status: InspectionStatus;
  created_at: string;
  updated_at: string;
  line_items: LineItem[];
  images: InspectionImage[];
  checklist_answers: ChecklistAnswer[];
  linked_qc_id: string | null;
  linked_qc_shipment_number: string | null;
  // 2026-09-28 -- set only for an inspection opened from Factory's own
  // Goods Receipt "Inward" action (migration 0066).
  source_goods_receipt_entry_id: string | null;
}

export interface Permissions {
  can_view: boolean;
  can_create: boolean;
  can_edit: boolean;
  can_delete: boolean;
  can_approve: boolean;
  can_fill_section: boolean;
}

export interface ModulePermissionsMap {
  inward_vehicle_inspection: Permissions;
  inward_qc: Permissions;
  rm_qr_generation: Permissions;
  rm_storage: Permissions;
  material_consumption: Permissions;
  production: Permissions;
  ipqc: Permissions;
  rqc: Permissions;
  fg_qr_generation: Permissions;
  fg_storage: Permissions;
  customer_shipment: Permissions;
  shipment_picking: Permissions;
  outward_vehicle_inspection: Permissions;
  machine_downtime: Permissions;
  goods_receipt: Permissions;
  // Factory's own permission rows (migration 0047) -- see lib/currentProduct.ts.
  factory_rm_storage: Permissions;
  factory_material_consumption: Permissions;
  factory_production: Permissions;
  factory_rqc_fg_qr: Permissions;
  factory_fg_storage: Permissions;
  factory_goods_outward: Permissions;
  inventory: Permissions;
  shift_record: Permissions;
  inventory_update_stock: Permissions;
}

export interface MeResponse {
  user_id: string;
  email: string;
  full_name: string;
  is_admin: boolean;
  permissions: ModulePermissionsMap;
}

// ---------------------------------------------------------------------------
// Users (Setup -> Users, admin-only)
// ---------------------------------------------------------------------------

export type ModuleKey = keyof ModulePermissionsMap;

export const USER_MODULES: ModuleKey[] = [
  "inward_vehicle_inspection", "inward_qc",
  "rm_qr_generation", "rm_storage", "material_consumption", "production", "ipqc", "rqc", "fg_qr_generation", "fg_storage",
  "customer_shipment", "shipment_picking", "outward_vehicle_inspection", "machine_downtime",
  "goods_receipt",
  "factory_rm_storage", "factory_material_consumption", "factory_production",
  "factory_rqc_fg_qr", "factory_fg_storage", "factory_goods_outward",
  "inventory", "shift_record", "inventory_update_stock",
];

// Setup -> Users groups the permission matrix by product.
export const FALCON_MODULES: ModuleKey[] = [
  "inward_vehicle_inspection", "inward_qc",
  "rm_qr_generation", "rm_storage", "material_consumption", "production", "ipqc", "rqc", "fg_qr_generation", "fg_storage",
  "customer_shipment", "shipment_picking", "outward_vehicle_inspection", "machine_downtime",
];
// Factory-only (migration 0059, same "no separate Falcon row" pattern
// as Goods Receipt itself -- see backend/app/api/deps.py's
// FACTORY_PERMISSION_MAP, which only remaps modules shared with Falcon).
export const FACTORY_MODULES: ModuleKey[] = [
  "goods_receipt", "factory_rm_storage", "factory_material_consumption", "factory_production",
  "factory_rqc_fg_qr", "factory_fg_storage", "factory_goods_outward", "inventory", "inventory_update_stock", "shift_record",
];

export interface AppUser {
  id: string;
  email: string;
  full_name: string;
  is_active: boolean;
  is_admin: boolean;
  permissions: Record<ModuleKey, Permissions>;
}

export interface UserCreateInput {
  email: string;
  full_name: string;
  is_admin?: boolean;
  is_active?: boolean;
  permissions?: Partial<Record<ModuleKey, Permissions>>;
}

export interface UserUpdateInput {
  full_name?: string;
  is_active?: boolean;
  is_admin?: boolean;
  permissions?: Partial<Record<ModuleKey, Permissions>>;
}

// ---------------------------------------------------------------------------
// Portfolio Access (post-login "Factory" / "Falcon" picker,
// admin-managed via Setup -> Portfolio Access)
// ---------------------------------------------------------------------------

export interface PortfolioAccessMe {
  access_factory: boolean;
  access_falcon: boolean;
}

export interface PortfolioAccess {
  id: string;
  email: string;
  access_factory: boolean;
  access_falcon: boolean;
  created_at: string;
}

export interface PortfolioAccessInput {
  email: string;
  access_factory?: boolean;
  access_falcon?: boolean;
}

export interface PortfolioAccessUpdateInput {
  access_factory?: boolean;
  access_falcon?: boolean;
}

// ---------------------------------------------------------------------------
// Inward QC
// ---------------------------------------------------------------------------

export type QcCategory = "tray" | "lnp_tray" | "fgtray" | "pad" | "polybag" | "cfb" | "glue" | "film" | "corner_protector";
export type QcManualCategory = "pad" | "polybag" | "cfb" | "glue";
export type QcStatus = "draft" | "pending" | "accepted" | "onhold";
export type QcFieldType = "text" | "number" | "dropdown";

export interface QcAttributeDefinition {
  id: string;
  // The form key (see inward_qc_service.form_key): a manual category, or one
  // of the India report forms (rm_tray / in_pad / in_polybag / in_cfb / film /
  // corner_protector).
  category: string;
  label: string;
  field_type: QcFieldType;
  options_json: string[] | null;
  is_required: boolean;
  sort_order: number;
  // India report forms (migration 0084): the printed report's own columns.
  description?: string | null;
  tolerance?: string | null;
  defect_type?: string | null;
  inspection_method?: string | null;
  acceptable_limit?: string | null;
  section?: string;
  lot_role?: string | null;
}

export interface QcFgtrayCriterion {
  id: string;
  label: string;
  sort_order: number;
}

export interface QcSamplingPlanTier {
  category: string;
  qty_label: string;
  min_qty: string | number;
  max_qty: string | number | null;
  sample_size: number;
  upper_limit: number | null;
  note: string | null;
}

export interface QcMeta {
  manual_categories: QcManualCategory[];
  attribute_definitions: Record<string, QcAttributeDefinition[]>;
  fgtray_criteria: QcFgtrayCriterion[];
  sampling_plan_tiers: QcSamplingPlanTier[];
  quantity_labels: Record<string, string>;
  conclusion_labels: Record<string, string>;
  count_labels: Record<string, string>;
}

export interface QcListItem {
  id: string;
  shipment_number: string;
  category: QcCategory;
  coa_filename: string | null;
  status: QcStatus;
  created_at: string;
  sku_code_snapshot?: string | null;
  sku_version_snapshot?: string | null;
}

export interface QcAttributeValue {
  attribute_definition_id: string;
  label: string;
  field_type: QcFieldType;
  options_json: string[] | null;
  is_required: boolean;
  value: string | null;
  description?: string | null;
  tolerance?: string | null;
  defect_type?: string | null;
  inspection_method?: string | null;
  acceptable_limit?: string | null;
  section?: string;
  lot_role?: string | null;
  auto_source?: string | null;
}

/** The server's own reading of a QC form (inward_qc_service.evaluate). */
export interface QcEvaluation {
  complete: boolean;
  outcome: "pending" | "accepted" | "onhold";
  missing: string[];
  messages: string[];
  failed_count: number | null;
  upper_limit: number | null;
  lot_quantity: number | null;
  sampling: { sample_size: string; upper_limit: string | null; note: string | null; sampling_approach?: string | null } | null;
}

export interface CoaSuggestion {
  attribute_definition_id: string;
  label: string;
  extracted_value: string | null;
  status: "matched" | "not_found";
  source_line: string | null;
}

export interface QcFgtrayAnswer {
  criteria_id: string;
  label: string;
  answer: "ok" | "not_ok" | null;
  remarks: string | null;
}

export interface QcLineItemSnapshot {
  sku_code: string | null;
  sku_version: string | null;
  quantity: string | number;
}

export interface QcDetail {
  id: string;
  shipment_number: string;
  is_auto_shipment_number: boolean;
  category: QcCategory;
  status: QcStatus;
  vendor_name: string | null;
  quantity: string | number | null;
  quantity_label: string | null;
  quantity_unit: string;
  sku_code_id: string | null;
  sku_version_id: string | null;
  sku_code: string | null;
  sku_version: string | null;
  coa_filename: string | null;
  coa_url: string | null;
  conclusion_or_suggestions: string | null;
  sampling_sample_size: string | null;
  sampling_upper_limit: string | null;
  sampling_note: string | null;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
  created_by_name: string | null;
  linked_vehicle_inspection_id: string | null;
  line_item_snapshots: QcLineItemSnapshot[];
  fgtray_answers: QcFgtrayAnswer[];
  attribute_values: QcAttributeValue[];
  vehicle_inspection: InspectionDetail | null;
  // Falcon: set when this QC was created from a Goods Receipt entry
  // (migration 0082). Inward details come from it; COA is required to approve.
  source_goods_receipt_entry_id?: string | null;
  goods_receipt?: {
    po_number: string | null; vendor_name: string | null; shipment_number: string | null;
    sku_code: string | null; sku_version: string | null; category: string | null;
    po_quantity: number | null; received_quantity: number | null; unit: string | null;
    pallet_count: number | null; batch_numbers: string[];
    received_at?: string | null;
    sku_spec?: Record<string, string> | null;
  } | null;
  requires_coa?: boolean;
  rm_qr_batch_id?: string | null;
  rm_qr_status?: "pending" | "generated" | null;
  // India report forms: which field set this record uses, whether it is the
  // OK / NOT OK checklist, and what the server makes of the form right now.
  form_key?: string | null;
  uses_fgtray?: boolean;
  evaluation?: QcEvaluation | null;
  // Only ever present on the response to uploadQcCoa — a one-shot batch of
  // suggested Observation values parsed from the COA just uploaded.
  coa_suggestions?: CoaSuggestion[];
}

// ---------------------------------------------------------------------------
// RM/FG QR Generation, Pallets, RM/FG Storage
// ---------------------------------------------------------------------------

export type PalletLifecycleStatus = "generated" | "pending_storage" | "stored" | "consumed" | "picked" | "shipped";

export const PALLET_STAGE_LABELS: Record<PalletLifecycleStatus, string> = {
  generated: "Generated", pending_storage: "Pending Storage", stored: "Stored",
  consumed: "Consumed", picked: "Picked for Shipment", shipped: "Shipped",
};

export const PALLET_STAGE_BADGE_CLASS: Record<PalletLifecycleStatus, string> = {
  generated: "generated", pending_storage: "pending", stored: "accepted",
  consumed: "draft", picked: "accepted", shipped: "draft",
};

export interface Pallet {
  id: string;
  display_id: string;
  pallet_type: "rm" | "fg";
  category: string | null;
  sku_code: string | null;
  sku_version: string | null;
  shipment_number: string | null;
  lifecycle_status: PalletLifecycleStatus;
  qr_url: string | null;
  // The JSON the pallet's QR encodes. Factory pallets (Goods Receipt) have
  // no stored image -- PalletTile draws the QR from this in the browser.
  qr_payload?: string | null;
  location_display_id: string | null;
  storage_id: string | null;
}

export interface QrGenerationListItem {
  id: string;
  batch_display_id: string;
  qr_type: "rm" | "fg";
  shipment_number: string | null;
  sku_code_snapshot: string | null;
  sku_version_snapshot: string | null;
  country_code: string | null;
  quantity: number;
  status: "pending" | "generated";
  created_at: string;
}

export interface QrGenerationDetail extends QrGenerationListItem {
  // Pending Goods-Receipt-sourced RM batch: the most QR codes that may be
  // generated (received pallet count). The user picks 1..max.
  max_quantity?: number | null;
  max_quantity_unit?: string | null;
  category: string | null;
  generated_at: string | null;
  source_locked: boolean;
  source_inward_qc_id: string | null;
  source_production_run_id: string | null;
  // Factory Module 1 -- set when the batch came from one Goods Receipt entry.
  source_goods_receipt_entry_id?: string | null;
  source_display_id: string | null;
  pallets: Pallet[];
}

export interface StorageRecordDetail {
  id: string;
  storage_type: "rm" | "fg";
  pallet_display_id: string;
  sku_code: string | null;
  sku_version: string | null;
  shipment_number: string | null;
  location_display_id: string;
  source_batch_display_id: string;
  source_inward_qc_id: string | null;
  source_production_run_id: string | null;
  stored_by_name: string | null;
  stored_at: string;
  pallet_status: PalletLifecycleStatus;
  // FG pallets only, Section 11.
  batch_code: string | null;
  // Factory Module 1 -- RM pallets received through Goods Receipt.
  goods_receipt_po_number?: string | null;
  goods_receipt_vendor_name?: string | null;
}

// ---------------------------------------------------------------------------
// Inventory (2026-09-28) -- SKU-centric raw-material stock.
// ---------------------------------------------------------------------------

/** Factory Inventory, FG section: finished goods made from Shift Records, per FG SKU (migration 0124). */
export interface FgInventoryRow {
  sku_code_id: string;
  sku: string;
  sku_code: string;
  pallets_in_stock: number;
  trays_in_stock: number;
  loose_trays: number;
  hold_trays: number;
  reserved: number;
  available: number;
  last_produced: string | null;
}

export interface InventoryListItem {
  id: string;
  sku_code_id: string;
  sku: string;
  sku_code: string | null;
  uom: string;
  quantity: number;
  // Migration 0098 -- tray SKUs: total trays on hand.
  trays: number | null;
  // Migration 0102 -- glue: boxes received / still on the floor.
  boxes_in?: number | null;
  boxes_on_floor?: number | null;
  // Latest change to this item's stock (receipt, adjustment or use).
  updated_at?: string | null;
}

export interface InventoryListResponse {
  items: InventoryListItem[];
  matched_count: number;
}

export interface InventorySource {
  id: string;
  vendor_name: string | null;
  supplier_country: string | null;
  quantity: number;
  unit: string;
  trays_per_pallet: number | null;
  trays: number | null;
  pallets_in?: number | null;
  boxes_per_pallet?: number | null;
  boxes_in?: number | null;
  kg_per_box?: number | null;
  is_manual: boolean;
  note: string | null;
  po_number: string | null;
  shipment_number: string | null;
  goods_receipt_id: string | null;
  created_at: string;
}

export interface CompatibleTray {
  id: string;
  code: string;
}

export interface InventoryDetail {
  id: string;
  sku_code_id: string;
  sku: string;
  sku_code: string | null;
  category: string;
  uom: string;
  quantity: number;
  trays: number | null;
  // Migration 0102 -- glue: boxes received, consumed and still on the floor.
  boxes_in?: number | null;
  boxes_consumed?: number | null;
  boxes_on_floor?: number | null;
  // Migration 0061 -- a material can pair with more than one tray SKU.
  compatible_trays: CompatibleTray[];
  sources: InventorySource[];
}

export interface LocationRef {
  id: string;
  display_id: string;
  zone: string;
  qr_url: string | null;
}

/** Setup -> Locations row (migration 0048: per unit). */
export interface LocationAdmin {
  id: string;
  display_id: string;
  zone: string;
  is_active: boolean;
  qr_url: string | null;
  qr_payload: string | null;
}

export interface ProductionRun {
  id: string;
  run_number: string;
  shipment_number: string | null;
  sku_code: string | null;
  sku_version: string | null;
  category: string;
  total_fg_pallets: number;
  status: string;
  has_fg_qr: boolean;
}

// ---------------------------------------------------------------------------
// Material Consumption
// ---------------------------------------------------------------------------

export interface Machine {
  id: string;
  code: string;
  is_active: boolean;
  // Section 11 -- admin-supplied 2-digit number used as the M<nn> segment
  // of the FG Storage Batch Code. Populated later by the business.
  batch_number: string | null;
  // Migration 0086 (Falcon): lamination / trimming / padding and the
  // machine's own target shots. null for legacy / Factory machines.
  machine_type?: MachineType | null;
  target_shots?: number | null;
}

export type MachineType = "lamination" | "trimming" | "padding";

export type SecondaryMaterialCategory = "cfb" | "pad" | "glue" | "polybag";

export interface MaterialConsumptionPalletRow {
  id: string;
  role: "primary" | SecondaryMaterialCategory;
  pallet_id: string;
  pallet_display_id: string;
  sku_code: string | null;
  sku_version: string | null;
  category: string | null;
  quantity: string | number;
  // Section 8 -- partial pallet consumption.
  unit: QuantityUnit;
  fully_consumed: boolean;
  status: PalletLifecycleStatus;
}

export interface MaterialConsumptionEntrySummary {
  machine: string | null;
  start_time: string | null;
  end_time: string | null;
}

export interface MaterialConsumptionListItem {
  id: string;
  consumption_date: string;
  category: string | null;
  sku_code: string | null;
  sku_version: string | null;
  pallet_numbers: string;
  machine: string | null;
  shift: string | null;
  shipment_number: string | null;
  entries: MaterialConsumptionEntrySummary[];
  status: "draft" | "saved";
}

export interface MaterialConsumptionMachineEntry {
  id: string;
  machine_id: string | null;
  machine: string | null;
  category: string | null;
  sku_code_id: string | null;
  sku_version_id: string | null;
  sku_code: string | null;
  sku_version: string | null;
  start_time: string | null;
  end_time: string | null;
  pallets: MaterialConsumptionPalletRow[];
  secondary_materials: {
    cfb: MaterialConsumptionPalletRow[];
    pad: MaterialConsumptionPalletRow[];
    glue: MaterialConsumptionPalletRow[];
    polybag: MaterialConsumptionPalletRow[];
  };
}

export interface MaterialConsumptionDetail {
  id: string;
  consumption_date: string;
  shift: string | null;
  shipment_number: string | null;
  operator: string | null;
  status: "draft" | "saved";
  production_run_id: string | null;
  production_run_number: string | null;
  ipqc_id: string | null;
  machine_entries: MaterialConsumptionMachineEntry[];
}

// One generic scanner (2026-09-25): what scan-preview hands back for the
// OK/Cancel confirmation, before anything is committed. `role` is "primary"
// for the tray-family associated pallet, or the matching secondary-material
// category otherwise -- the scanned pallet decides which, never the operator.
export interface MaterialConsumptionScanPreview {
  role: "primary" | SecondaryMaterialCategory;
  category: string | null;
  sku_code: string | null;
  sku_version: string | null;
  pallet_display_id: string;
}

// ---------------------------------------------------------------------------
// Production -- read-only: every record is auto-created by Material
// Consumption's finalize() (see material_consumption_service.py), never a
// manual "New Record" flow. One entry per machine on the run, each carrying
// that machine's own linked Material Consumption data (category/SKU/
// pallets/times) -- exactly the machine_entries shape Material Consumption
// itself uses, since a run's machine entries ARE its source MC record(s)'
// machine entries.
// ---------------------------------------------------------------------------

export interface ProductionMachineEntry {
  machine_consumption_id: string; // the MaterialConsumptionMachineEntry id -- for stable list keys only
  material_consumption_id: string;
  machine: string | null;
  category: string | null;
  sku_code: string | null;
  sku_version: string | null;
  sku_version_id: string | null;
  start_time: string | null;
  end_time: string | null;
  pallets: MaterialConsumptionPalletRow[];
  // SKU-derived Production Details, autopopulated from the machine entry's
  // own SKU Version (migration 0013). As of Section 12 (migration 0034),
  // each of these has an operator-editable override on this one machine
  // entry -- these fields already reflect the override where one is set
  // (see api.ts's flattenProductionDetail), so the UI can always just
  // display/edit `production_details` directly.
  production_details: {
    prod_weight: string | null;
    prod_pcs_per_sleeve: string | null;
    prod_sleeve_per_case: string | null;
    prod_total_pcs_per_pallet: number | null;
    prod_total_pallets: number | null;
    prod_target_shots: string | null;
    prod_pad_type: string | null;
    prod_pad_color: string | null;
    // Migration 0086 -- Falcon lamination attributes.
    prod_mould_number: string | null;
    prod_design: string | null;
    prod_liner_thickness: string | null;
  } | null;
  // Migration 0086 -- the machine's own type / target shots (Falcon)
  // and the Actual No. of Shots entered on this Production record.
  machine_type: MachineType | null;
  machine_target_shots: number | null;
  actual_shots: number | null;
  // Section 12 -- genuinely new fields, no upstream source, entered per
  // machine entry.
  machine_no: string | null;
  auto_padding: string | null;
  container_order_no: string | null;
  // Rejection Classification, per machine entry (migration 0038) -- was a
  // single flat value shared by the whole run; now each machine gets its
  // own independently-editable set of counts, same as production_details.
  rejection_classification: ProductionRejectionClassification;
  // Migration 0039, task section 1 -- FG pallets actually produced on this
  // machine for this run's shift. Source of truth for "Pallets Produced";
  // distinct from and never overwritten by RQC's approved_pallets.
  pallets_produced: number;
  // Migration 0093 -- Factory: trays produced on this machine; pallets_produced is
  // worked out from it (full pallets). null = not entered (older records, Falcon).
  trays_produced: number | null;
}

export interface ProductionListItem {
  id: string;
  run_number: string;
  shipment_number: string | null;
  machines: string; // comma-joined machine codes, matching the prototype's table shape
  shift: string | null;
  sku_code: string | null;
  operator: string | null;
  status: string;
  date: string | null;
  total_pcs_per_pallet: number | null; // sum across machine entries' SKU-derived Production Details
  total_rejections: number; // sum of the run's Rejection Classification fields
}

// Rejection Classification, matching the prototype's rejectionClassification
// shape exactly (Damage, Misplaced Glue, Misplaced Pad, Glue on Pad, Pad
// Placement Direction, Adhesion Issue).
export interface ProductionRejectionClassification {
  damage: number;
  misplaced_glue: number;
  misplaced_pad: number;
  glue_on_pad: number;
  pad_placement_direction: number;
  adhesion_issue: number;
  // Factory-only Rejection Classification (migration 0065) -- Foreign
  // material / Glue strings / Direction of the pad / Placement of the
  // pad / Stickiness of the pad, replacing the 6 fields above for Factory
  // only. Always 0 for a Falcon run, same coexistence as the 6 fields
  // above are always 0 for a Factory run.
  foreign_material: number;
  glue_strings: number;
  pad_direction: number;
  pad_placement: number;
  stickiness: number;
}

export interface ProductionWastageEntry {
  id: string;
  machine_id: string | null;
  machine: string | null;
  trays: number | null;
  reason: string | null;
  sort_order: number;
}

// Falcon Daily Quality Checks -- Vision Inspection 1 / 2 (migration 0089).
export type VisionKey =
  | "vi1_pass" | "vi1_reject" | "vi1_recheck_pass" | "vi1_recheck_reject"
  | "vi2_pass" | "vi2_reject" | "vi2_recheck_pass" | "vi2_recheck_reject";
export type VisionInspection = Record<VisionKey, number | null>;

// Payload for api.saveProduction -- the single atomic write for the
// editable Production feature (backend/app/api/production.py's PUT route).
export interface ProductionSavePayload {
  // DEPRECATED as of migration 0038 -- Rejection Classification moved to
  // per-machine-entry fields in machine_entry_attributes below. Kept only
  // for backward-compatible payload shape; the backend ignores these.
  rejection_damage: number;
  rejection_misplaced_glue: number;
  rejection_misplaced_pad: number;
  rejection_glue_on_pad: number;
  rejection_pad_placement_direction: number;
  rejection_adhesion_issue: number;
  total_fg_pallets: number;
  wastage_entries: { machine_id: string | null; trays: number | null; reason: string | null }[];
  // Section 12 -- per-machine-entry attribute overrides / new fields. A
  // field left undefined is not touched; "" explicitly clears an override
  // back to "use the SKU Version's own value". Rejection Classification
  // fields (migration 0038) follow the same "undefined = don't touch"
  // convention, except "" there means 0, not "use a reference value".
  machine_entry_attributes: {
    machine_entry_id: string;
    weight?: string; pcs_per_sleeve?: string; sleeve_per_case?: string; total_pcs_per_pallet?: string;
    pad_type?: string; pad_color?: string;
    machine_no?: string; auto_padding?: string; container_order_no?: string;
    rejection_damage?: string; rejection_misplaced_glue?: string; rejection_misplaced_pad?: string;
    rejection_glue_on_pad?: string; rejection_pad_placement_direction?: string; rejection_adhesion_issue?: string;
    // Factory-only Rejection Classification (migration 0065).
    rejection_foreign_material?: string; rejection_glue_strings?: string; rejection_pad_direction?: string;
    rejection_pad_placement?: string; rejection_stickiness?: string;
    pallets_produced?: string;
    // Migration 0093 -- Factory only; the server works pallets_produced out from it.
    trays_produced?: string;
    // Migration 0086 -- "" clears it back to "not entered".
    actual_shots?: string;
  }[];
  // Falcon Daily Quality Checks (migration 0089). "" clears a value.
  vision_inspection?: Partial<Record<VisionKey, string>>;
  // This device's own clock ("HH:MM") -- saving this record now stamps
  // end_time on every Material Consumption machine entry it feeds, same
  // convention as start_time (see Wizard.tsx's nowHHMM()).
  client_time?: string;
}

export interface ProductionDetail {
  id: string;
  run_number: string;
  shipment_number: string | null;
  shift: string | null;
  date: string | null;
  status: string;
  operator: string | null;
  sku_codes: string; // distinct SKU codes across every machine entry, comma-joined
  machine_entries: ProductionMachineEntry[];
  total_fg_pallets: number;
  // Migration 0039 -- sum of machine_entries[].pallets_produced. The real
  // "how many FG pallets did Production make" figure; total_fg_pallets
  // above is legacy/display-only (see its own comment upstream).
  total_pallets_produced: number;
  rejection_classification: ProductionRejectionClassification;
  wastage_entries: ProductionWastageEntry[];
  vision_inspection: VisionInspection;
  // Who actually filled in and saved the editable fields (migration 0014)
  // -- distinct from `operator`, which is whoever's Material Consumption
  // save auto-created this run.
  completed_by: string | null;
  completed_at: string | null;
  ipqc_id: string | null;
  ipqc_status: string | null;
  rqc_id: string | null;
  rqc_status: string | null;
  fg_qr_batches: { id: string; batch_display_id: string; status: string }[];
}

// ---------------------------------------------------------------------------
// IPQC -- auto-created (never manually) the moment its Production Run's
// first Material Consumption record is finalized. Shipment/product/pad
// fields are autopopulated from that source and read-only; Shift Incharge
// and the Check Time inspection blocks are the editable data, saved
// atomically through FastAPI.
// ---------------------------------------------------------------------------

// The prototype's fixed IPQC_DEFECTS list -- static reference data (type,
// classification, inspection method, sample size), never stored per
// record. Only order/sr/label matter for rendering. Note: sr skips 4/5
// here, but this is IPQC's own independent numbering -- RQC has its own
// fully separate 15-item defect grid (RQC_DEFECT_GROUPS below, sr 1-15),
// not a continuation of this list.
export interface IpqcDefectDef {
  sr: number;
  type: string;
  classification: string;
  badgeClass: string;
  method: string;
  sampleSize: number;
}

export const IPQC_DEFECTS: IpqcDefectDef[] = [
  { sr: 1, type: "Foreign Material (Insects , Hair and Dust)", classification: "Unacceptable", badgeClass: "unacceptable", method: "Visual inspection", sampleSize: 4 },
  { sr: 2, type: "Metal Particles", classification: "Unacceptable", badgeClass: "unacceptable", method: "Visual inspection", sampleSize: 4 },
  { sr: 3, type: "Lamination black spots (due to metal pieces)", classification: "Unacceptable", badgeClass: "unacceptable", method: "Visual inspection", sampleSize: 4 },
  { sr: 6, type: "Stickiness of the Pad", classification: "Critical", badgeClass: "critical", method: "Visual inspection", sampleSize: 4 },
  { sr: 7, type: "Placement Side of the Pad", classification: "Critical", badgeClass: "critical", method: "Visual inspection", sampleSize: 4 },
  { sr: 8, type: "Direction of the Pad", classification: "Major", badgeClass: "major", method: "Visual inspection", sampleSize: 4 },
  { sr: 9, type: "Air gap", classification: "Functional test", badgeClass: "functional", method: "As per SOP", sampleSize: 4 },
  { sr: 10, type: "Gravity fall", classification: "Functional test", badgeClass: "functional", method: "As per SOP", sampleSize: 4 },
];

export interface IpqcListItem {
  id: string;
  shipment_number: string | null;
  sku_code: string | null;
  sku_version: string | null;
  shift_incharge: string | null;
  status: string;
  date: string | null;
  shift: string | null;
}

export interface IpqcBlockDefect {
  defect_sr: number;
  failure: number | null;
  reason: string | null;
}

export interface IpqcCheckBlock {
  id: string;
  check_time: string | null;
  overall_result: string | null;
  sort_order: number;
  defects: IpqcBlockDefect[];
}

export interface IpqcDetail {
  id: string;
  production_run_id: string;
  production_run_number: string | null;
  shipment_number: string | null;
  batch_code: string | null;
  manufacturer: string | null;
  shift: string | null;
  date: string | null;
  pad_color: string | null;
  weight: string | null;
  dimensions: string | null;
  absorption_rate: string | null;
  sku_code: string | null;
  sku_version: string | null;
  shift_incharge: string | null;
  status: string;
  check_blocks: IpqcCheckBlock[];
  material_consumptions: { id: string; status: string }[];
}

// Payload for api.saveIpqc -- the single atomic write for IPQC (backend/
// app/api/ipqc.py's PUT route).
export interface IpqcSavePayload {
  shift_incharge: string | null;
  save_mode: "draft" | "final";
  blocks: { check_time: string | null; overall_result: string | null; defects: IpqcBlockDefect[] }[];
}

// ---------------------------------------------------------------------------
// RQC (Final Quality Control) -- auto-created (never manually) the moment
// its Production Run's IPQC record reaches Approved. Sits between IPQC and
// FG QR Generation: Shipment/SKU/pallet-count fields are autopopulated from
// upstream (the Production Run, via IPQC) and read-only; Manufacturer, the
// defect grid, the COA observation tables, and Overall Result are the
// editable data, saved atomically through FastAPI. RQC does not create or
// own any FG pallets -- it only gates when Production's own existing FG
// pallet count becomes eligible for FG QR Generation.
// ---------------------------------------------------------------------------

// The prototype's fixed RQC_DEFECT_GROUPS -- 4 classification groups, each
// with its own AQL accept/reject sample numbers, 15 items total. Static
// reference data, never stored per record -- only the per-defect Found/
// Remarks answers are. Independent sr numbering space from IPQC_DEFECTS.
export interface RqcDefectItemDef {
  sr: number;
  type: string;
}

export interface RqcDefectGroupDef {
  classification: string;
  badgeClass: string;
  sampleSize: number;
  accept: number;
  reject: number;
  items: RqcDefectItemDef[];
}

export const RQC_DEFECT_GROUPS: RqcDefectGroupDef[] = [
  { classification: "Unacceptable", badgeClass: "unacceptable", sampleSize: 800, accept: 0, reject: 1, items: [
    { sr: 1, type: "Foreign Material (Insects , Hair and Dust)" },
    { sr: 2, type: "Metal Particles" },
    { sr: 3, type: "Lamination black spots (due to metal pieces)" },
  ] },
  { classification: "Critical", badgeClass: "critical", sampleSize: 800, accept: 14, reject: 15, items: [
    { sr: 4, type: "Surface Cracks and Cuts" },
    { sr: 5, type: "Lamination bubbles on tray" },
    { sr: 6, type: "Stickiness of the Pad" },
    { sr: 7, type: "Placement Side of the Pad" },
  ] },
  { classification: "Major", badgeClass: "major", sampleSize: 800, accept: 21, reject: 22, items: [
    { sr: 8, type: "Direction of the Pad" },
    { sr: 9, type: "Lamination peel off" },
    { sr: 10, type: "Trimming burs" },
    { sr: 11, type: "Lamination film darkening" },
    { sr: 12, type: "Flange damage or bend" },
  ] },
  { classification: "Minor", badgeClass: "minor", sampleSize: 800, accept: 53, reject: 54, items: [
    { sr: 13, type: "Color spots (Black, yellow etc)" },
    { sr: 14, type: "Watermarks or mold marks" },
    { sr: 15, type: "Lamination fold" },
  ] },
];

// Factory OS Module 4 -- the QMP05 spreadsheet's exact 4-item quality
// testing list ("QMP05 - CIROVERWRAP PADDED FG V0 05.08.2026.xlsx", Quality
// Testing sheet), used only by the Factory product's combined RQC + FG QR
// page (frontend/src/app/rqc-fg-qr/page.tsx). This does NOT replace
// RQC_DEFECT_GROUPS above -- Falcon's own /rqc page keeps the full
// 15-item list unchanged. All 4 QMP05 items already exist verbatim in
// RQC_DEFECT_GROUPS (sr 1, 6, 7, 8), with the exact same classification and
// AQL accept/reject thresholds the QMP05 Sampling Plan sheet specifies
// (Critical 14/15, Major 21/22) -- so this is a pure filter, not a
// reinvented numbering space or a new set of thresholds. Item 3 (Placement
// Side of the Pad) has no acceptance criteria typed into the QMP05 sheet's
// own row; it is grouped under "Critical" there, so it uses the Critical
// group's own 14/15 threshold (the same one Stickiness of the Pad uses) --
// not invented, derived from the QMP05 Sampling Plan sheet's Critical row.
export const RQC_DEFECT_GROUPS_QMP05: RqcDefectGroupDef[] = RQC_DEFECT_GROUPS
  .map((group) => ({ ...group, items: group.items.filter((i) => [1, 6, 7, 8].includes(i.sr)) }))
  .filter((group) => group.items.length > 0);

// QMP05's own Sampling Plan sheet, transcribed verbatim -- shown as a
// read-only reference table on the Factory RQC page so the user never has
// to recreate it by hand. Kept clearly separate from "Number of Pallets"
// (pallets_tested)/"Approved Pallets" (fg_pallets_generated), which are
// this specific activity's own counts, not the sampling plan itself.
export interface RqcSamplingPlanRow {
  level: string;
  sampleSize: number;
  aql: number;
  acceptReject: string;
}
export const RQC_SAMPLING_PLAN: RqcSamplingPlanRow[] = [
  { level: "Minor | Level 1", sampleSize: 800, aql: 4, acceptReject: "53 | 54" },
  { level: "Major | Level 2", sampleSize: 800, aql: 1.5, acceptReject: "21 | 22" },
  { level: "Critical | Level 3", sampleSize: 800, aql: 1, acceptReject: "14 | 15" },
];

// 2026-09-28 -- "FINISHED GOODS RANDOM QUALITY ASSURANCE PLAN -- PADDED
// TRAYS" (Cirkla Inc, Gainesville Factory, Document ID as per ERP, V0,
// issued 27/09/2026), transcribed verbatim. Supersedes RQC_DEFECT_GROUPS_
// QMP05 / RQC_SAMPLING_PLAN above for the Factory product's RQC record
// (Falcon's own /rqc page is untouched -- it keeps RQC_DEFECT_GROUPS,
// the full 15-item list, unchanged). This is a genuinely different
// sampling plan, not a re-filter of the old one: two of the four items it
// shares a name with have moved to a different classification (Direction
// of the Pad: Major -> Critical; Placement/Offset of the Pad: Critical ->
// Major) and Stickiness of the Pad moved from Critical/Visual to
// Unacceptable/Functional test (remarks: "SOP TO BE DEVELOPED", exactly as
// printed on the sheet -- the SOP for that functional test doesn't exist
// yet), plus a brand-new item (Glue strings / glue on side walls). A
// fresh, independent sr numbering space (101-105) keeps this fully
// separate from RQC_DEFECT_GROUPS's own 1-15 (ProductScoped RqcRecord rows
// never mix the two products' defect_sr values against each other, but a
// separate space avoids any risk of confusing the two sets during review).
export interface RqcDefectItemFactoryDef {
  sr: number;
  type: string;
  classification: string;
  badgeClass: string;
  method: string;
  sampleSize: number;
  accept: number;
  reject: number;
  remarksHint?: string;
}

export const RQC_DEFECT_ITEMS_FACTORY: RqcDefectItemFactoryDef[] = [
  { sr: 101, type: "Foreign material (insects, hair, dust)", classification: "Unacceptable", badgeClass: "unacceptable", method: "Visual inspection", sampleSize: 800, accept: 0, reject: 1 },
  { sr: 102, type: "Glue strings / glue on side walls", classification: "Unacceptable", badgeClass: "unacceptable", method: "Visual inspection", sampleSize: 800, accept: 0, reject: 1 },
  { sr: 103, type: "Direction of the pad", classification: "Critical", badgeClass: "critical", method: "Visual inspection", sampleSize: 800, accept: 14, reject: 15 },
  { sr: 104, type: "Placement / offset of the pad", classification: "Major", badgeClass: "major", method: "Visual inspection", sampleSize: 800, accept: 21, reject: 22 },
  { sr: 105, type: "Stickiness of the pad", classification: "Unacceptable", badgeClass: "unacceptable", method: "Functional test", sampleSize: 800, accept: 0, reject: 1, remarksHint: "SOP TO BE DEVELOPED" },
];

// The sheet's own Classification / Sampling Plan summary table -- one row
// per classification (Unacceptable, Critical, Major, Minor -- in that
// order, exactly as printed), each with its own AQL% (Unacceptable has
// none set on the sheet, printed as "–") and Accept|Reject numbers. Total
// Defects Found and Result are computed per classification from whatever
// Defects Found values are entered against that classification's own
// items (see FactoryRqcDetailPanel/FactoryRqcWizard) -- Minor has no items
// in this plan at all, so its row always reads "–" / "N/A", exactly as
// printed on the sheet, never computed.
export interface RqcClassificationSummaryFactoryDef {
  classification: string;
  badgeClass: string;
  sampleSize: number;
  aqlLabel: string;
  accept: number;
  reject: number;
}
export const RQC_CLASSIFICATION_SUMMARY_FACTORY: RqcClassificationSummaryFactoryDef[] = [
  { classification: "Unacceptable", badgeClass: "unacceptable", sampleSize: 800, aqlLabel: "–", accept: 0, reject: 1 },
  { classification: "Critical", badgeClass: "critical", sampleSize: 800, aqlLabel: "1.0", accept: 14, reject: 15 },
  { classification: "Major", badgeClass: "major", sampleSize: 800, aqlLabel: "1.5", accept: 21, reject: 22 },
  { classification: "Minor", badgeClass: "minor", sampleSize: 800, aqlLabel: "4.0", accept: 53, reject: 54 },
];

export interface RqcCoaParamDef {
  sr: number;
  param: string;
  spec: string;
}

export const RQC_COA_BASE: RqcCoaParamDef[] = [
  { sr: 1, param: "Tray Colour", spec: "Natural" },
  { sr: 2, param: "Tray Dimensions (L x W x H) mm", spec: "As per specs" },
  { sr: 3, param: "Tray Weight with liner (g)", spec: "As per specs" },
  { sr: 4, param: "Pad color", spec: "As per specs" },
  { sr: 5, param: "Base material of Pad", spec: "As per specs" },
  { sr: 6, param: "Dimensions of Pad", spec: "As per specs" },
  { sr: 7, param: "Weight of pad with Base material", spec: "As per specs" },
  { sr: 8, param: "Absorption Rate", spec: "As per specs" },
];

export const RQC_COA_FUNCTIONAL: RqcCoaParamDef[] = [
  { sr: 1, param: "Air gap (AB Stacking)", spec: "1 sample set of 10 trays/pallet (Test procedure)" },
  { sr: 2, param: "Gravity fall (AB stacking)", spec: "1 sample set of 10 trays/pallet (Test procedure)" },
];

export const RQC_COA_PACKING: RqcCoaParamDef[] = [
  { sr: 1, param: "Pallet Box Dimensions", spec: "As per specifications (Pallet Box need to be having 1500 Kgf)" },
  { sr: 2, param: "Trays/Bag", spec: "As per specifications" },
  { sr: 3, param: "Bags/Pallet", spec: "As per specifications" },
  { sr: 4, param: "Trays/Pallet", spec: "As per specifications" },
  { sr: 5, param: "Tray Packing Direction in bags", spec: "As per specifications" },
  { sr: 6, param: "Strapping & Angle Boards", spec: "As per specifications" },
  { sr: 7, param: "Stretch wrapping of pallet boxes", spec: "As per specifications" },
  { sr: 8, param: "Pallet Material and Quality", spec: "As per specs - Plywood pallets" },
];

export const RQC_COA_PRINTING: RqcCoaParamDef[] = [
  { sr: 1, param: "Artwork", spec: "As per approved artwork" },
  { sr: 2, param: "Print shade", spec: "As per approved artwork" },
  { sr: 3, param: "Barcode", spec: "As per approved artwork" },
  { sr: 4, param: "Packing Label", spec: "As per approved artwork" },
  { sr: 5, param: "Special Label", spec: "As per approved artwork" },
];

// Factory OS Module 4 -- same Base Material COA group as RQC_COA_BASE
// above, except sr 3's label follows the QMP05 COA sheet exactly ("Tray
// Weight with Pad (g)", not "with liner"). Used only by the Factory
// product's FactoryCoaEntryPanel; Falcon's own CoaEntryPanel keeps
// RQC_COA_BASE unchanged. The Functional/Packing/Printing groups are
// identical in QMP05, so those three constants above are reused as-is.
export const RQC_COA_BASE_FACTORY: RqcCoaParamDef[] = [
  { sr: 1, param: "Tray Colour", spec: "Natural" },
  { sr: 2, param: "Tray Dimensions (L x W x H) mm", spec: "As per specs" },
  { sr: 3, param: "Tray Weight with Pad (g)", spec: "As per specs" },
  { sr: 4, param: "Pad color", spec: "As per specs" },
  { sr: 5, param: "Base material of Pad", spec: "As per specs" },
  { sr: 6, param: "Dimensions of Pad", spec: "As per specs" },
  { sr: 7, param: "Weight of pad with Base material", spec: "As per specs" },
  { sr: 8, param: "Absorption Rate", spec: "As per specs" },
];

export interface RqcListItem {
  id: string;
  shipment_number: string | null;
  sku_code: string | null;
  sku_version: string | null;
  manufacturer: string | null;
  status: string;
  date: string | null;
  // Additive (2026-09-23, Factory Module 4) -- this activity's own Machine/
  // Shift/Date/Number Tested/Approved Pallets/Table-Person, so the Factory
  // combined RQC + FG QR list can show them without a second query per row.
  // Falcon's own /rqc list ignores these; nothing about that page reads
  // them, so this is a pure addition to the existing type/select, not a
  // behavior change for it.
  machine: string | null;
  activity_shift: string | null;
  activity_date: string | null;
  pallets_tested: number | null;
  fg_pallets_generated: number | null;
  table_person_number: string | null;
}

export interface RqcDefectResult {
  defect_sr: number;
  found: number | null;
  remarks: string | null;
}

export interface RqcCoaObservation {
  coa_group: string;
  sr: number;
  observation: string | null;
}

export interface RqcMachineAllocation {
  machine_id: string;
  machine: string | null;
  fg_pallets_count: number;
}

// Migration 0039 -- one incremental RQC approval activity (date + operator +
// approved pallet count). A shipment's RQC record can accumulate many of
// these over time; each independently drives its own FG QR Generation batch
// (see qr_generation_service.get_or_create_fg_qr_for_rqc_approval_entry).
// Immutable once created -- no edit route, only "+ Add Approval Entry".
export interface RqcApprovalEntry {
  id: string;
  entry_date: string;
  operator_user_id: string | null;
  operator_name: string | null;
  approved_pallets: number;
  table_person_number: string | null;
  created_at: string | null;
  machine_allocations: RqcMachineAllocation[];
  // Whether FG QR Generation has already produced a batch for this entry --
  // purely informational (idempotency itself lives server-side).
  fg_qr_status: string | null;
}

export interface RqcDetail {
  id: string;
  production_run_id: string | null;
  production_run_number: string | null;
  ipqc_id: string | null;
  shipment_number: string | null;
  manufacturer: string | null;
  sku_code: string | null;
  sku_version: string | null;
  // 2026-09-28 -- "Product Name" on the Factory RQC sheet, live-joined from
  // sku_codes.description via this record's own sku_code_id (never
  // snapshotted -- same freshness convention as production_run_machines
  // below). Null when this record has no linked SKU yet.
  product_name: string | null;
  // 2026-09-28 -- "No. of Trays" on the Factory RQC sheet: pallets_tested x
  // the linked SKU Version's own Trays per Sleeve (sku_versions.prod_pcs_
  // per_sleeve), the same derivation Goods Outward's own Trays field uses.
  // Computed client-side (flattenRqcDetail), never stored -- null until
  // both Number of Pallets and a Trays-per-Sleeve reference value exist.
  no_of_trays: number | null;
  // Legacy/display fallback only -- read live from production_runs.total_fg_pallets,
  // which Production no longer collects (see migration 0030). Prefer
  // fg_pallets_generated below, RQC's own editable field and the value
  // FG QR Generation actually uses.
  total_fg_pallets: number | null;
  // Production's own count -- sum of pallets_produced across every machine
  // entry feeding the linked run (migration 0039, task section 1). RQC's
  // approved pallets (fg_pallets_generated below) may never exceed this;
  // null when there's no linked Production Run to sum.
  total_pallets_produced: number | null;
  // "Number of FG Pallets Generated" -- as of migration 0039 this is a
  // denormalized running total (sum of approval_entries[].approved_pallets),
  // kept in sync by the backend purely for cheap display/back-compat.
  // approval_entries below is the real source of truth.
  fg_pallets_generated: number | null;
  // Section 11 -- brand-new field, manually entered here (never derived
  // from the logged-in user). The T<value> segment of the Batch Code.
  // Migration 0039: this is now just the default/last-used value shown when
  // adding a new approval entry -- each entry carries its own copy.
  table_person_number: string | null;
  // Section 11 -- every machine actually on the linked Production Run
  // (via production_run_machines), for the Machine Allocation dropdown.
  production_run_machines: { id: string; code: string }[];
  // Migration 0039 -- the incremental approval ledger. Replaces the old
  // single machine_allocations list below as the primary UI (kept for
  // back-compat with anything still reading the whole-record total).
  approval_entries: RqcApprovalEntry[];
  // Section 11 -- how fg_pallets_generated splits across those machines.
  // Deprecated by migration 0039's per-entry machine_allocations; kept only
  // for the legacy whole-run path (dev/test endpoint, Hold & Release).
  machine_allocations: RqcMachineAllocation[];
  shift: string | null;
  date: string | null;
  overall_result: string | null;
  status: string;
  defect_results: RqcDefectResult[];
  coa_observations: RqcCoaObservation[];
  // 2026-09-17 -- per-activity fields (RQC redesign, migration 0041/0042).
  // Each RqcRecord is now one dated inspection/approval activity: Number of
  // Pallets (tested), the one Machine these pallets came from, this
  // activity's own Shift and Date -- distinct from `shift`/`date` above,
  // which are the linked Production Run's values, shown as read-only
  // context/defaults on Page 1 of the wizard.
  pallets_tested: number | null;
  machine_id: string | null;
  activity_shift: string | null;
  activity_date: string | null;
}

// Payload for api.saveRqc -- the single atomic write for RQC (backend/
// app/api/rqc.py's PUT route). 2026-09-17: fg_pallets_generated,
// table_person_number, pallets_tested, machine_id, shift and activity_date
// are all written again (per-activity RQC redesign) -- manufacturer is
// still accepted for back-compat but the backend always overwrites it with
// the fixed "Cirkla INC" placeholder regardless of what's sent.
export interface RqcSavePayload {
  manufacturer: string | null;
  overall_result: string | null;
  fg_pallets_generated: number | null;
  table_person_number: string | null;
  pallets_tested: number | null;
  machine_id: string | null;
  shift: string | null;
  activity_date: string | null;
  save_mode: "draft" | "final";
  defect_results: RqcDefectResult[];
  coa_observations: RqcCoaObservation[];
}

// 2026-09-17 -- COA, decoupled from RqcRecord: one entry per SHIPMENT (see
// backend/app/api/rqc_coa.py). Find-or-create by shipment_number (POST),
// atomic whole-table save (PUT).
export interface RqcCoaEntry {
  id: string;
  shipment_number: string;
  coa_observations: RqcCoaObservation[];
}

// Payload for api.createRqcApprovalEntry -- backend POST
// /rqc/{record_id}/approval-entries (migration 0039).
export interface RqcApprovalEntryPayload {
  entry_date: string;
  approved_pallets: number;
  table_person_number: string | null;
  machine_allocations: { machine_id: string; fg_pallets_count: number }[];
}

// ---------------------------------------------------------------------------
// Customer Shipment / Shipment Picking -- downstream of FG Storage:
//   FG Storage -> Customer Shipment -> Shipment Picking
// List/detail reads are direct-Supabase (see lib/api.ts); FastAPI is only
// used for the one atomic create transaction, delete, and the pick/undo-pick
// actions. Customer Shipment is create-once (no edit, no own status).
// ---------------------------------------------------------------------------

export interface CustomerShipmentListItem {
  id: string;
  shipment_number: string;
  container_number: string;
  customer: string;
  sku_summary: string; // e.g. "SKU-A / V1, SKU-B / V2"
  total_pallets: number;
  created_at: string;
}

// 2026-09-28 -- the Production Run(s) actually linked to a line item, so
// Trays (pcs) can be derived (SUM(total_fg_pallets) x Trays per Sleeve)
// instead of hand-typed -- see customer_shipment_service.
// compute_pcs_from_production_runs.
export interface LinkedProductionRun {
  id: string;
  run_number: string;
  total_fg_pallets: number;
}

export interface CustomerShipmentLineItem {
  id: string;
  sku_code_id: string | null;
  sku_version_id: string | null;
  sku_code: string | null;
  sku_version: string | null;
  pallets_required: number;
  // Section 13.
  pcs: number | null;
  pcs_per_sleeve: string | null;
  production_runs: LinkedProductionRun[];
}

export interface ShipmentPickingRequestSummary {
  id: string;
  sku_code: string | null;
  sku_version: string | null;
  pallets_required: number;
  pallets_picked: number;
  status: string;
}

export interface CustomerShipmentDetail {
  id: string;
  shipment_number: string;
  container_number: string;
  customer: string;
  created_at: string;
  line_items: CustomerShipmentLineItem[];
  picking_requests: ShipmentPickingRequestSummary[];
}

// Draft-form line item shape, before save (no id yet -- keyed locally).
export interface CustomerShipmentLineItemDraft {
  key: string;
  // 2026-09-24 -- Goods Outward Edit. Set to the real CustomerShipmentLineItem
  // id when this row is an existing, already-saved line item being edited;
  // null/undefined for a brand-new row (create flow, or a row freshly added
  // while editing) -- same "id present = update, id absent = insert"
  // convention the PUT payload itself uses (CustomerShipmentLineItemUpdateIn).
  id?: string | null;
  sku_code_id: string | null;
  sku_version_id: string | null;
  pallets_required: string | number;
  // Section 13.
  pcs: string | number;
  pcs_per_sleeve: string;
  // Goods Outward only (screen helper, not saved): Trays per Pallet, so Total Trays = Pallets x this.
  pcs_per_pallet?: string;
  // 2026-09-28 -- Production Run(s) this line item's Trays are derived
  // from; empty means Trays stays a manual, hand-typed value.
  production_run_ids: string[];
}

export interface CustomerShipmentCreatePayload {
  customer: string;
  shipment_number?: string | null; // optional: blank = the Container Number
  customer_po?: string | null;
  line_items: {
    sku_code_id: string; sku_version_id: string; pallets_required: number;
    pcs?: number | null; pcs_per_sleeve?: string | null; production_run_ids?: string[];
  }[];
}

// 2026-09-24 -- Goods Outward Edit payload (api.updateCustomerShipment,
// backend PUT /api/v1/customer-shipments/{id}). Same shape as
// CustomerShipmentCreatePayload's line_items, plus each item's own
// optional `id` (see CustomerShipmentLineItemDraft's docstring).
export interface CustomerShipmentUpdatePayload {
  customer: string;
  shipment_number?: string | null;
  customer_po?: string | null;
  line_items: {
    id?: string | null;
    sku_code_id: string;
    sku_version_id: string;
    pallets_required: number;
    pcs?: number | null;
    pcs_per_sleeve?: string | null;
    production_run_ids?: string[];
  }[];
}

export interface CustomerShipmentCreateResult {
  id: string;
  shipment_number: string;
  container_number: string;
  customer: string;
  line_items: { id: string; sku_code: string | null; sku_version: string | null; pallets_required: number }[];
}

export interface ShipmentPickingListItem {
  id: string;
  shipment_number: string | null;
  customer: string | null;
  sku_code: string | null;
  sku_version: string | null;
  pallets_required: number;
  pallets_picked: number;
  status: string;
  created_at: string;
}

export interface ShipmentPickingPick {
  id: string;
  pallet_id: string;
  pallet_display_id: string | null;
  picked_at: string;
}

export interface ShipmentPickingDetail {
  id: string;
  shipment_number: string | null;
  container_number: string | null;
  customer: string | null;
  sku_code: string | null;
  sku_version: string | null;
  pallets_required: number;
  status: string;
  picks: ShipmentPickingPick[];
}

// ---------------------------------------------------------------------------
// Factory OS Module 6 -- Goods Outward: Customer Shipment + Shipment
// Picking combined into ONE module/page for the Factory product. Reuses
// the exact same customer_shipments / customer_shipment_line_items /
// shipment_picking_requests / shipment_picking_picks tables and the exact
// same FastAPI routes (create, delete, pick, undo-pick) as Falcon's own
// separate Customer Shipment / Shipment Picking pages -- no new tables, no
// new backend routes. Only the read shape is new (a combined Supabase
// select joining a shipment's line items straight to each one's own
// picking request and its individual picks), and a client-side aggregate
// "status" (pending/partial/complete) computed the same way
// shipment_picking_service._recompute_status computes each line item's own
// status, just rolled up: complete only when every line item's own request
// is complete, pending only when none has been picked at all, else partial.
// ---------------------------------------------------------------------------

export interface GoodsOutwardPick {
  id: string;
  pallet_id: string;
  pallet_display_id: string | null;
  batch_code: string | null;
  picked_at: string;
  // The Production Run that generated this specific pallet
  // (pallets.source_production_run_id), read straight off the pallet -- no
  // manual linking needed. Null for a pallet generated some other way (e.g.
  // pre-dating that column, or not FG).
  production_run: string | null;
}

export interface GoodsOutwardLineItem {
  id: string; // CustomerShipmentLineItem id
  sku_code_id: string | null;
  sku_version_id: string | null;
  sku_code: string | null;
  sku_version: string | null;
  pallets_required: number;
  /** Trays ordered on the Zoho sales order for this SKU (reference only). */
  po_trays: number | null;
  /** migration 0141: the sales order this line fills and how many trays of it ship on this record. */
  sales_order_id: string | null;
  ship_trays: number | null;
  sales_order_number: string | null;
  sales_order_customer_po: string | null;
  pcs: number | null;
  pcs_per_sleeve: string | null;
  production_runs: LinkedProductionRun[];
  // The 1:1 ShipmentPickingRequest fanned out for this line item at create
  // time (always present -- see customer_shipment_service.create_
  // customer_shipment). Null only in the impossible case of a line item
  // predating that fan-out guarantee.
  picking_request_id: string | null;
  status: "pending" | "partial" | "complete";
  picks: GoodsOutwardPick[];
}

/** Goods Outward status (migration 0130): the first three follow the pallet scans, the last two are set by hand. */
export interface SalesOrderSummary {
  id: string;
  sales_order_number: string;
  customer: string;
  customer_po: string | null;
  po_date: string | null;
  ordered_trays: number;
  on_shipments_trays: number;
  remaining_trays: number;
  shipment_count: number;
  shipment_numbers: string | null;
}

export type GoodsOutwardStatus = "pending" | "pickup_in_process" | "pickup_complete" | "out_for_delivery" | "delivered";

export interface GoodsOutwardListItem {
  id: string;
  shipment_number: string;
  container_number: string;
  customer: string;
  /** Fieldale: the Zoho sales order's Reference# (the customer's PO), its SO number, and the trays ordered (a reference). Migration 0123. */
  customer_po: string | null;
  sales_order_number: string | null;
  po_trays: number | null;
  sku_summary: string;
  /** Distinct sales orders on this record's lines (a record can carry several). */
  sales_order_numbers: string[];
  pallets_required_total: number;
  pallets_picked_total: number;
  status: "pending" | "partial" | "complete";
  shipment_status: GoodsOutwardStatus;
  created_at: string;
}

// Minimal shape for a scanned pallet's read-only preview (api.
// previewScannedFgPallet), used only to route a Goods Outward scan to the
// right line item's picking request before the real pick call. Deliberately
// not the shared `Pallet` type -- that type carries only SKU snapshot text
// (for display), while this needs the real sku_code_id/sku_version_id FKs
// to match against GoodsOutwardLineItem's own ids, the same identity
// comparison shipment_picking_service.pick_pallet_for_request performs
// server-side (never a text/snapshot comparison).
export interface GoodsOutwardScannedPallet {
  id: string;
  display_id: string;
  sku_code_id: string | null;
  sku_version_id: string | null;
  sku_code: string | null;
  sku_version: string | null;
  lifecycle_status: PalletLifecycleStatus;
}

export interface GoodsOutwardDetail {
  id: string;
  shipment_number: string;
  container_number: string;
  customer: string;
  customer_po: string | null;
  sales_order_number: string | null;
  po_trays: number | null;
  created_at: string;
  line_items: GoodsOutwardLineItem[];
  status: "pending" | "partial" | "complete";
  shipment_status: GoodsOutwardStatus;
  // 2026-09-28 -- the Outward Vehicle Inspection auto-created for this
  // shipment (always present -- see ovi_service.create_pending_for_shipment)
  // embedded here so GoodsOutwardDetailPanel can open/resume it (and
  // auto-open it once picking completes) without a second round trip. Only
  // {id,status}, not the full record -- the full OviDetail is fetched
  // lazily via api.getOvi only when the user/flow actually opens it.
  outward_inspection: { id: string; status: string } | null;
}

// ---------------------------------------------------------------------------
// 2026-09-25 -- Goods Outward "Print Packing List". A dedicated read (not
// folded into GoodsOutwardDetail's own Supabase select, to keep that read
// light) joining a shipment's line items to their SKU Code/Version
// packaging-spec reference data, plus the selected Customer's own address
// (customer_shipments.customer is a plain text snapshot, not a foreign
// key, so this is looked up by name). Trays/Combo and Total Quantity
// (Trays) are computed client-side for the live preview, then recomputed
// server-side (packing_list_service.generate_packing_list_pdf) for the
// actual PDF -- never trusted from the client.
// ---------------------------------------------------------------------------

export interface PackingListLineItem {
  id: string; // CustomerShipmentLineItem id
  sku_code: string | null;
  description: string | null;
  hs_code: string | null;
  case_size: string | null;
  trays_per_sleeve: string | null;
  sleeves_per_combo: string | null;
  uom: string | null;
  total_combo: number | null;
}

export interface PackingListData {
  shipment_id: string;
  shipment_number: string;
  customer: string;
  customer_address: string | null;
  po_number: string | null;
  po_date: string | null;
  pi_number: string | null;
  ship_to_address: string | null;
  trailer_number: string | null;
  line_items: PackingListLineItem[];
}

export interface PackingListSavePayload {
  po_number: string | null;
  po_date: string | null;
  pi_number: string | null;
  ship_to_address: string | null;
  trailer_number?: string | null;
  // 2026-09-28 -- hs_code/case_size/trays_per_sleeve/sleeves_per_combo are
  // still "once per SKU Version" reference data (see
  // packing_list_service.save_packing_list_fields): a value sent here is
  // written back onto the line item's own SKU Version, not just this one
  // shipment, so it shows up on the SKU Names admin screen too. Sending
  // null/omitting leaves whatever's already there untouched.
  line_items: {
    id: string;
    uom: string | null;
    total_combo: number | null;
    hs_code?: string | null;
    case_size?: string | null;
    trays_per_sleeve?: string | null;
    sleeves_per_combo?: string | null;
  }[];
}

// ---------------------------------------------------------------------------
// Outward Vehicle Inspection -- auto-created (never manually) the instant a
// Customer Shipment is recorded. NOT linked to RQC. List/detail reads are
// direct-Supabase; the one editable-fields save (Truck/Invoice/Transporter/
// Seal/Quantity + the 7-question checklist + Remarks) goes through FastAPI,
// same split as RQC/IPQC.
// ---------------------------------------------------------------------------

// 2026-09-28 -- reworded to match the reference checklist image (same 7-item
// wording Factory's Inward Vehicle Inspection checklist got in migration
// 0066), for Goods Outward's new "pick pallets -> Outward Vehicle
// Inspection" flow. Must stay in sync with OVI_QUESTIONS in ovi_service.py.
// Only the label text changed -- `sr` values (what answers are actually
// keyed by) are untouched, so existing OVI records/answers are unaffected.
export const OVI_QUESTIONS: { sr: number; label: string }[] = [
  { sr: 1, label: "Vehicle is clean & dry" },
  { sr: 2, label: "No objectionable odour" },
  { sr: 3, label: "No insects, rodents or signs of pest activity" },
  { sr: 4, label: "No floor damage or contamination risk" },
  { sr: 5, label: "No water leakage" },
  { sr: 6, label: "No rust inside the container / trailer" },
  { sr: 7, label: "No damaged boxes/packages observed" },
];

export interface OviListItem {
  id: string;
  shipment_number: string | null;
  invoice_number: string | null;
  status: string;
  date: string | null;
}

export interface OviAnswer {
  question_sr: number;
  answer: "ok" | "not_ok" | null;
}

// Fixed loading-photo slots, transcribed from the "Loading Container
// Process" template -- same list/order as OVI_IMAGE_TYPES in
// ovi_service.py. Each slot holds at most one photo (replace, not
// add-more), same convention as Inward Vehicle Inspection's single-image
// fields (container/truck/seal/condition/empty_container).
export type OviImageType =
  | "license_plate" | "container_number" | "before_loading"
  | "row_1" | "row_2" | "row_3" | "row_4" | "row_5" | "row_6" | "row_7" | "row_8" | "row_9" | "row_10" | "row_11"
  | "seal_half" | "seal_entire" | "lead_seal" | "weighbridge_record";

export const OVI_IMAGE_TYPES: { key: OviImageType; label: string }[] = [
  { key: "license_plate", label: "License Plate" },
  { key: "container_number", label: "Container Number" },
  { key: "before_loading", label: "Before Loading" },
  { key: "row_1", label: "First Row" },
  { key: "row_2", label: "Second Row" },
  { key: "row_3", label: "Third Row" },
  { key: "row_4", label: "Fourth Row" },
  { key: "row_5", label: "Fifth Row" },
  { key: "row_6", label: "Sixth Row" },
  { key: "row_7", label: "Seventh Row" },
  { key: "row_8", label: "Eighth Row" },
  { key: "row_9", label: "Ninth Row" },
  { key: "row_10", label: "Tenth Row" },
  { key: "row_11", label: "Eleventh Row" },
  { key: "seal_half", label: "Seal Half of the Container" },
  { key: "seal_entire", label: "Seal the Entire Container" },
  { key: "lead_seal", label: "Lead Seal" },
  { key: "weighbridge_record", label: "Weigh Bridge Record" },
];

export interface OviImage {
  id: string;
  image_type: OviImageType;
  public_url: string | null;
  sort_order: number;
}

export interface OviDetail {
  id: string;
  customer_shipment_id: string;
  shipment_number: string | null;
  customer_name: string | null;
  quantity: string | null;
  quantity_unit: string;
  truck_number: string | null;
  invoice_number: string | null;
  transporter_name: string | null;
  seal_number: string | null;
  remarks: string | null;
  status: string;
  answers: OviAnswer[];
  images: OviImage[];
}

export interface OviSavePayload {
  truck_number: string | null;
  invoice_number: string | null;
  transporter_name: string | null;
  seal_number: string | null;
  quantity: string | null;
  quantity_unit: string;
  remarks: string | null;
  save_mode: "draft" | "final";
  answers: OviAnswer[];
}

// ---------------------------------------------------------------------------
// Machine Downtime -- fully independent of the shipment workflow. Full CRUD
// direct-Supabase (RLS-gated: Create/Delete Admin-only, Edit open to any
// user with edit permission), no FastAPI at all.
// ---------------------------------------------------------------------------

export interface MachineDowntimeRecord {
  id: string;
  machine_id: string | null;
  machine: string | null;
  shift: string | null;
  start_time: string | null;
  end_time: string | null;
  duration_minutes: number | null;
  reason: string | null;
  status: string;
  created_at: string;
}

export interface MachineDowntimeSavePayload {
  machine_id: string | null;
  machine: string | null;
  shift: string | null;
  start_time: string | null;
  end_time: string | null;
  duration_minutes: number | null;
  reason: string | null;
  status: "draft" | "saved";
}

// -- Hold & Release ----------------------------------------------------
// The five modules a "hold" status can occur in -- each with its own
// existing module_permissions scope, reused here (see migration 0024).
export type HoldReleaseModule = "inward_vehicle_inspection" | "inward_qc" | "ipqc" | "rqc" | "outward_vehicle_inspection";

export interface HoldReleaseRecord {
  id: string;
  module: HoldReleaseModule;
  record_id: string;
  date_of_hold: string | null;
  product_name: string | null;
  batch_code: string | null;
  point_of_detection: string | null;
  qty_of_hold: string | null;
  reason_for_hold: string | null;
  record_filled_by: string | null;
  date_of_decision: string | null;
  disposition: string | null;
  reason_of_disposition: string | null;
  qty_decided: string | null;
  done_by: string | null;
  approved_by: string | null;
  status: "draft" | "completed";
}

export type HoldReleaseSavePayload = Omit<HoldReleaseRecord, "id" | "module" | "record_id">;


// ---------------------------------------------------------------------------
// Factory OS Module 1 -- Goods Receipt (migration 0045)
// ---------------------------------------------------------------------------

export type GoodsReceiptStatus = "draft" | "pending" | "partial" | "received";
export type GoodsReceiptEntryStatus = "pending" | "inwarded";

export interface GoodsReceiptEntry {
  id: string;
  // The PO line's own identifier (A1, V6, ...) -- this IS the shipment number.
  shipment_number: string;
  // Per container (migration 0050): a PO can mix materials.
  category: Category | null;
  sku_code_id: string;
  sku_version_id: string | null;
  sku_code: string | null;
  sku_version: string | null;
  // 2026-09-30 -- the SKU's own descriptive name (sku_codes.code, e.g. "PET
  // Strap", "Corner Protector"). For the 7 real QC categories this is
  // redundant with the category label (every SKU tagged "polybag" really
  // is a polybag), but for the newer catch-all categories (packaging/ppe/
  // pallet) many different, unrelated SKUs share one category -- "Packaging"
  // on every row of a PO with PET Strap, Corner Protector and Stretch wrap
  // tells you nothing. See goodsReceiptCategoryLabel in
  // GoodsReceiptDetailPanel.tsx, which prefers this over the category label
  // for exactly those catch-all categories.
  sku_name: string | null;
  po_quantity: number;
  received_quantity: number | null;
  unit: QuantityUnit;
  pallet_count: number | null;
  // 2026-09-30 -- for a container with no real Container/Shipment Number
  // from Zoho (shipment_number is an auto-generated "AUTO-####"), Quantity
  // (Pallets) no longer decides how many QR codes get printed: the boxes
  // configuration behind that number is unknown, so it's asked separately
  // at Inward. Null means "not asked" (a manual-shipment entry, or an
  // auto-shipment entry inwarded before this field existed) -- QR
  // generation falls back to pallet_count in that case. See
  // goods_receipt_generate_pallets (migration 0080) and GrQuickInwardForm.tsx.
  qr_quantity: number | null;
  // Migration 0099 -- Soaker Pad packing, compulsory at Inward (Factory). Null until filled in.
  pcs_per_box?: number | null;
  boxes_per_pallet?: number | null;
  // 2026-09-30 (migration 0080) -- Certificate of Analysis upload, required
  // before QR generation for Polybag/Soaker Pad/CFB entries specifically
  // (see GrCoaField.tsx / needsCoa()). Uploaded via FastAPI (not
  // Supabase-direct, matching the existing Inward QC COA pattern) since it's
  // a real file, not a jsonb-friendly value.
  coa_storage_path: string | null;
  coa_filename: string | null;
  status: GoodsReceiptEntryStatus;
  inwarded_at: string | null;
  // Every delivery of this container: the first inward, then any
  // "Inward remaining" (migration 0056).
  inward_events?: { received_quantity: number; pallet_count: number; unit: string; kind: "initial" | "remaining"; inwarded_at: string }[];
  qr_batch: { id: string; batch_display_id: string; status: "pending" | "generated"; quantity: number } | null;
  // 2026-09-28 -- the Inward Inspection this entry's "Inward" click opened
  // (see GrInwardWizard.tsx), if any. Draft/Hold means the entry is still
  // Pending and the row shows "Resume Inspection"/"View Inspection" instead
  // of "Inward"; an inspection reaching Approved is what actually performs
  // the real inward (status flips to "inwarded" separately, at that point)
  // -- this field itself doesn't change once Approved.
  inward_inspection?: { id: string; status: InspectionStatus } | null;
  // Falcon (migration 0082): the Inward QC record this entry became once
  // inwarded, and how many per-pallet Batch Numbers have been captured.
  qc?: { id: string; status: QcStatus } | null;
  batch_count?: number;
}

export interface GoodsReceiptDetail {
  id: string;
  po_number: string;
  category: Category | null;
  vendor_id: string | null;
  vendor_name: string;
  status: GoodsReceiptStatus;
  created_at: string;
  updated_at: string | null;
  entries: GoodsReceiptEntry[];
  // Synced from Zoho Books (migration 0054).
  zoho_purchaseorder_id?: string | null;
  zoho_cancelled?: boolean;
  zoho_synced_at?: string | null;
  zoho_sync_notes?: string[];
}

export interface GoodsReceiptListItem {
  id: string;
  po_number: string;
  categories: Category[];
  vendor_name: string;
  status: GoodsReceiptStatus;
  created_at: string;
  container_count: number;
  inwarded_count: number;
  pallet_total: number;
  sku_summary: string;
  from_zoho: boolean;
  zoho_cancelled: boolean;
}

/** Local-only editing row in the New/Edit panel. `id` is set for a row
 * that already exists server-side; `locked` for one already inwarded. */
export interface GoodsReceiptEntryDraft {
  key: string;
  id: string | null;
  locked: boolean;
  shipment_number: string;
  // Only chosen by hand for a Tray SKU (RM / LNP Tray); any other
  // SKU's material is its category.
  category: Category | "";
  sku_code_id: string | null;
  sku_version_id: string | null;
  po_quantity: string;
  unit: QuantityUnit;
}

export interface GoodsReceiptSavePayload {
  po_number: string;
  vendor_id: string;
  as_draft: boolean;
  entries: {
    id?: string | null; shipment_number: string; category: Category | null;
    sku_code_id: string; sku_version_id: string | null; po_quantity: number; unit: QuantityUnit;
  }[];
}

export interface GoodsReceiptInwardPayload {
  received_quantity: number;
  unit: QuantityUnit;
  // 2026-09-30 -- optional: only materials that genuinely arrive on
  // pallets (trays, via the full wizard; Soaker Pad, via GrQuickInwardForm)
  // send this. Everything else auto-shipment (Polybag/CFB/Glue/...) has no
  // meaningful pallet count, so it's omitted rather than faked.
  pallet_count?: number;
  // Tray rows synced from Zoho have no stage yet: RM / LNP Tray.
  category?: Category;
  // 2026-09-30 -- see GoodsReceiptEntry.qr_quantity. Only ever sent for an
  // auto-shipment entry (GrQuickInwardForm.tsx); omitted otherwise.
  qr_quantity?: number;
}

// ---------------------------------------------------------------------------
// Falcon IPQC -- Burst Test, Pinhole Test, attachments (migration 0090).
// Source: "Burst Test Container wise Record Sheet". Burst: above 16 inHg is
// acceptable, below 16 inHg fails; EXACTLY 16 is not defined by the sheet, so
// it is "undetermined" and the test cannot be saved as final while it stands.
// ---------------------------------------------------------------------------
export type IpqcTestKind = "burst" | "pinhole";
export type IpqcTestStatus = "draft" | "passed" | "failed";
export const BURST_THRESHOLD_INHG = 16;

export interface IpqcAttachment {
  id: string;
  filename: string;
  content_type: string | null;
  size_bytes: number | null;
  public_url: string | null;
  uploaded_by_name: string | null;
  created_at: string | null;
}

export interface IpqcTestEvent {
  id: string;
  action: string; // created | saved | attachment_added | attachment_removed
  status_after: string | null;
  detail: string | null;
  user_name: string | null;
  created_at: string | null;
}

export interface IpqcTestCommon {
  id: string;
  production_run_id: string;
  run_number: string | null;
  machine_id: string;
  machine_code: string;
  sku_code: string | null;
  sku_version: string | null;
  shift: string | null;
  production_date: string | null;
  test_number: number;
  container_number: string | null;
  remarks: string | null;
  status: IpqcTestStatus;
  fail_count: number;
  tested_at: string | null;
  recorded_by_name: string | null;
  updated_by_name: string | null;
  updated_at: string | null;
  attachments: IpqcAttachment[];
  events: IpqcTestEvent[];
  created: boolean;
}

export interface BurstReading {
  sr: number;
  sealing_temp_c: number | string | null;
  sealing_time_s: number | string | null;
  burst_inhg: number | string | null;
  result: "pass" | "fail" | "undetermined" | null;
}
export interface BurstTest extends IpqcTestCommon {
  undetermined_count: number;
  readings: BurstReading[];
}

export interface PinholeReading {
  sr: number;
  shot_number: string | null;
  avg_weight_g: number | string | null;
  trays_failed: number | null;
  remarks: string | null;
  result: "pass" | "fail" | null;
}
export interface PinholeTest extends IpqcTestCommon {
  sku_weight: string | null;
  readings: PinholeReading[];
}

export interface IpqcTestListItem {
  id: string;
  run_number: string | null;
  production_run_id: string;
  machine_code: string;
  sku_code: string | null;
  sku_version: string | null;
  shift: string | null;
  test_number: number;
  container_number: string | null;
  status: IpqcTestStatus;
  reading_count: number;
  attachment_count: number;
  tested_at: string | null;
  recorded_by_name: string | null;
}

export interface IpqcRunMachine {
  machine_id: string;
  machine_code: string;
  sku_code: string | null;
  sku_version: string | null;
}
export interface IpqcRunOption {
  production_run_id: string;
  run_number: string;
  shipment_number: string | null;
  shift: string | null;
  production_date: string | null;
  sku_code: string | null;
  sku_version: string | null;
  machines: IpqcRunMachine[];
  all_machines: IpqcRunMachine[];
}

export interface BurstTestSavePayload {
  save_mode: "draft" | "final";
  container_number: string | null;
  remarks: string | null;
  readings: { sealing_temp_c: string; sealing_time_s: string; burst_inhg: string }[];
}
export interface PinholeTestSavePayload {
  save_mode: "draft" | "final";
  container_number: string | null;
  remarks: string | null;
  readings: { shot_number: string; avg_weight_g: string; trays_failed: string; remarks: string }[];
}

// ---------------------------------------------------------------------------
// Shift Record (migration 0103) -- Factory only
// ---------------------------------------------------------------------------
export type ShiftRecordUnit = "Pallets" | "Trays" | "Boxes" | "Pcs" | "Kgs" | "Units";

export interface ShiftRecordMaterial {
  id: string;
  sort_order: number;
  sku_code_id: string | null;
  sku_code: string | null;
  category: string | null;
  pallet_display_id: string | null;
  quantity: number;
  unit: string;
  fully_consumed: boolean;
  inventory_quantity: number | null;
}

export interface ShiftRecordFgPallet {
  id: string;
  display_id: string;
  qr_payload: string | null;
  lifecycle_status: string;
  trays: number | null;
}

export interface ShiftRecordListItem {
  id: string;
  display_id: string;
  /** 1, 2, 3 ... within the same production date and shift (migration 0136). */
  record_no: number | null;
  record_date: string;
  shift: string;
  machine: string | null;
  shift_supervisor: string | null;
  fg_sku_code: string | null;
  trays_produced: number;
  fg_pallets: number;
  loose_trays: number;
  loose_carried_in: number;
  fg_generated_at: string | null;
  scrap_trays: number;
  hold_trays: number;
  cum_hold_yes: boolean | null;
  cum_hold_fg_trays: number;
  cum_hold_scrap_trays: number;
  materials: string;
  recorded_by: string | null;
  recorded_at: string;
}

/** One production date + shift (migration 0136 view shift_record_groups). `consolidated` flips by itself, in factory local time,
 *  from the start of the 2nd day after the production date. Everything here is computed from the individual records. */
export interface ShiftRecordGroup {
  record_date: string;
  shift: string;
  record_count: number;
  consolidated: boolean;
  trays_produced: number;
  scrap_trays: number;
  hold_trays: number;
  cum_hold_fg_trays: number;
  cum_hold_scrap_trays: number;
  fg_pallets: number;
  loose_trays: number;
  records_generated: number;
  records_qr_pending: number;
  first_recorded_at: string;
  last_recorded_at: string;
  last_edited_at: string | null;
  machines: string | null;
  supervisors: string | null;
  recorded_by_names: string | null;
  fg_sku_codes: string | null;
}
export interface ShiftRecordGroupSku {
  fg_sku_code: string; record_count: number; trays_produced: number; scrap_trays: number; hold_trays: number;
  cum_hold_fg_trays: number; fg_pallets: number; loose_trays: number;
}
export interface ShiftRecordGroupMaterial { sku_code: string; unit: string; quantity: number; lines: number }
/** A list row: a consolidated group (one row, expandable) or the individual records of a not-yet-consolidated group. */
export interface ShiftRecordListRow {
  key: string;
  group: ShiftRecordGroup;
  materials: ShiftRecordGroupMaterial[];
  records: ShiftRecordListItem[] | null;   // null for a consolidated group until it is expanded
}

export interface ShiftRecordDetail extends ShiftRecordListItem {
  /** The other machine sections saved in the same form (migration 0139); empty for a single-machine record. */
  entry_records: { id: string; display_id: string; record_no: number | null; fg_sku_code: string | null; machine: string | null }[];
  shipment_number: string | null;
  total_pcs_per_pallet: number | null;
  notes: string | null;
  scrap_reason: string | null;
  client_time: string | null;
  qr_batch: string | null;
  fg_sku_code_id: string | null;
  machine_id: string | null;
  edited_at: string | null;
  material_lines: ShiftRecordMaterial[];
  pallets: ShiftRecordFgPallet[];
}

export interface ShiftRecordScanPreview {
  pallet_id: string;
  display_id: string;
  category: string | null;
  sku_code_id: string | null;
  sku_code: string | null;
  sku_version_id: string | null;
  sku_version: string | null;
  shipment_number: string | null;
  // what one whole pallet holds, when Goods Receipt recorded it
  trays_per_pallet: number | null;
  pcs_per_pallet: number | null;
  boxes_per_pallet: number | null;
  kg_per_box: number | null;
}

/** One form, several machine sections (migration 0139): the shared shift details plus one payload per machine. */
export interface ShiftRecordMultiPayload {
  request_id?: string;
  record_date: string;
  shift: string;
  shift_supervisor?: string | null;
  sections: Omit<ShiftRecordSavePayload, "record_date" | "shift" | "shift_supervisor" | "request_id">[];
}
export interface ShiftRecordMultiResult {
  entry_id: string;
  duplicate: boolean;
  records: { id: string; display_id: string }[];
}
export interface ShiftRecordSavePayload {
  /** Client-made id for this save; a repeated submit (double click, retry) with the same id returns the same record. */
  request_id?: string;
  record_date: string;
  shift: string;
  machine_id?: string | null;
  shift_supervisor?: string | null;
  client_time?: string;
  notes?: string;
  trays_produced: number;
  scrap_trays: number;
  hold_trays: number;
  cum_hold_yes?: boolean | null;
  cum_hold_fg_trays?: number;
  cum_hold_scrap_trays?: number;
  scrap_reason?: string;
  total_pcs_per_pallet?: number | null;
  materials: { sku_code_id: string | null; scan: string; quantity: number; unit: ShiftRecordUnit; fully_consumed: boolean }[];
}
