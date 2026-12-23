import { getAuthHeader } from "./session";
import { supabase } from "./supabaseClient";
import { cachedList, invalidateListCache, invalidateListCacheEndingWith, listCacheKey } from "./listCache";
import { getCurrentProduct } from "./currentProduct";
import type { ShiftRecordMultiPayload, ShiftRecordMultiResult,
  InspectionDetail, InspectionListItem, SkuCode, SkuVersion, ChecklistItemRef, MeResponse, Category, ImageType, LineItem,
  QcMeta, QcListItem, QcDetail, QcManualCategory, QcAttributeDefinition, QcFgtrayCriterion, QcSamplingPlanTier,
  Pallet, QrGenerationListItem, QrGenerationDetail, StorageRecordDetail, LocationRef, LocationAdmin, ProductionRun,
  Vendor, Machine, Customer, MaterialConsumptionListItem, MaterialConsumptionDetail, MaterialConsumptionScanPreview, SecondaryMaterialCategory,
  MaterialConsumptionPalletRow, ProductionListItem, ProductionDetail, ProductionMachineEntry, ProductionSavePayload,
  IpqcListItem, IpqcDetail, IpqcSavePayload,
  IpqcTestKind, IpqcTestListItem, IpqcRunOption, IpqcAttachment, BurstTest, PinholeTest, BurstTestSavePayload, PinholeTestSavePayload,
  RqcListItem, RqcDetail, RqcSavePayload, RqcApprovalEntryPayload, RqcCoaEntry, RqcCoaObservation,
  CustomerShipmentListItem, CustomerShipmentDetail, CustomerShipmentCreatePayload, CustomerShipmentCreateResult, CustomerShipmentUpdatePayload, LinkedProductionRun,
  ShipmentPickingListItem, ShipmentPickingDetail, PalletLifecycleStatus,
  GoodsOutwardListItem, SalesOrderSummary, GoodsOutwardDetail, GoodsOutwardLineItem, GoodsOutwardStatus, GoodsOutwardScannedPallet,
  PackingListData, PackingListLineItem, PackingListSavePayload, FgInventoryRow,
  OviListItem, OviDetail, OviSavePayload, OviImageType, OviImage,
  MachineDowntimeRecord, MachineDowntimeSavePayload,
  HoldReleaseModule, HoldReleaseRecord, HoldReleaseSavePayload,
  AppUser, UserCreateInput, UserUpdateInput,
  PortfolioAccessMe, PortfolioAccess, PortfolioAccessInput, PortfolioAccessUpdateInput,
  GoodsReceiptDetail, GoodsReceiptListItem, GoodsReceiptSavePayload, GoodsReceiptInwardPayload, GoodsReceiptEntry,
  ShiftRecordListItem, ShiftRecordListRow, ShiftRecordGroup, ShiftRecordGroupSku, ShiftRecordGroupMaterial, ShiftRecordDetail, ShiftRecordScanPreview, ShiftRecordSavePayload,
  InventoryListResponse, InventoryDetail, InspectionStatus, QcStatus,
} from "./types";

// Static, never-changing business constants -- mirrored 1:1 from
// backend/app/domain/inward_qc_service.py's own hardcoded Python dicts
// (MANUAL_CATEGORIES, QC_COUNT_LABEL, CONCLUSION_LABEL). These never touch
// the DB on the backend either; GET /api/v1/inward-qc/meta was serving them
// over the network alongside three real table reads for no reason other
// than convenience of returning one bundled object.
// Alphabetical -- matches the backend's own `sorted(svc.MANUAL_CATEGORIES)`
// exactly, since CategoryPicker renders these in array order and a
// different order here would be a visible (if minor) UI change.
const QC_MANUAL_CATEGORIES: QcManualCategory[] = ["cfb", "glue", "pad", "polybag"];
const QC_COUNT_LABEL: Record<string, string> = {
  pad: "Number of pads to be checked", polybag: "Number of bags to be checked",
  cfb: "Number of bags to be checked", glue: "Number of units to be checked",
  // India report forms -- the label each printed report uses.
  rm_tray: "No. of Samples Checked", in_pad: "No. of pads checked", in_polybag: "No. of bags checked",
  in_cfb: "No. of box checked", film: "No. of rolls checked", corner_protector: "No. of Corner Protector checked",
};
const QC_CONCLUSION_LABEL: Record<string, string> = {
  pad: "Suggestions", polybag: "Conclusion", cfb: "Conclusion", glue: "Conclusion",
  rm_tray: "Conclusion", in_pad: "Suggestions", in_polybag: "Remarks", in_cfb: "Conclusion",
  film: "Conclusion", corner_protector: "Suggestions",
};

// Reference/master data (machines, vendors, SKUs) changes only through the
// admin screens and is read on nearly every module's mount (Production and
// Material Consumption both fetch `machines`, the Inward Vehicle Inspection
// wizard fetches `vendors` per category, etc.) -- before this, every one of
// those mounts paid a full network round trip for data that's effectively
// static minute-to-minute. Same cachedList/staleMs convention already used
// for Inward QC's/Inward Vehicle Inspection's meta reads (see those
// page.tsx files' own REFERENCE_STALE_MS), just centralized here in api.ts
// so every caller of machines()/vendors()/skus() benefits without each page
// having to know caching exists. `ref:*`-prefixed keys are invalidated by
// the matching admin-screen create/update/delete mutation below, so an
// edit on /machines, /vendors, or /skus is visible on the very next read
// instead of waiting out the stale window.
const REFERENCE_STALE_MS = 5 * 60_000;

const BASE = process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:8000";

/** Default page size for every paginated list fetch below (Supabase
 * `.range()` and the FastAPI `page_size` query param alike) -- matches the
 * `inward_qc.py`/`inward_vehicle_inspections.py` reference pattern
 * (PERF_AUDIT.md findings #1-#6). */
const LIST_PAGE_SIZE = 50;

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Hybrid architecture Phase 1/2 -- reads and simple master-data CRUD for
 * SKUs/Vendors/Machines/Locations/reference and every module's list/detail
 * now go straight to Supabase (RLS-enforced, see migration 0011) instead of
 * FastAPI. Every transactional/business-rule write (inspection submit, QC
 * calculations, COA parsing, QR generation, storage confirm, Material
 * Consumption scan/finalize, and every Phase-1 table's own create/update/
 * delete) still goes through FastAPI's `request()` below, unchanged.
 *
 * `sbRequest` wraps a Supabase call and throws the same ApiError shape
 * `request()` throws, translating the handful of Postgres error codes the
 * old FastAPI routes already turned into friendly messages (23505 unique
 * violation, 23503 FK violation, 42501 RLS/permission denial) so every
 * existing `catch (e) { e instanceof ApiError ... }` in the frontend keeps
 * working exactly as it did against FastAPI, with no page-level changes.
 */
/**
 * 2026-09-24 -- item 4 companion fix: postgrest-js (the Supabase query
 * builder every sbRequest/sbRequestPage/sbVoid call below wraps) never
 * throws on a dropped connection -- it catches the browser's own "Failed
 * to fetch" TypeError itself and returns it as `error.message` verbatim,
 * so every one of this file's many Supabase-direct reads/writes was
 * silently capable of showing that exact unhelpful string too, not just
 * the FastAPI request() path. This detects that class of error message
 * (as opposed to a real Postgres/PostgREST error, which never looks like
 * this) so callers can retry (reads) or at least explain (writes) instead
 * of surfacing it raw.
 */
function isNetworkFailureMessage(message: string): boolean {
  return /failed to fetch|network ?error|load failed|networkrequestfailed/i.test(message);
}

async function sbRequest<T>(
  fn: () => Promise<{ data: T | null; error: { message: string; code?: string } | null }>,
  messages?: { conflict?: string; fk?: string; denied?: string }
): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { data, error } = await fn();
    if (error) {
      if (error.code === "23505") throw new ApiError(409, messages?.conflict || error.message);
      if (error.code === "23503") throw new ApiError(409, messages?.fk || error.message);
      if (error.code === "42501") throw new ApiError(403, messages?.denied || "You do not have permission to do this.");
      if (isNetworkFailureMessage(error.message) && attempt < maxAttempts) {
        await sleep(attempt * 500);
        continue;
      }
      if (isNetworkFailureMessage(error.message)) {
        throw new ApiError(0, "Network error -- check your connection and try again.");
      }
      throw new ApiError(500, error.message);
    }
    return data as T;
  }
  throw new ApiError(0, "Network error -- check your connection and try again.");
}

/** Same as `sbRequest`, but for a paginated `.range()` list query -- also
 * surfaces PostgREST's `{ count: "exact" }` total alongside the page of
 * rows, so callers can render "Showing X of Y" against the real filtered
 * total instead of `rows.length` (which is capped at the page size). */
async function sbRequestPage<T>(
  fn: () => Promise<{ data: T[] | null; error: { message: string; code?: string } | null; count: number | null }>
): Promise<{ items: T[]; matched_count: number }> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { data, error, count } = await fn();
    if (error) {
      if (isNetworkFailureMessage(error.message) && attempt < maxAttempts) {
        await sleep(attempt * 500);
        continue;
      }
      throw new ApiError(0, isNetworkFailureMessage(error.message) ? "Network error -- check your connection and try again." : error.message);
    }
    const items = data || [];
    return { items, matched_count: count ?? items.length };
  }
  throw new ApiError(0, "Network error -- check your connection and try again.");
}

// Postgrest-style query builder -- structurally compatible with every
// `supabase.from(...)` chain used below. Deliberately NOT generic over the
// SDK's own (very deep) builder types: threading those through a shared
// helper via a type parameter blows up TS's instantiation depth. Every
// call site casts back to its real builder type (`as unknown as X`) right
// before awaiting, same pattern already used elsewhere in this file.
interface PgQuery {
  eq(col: string, val: unknown): PgQuery;
  in(col: string, vals: unknown[]): PgQuery;
  or(expr: string): PgQuery;
  gte(col: string, val: unknown): PgQuery;
  lt(col: string, val: unknown): PgQuery;
}

/** `%search%`, ilike-quoted for a Postgrest filter value (commas and
 * parens are how Postgrest's `.or()` mini-language separates clauses, so
 * either would break a raw search term containing one). */
function ilikeTerm(search: string): string {
  return `%${search.replace(/[,()]/g, " ")}%`;
}

function applyListFilters(
  q: PgQuery,
  params: { search?: string; status?: string; category?: string; date?: string },
  searchColumns: string[]
): PgQuery {
  if (params.search && searchColumns.length) {
    const like = ilikeTerm(params.search);
    q = q.or(searchColumns.map((c) => `${c}.ilike.${like}`).join(","));
  }
  if (params.status) q = q.eq("status", params.status);
  if (params.category) q = q.eq("category", params.category);
  if (params.date) {
    const next = new Date(`${params.date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    q = q.gte("created_at", `${params.date}T00:00:00`).lt("created_at", next.toISOString().slice(0, 19));
  }
  return q;
}

function applyIviFilters(q: PgQuery, params: { search?: string; status?: string; category?: string; date?: string }): PgQuery {
  return applyListFilters(q, params, ["shipment_number", "invoice_number", "container_number", "truck_number"]);
}

const PALLET_SELECT =
  "id,display_id,pallet_type,category,sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,shipment_number,lifecycle_status,qr_url:qr_public_url,qr_payload," +
  "current_location:locations(display_id),storage_record:storage_records(id)";

type RawPallet = {
  current_location: { display_id: string } | null;
  storage_record: { id: string }[] | { id: string } | null;
} & Omit<Pallet, "location_display_id" | "storage_id">;

/** Flattens the embedded current_location/storage_record objects PostgREST
 * returns into PalletOut's flat location_display_id/storage_id fields --
 * matches serialize_pallet() in pallet_serialization.py exactly. */
function flattenPallet(raw: RawPallet): Pallet {
  const storage = Array.isArray(raw.storage_record) ? raw.storage_record[0] : raw.storage_record;
  return {
    id: raw.id, display_id: raw.display_id, pallet_type: raw.pallet_type, category: raw.category,
    sku_code: raw.sku_code, sku_version: raw.sku_version, shipment_number: raw.shipment_number,
    lifecycle_status: raw.lifecycle_status, qr_url: raw.qr_url, qr_payload: raw.qr_payload ?? null,
    location_display_id: raw.current_location?.display_id ?? null,
    storage_id: storage?.id ?? null,
  };
}

function qrListQuery(qrType: "rm" | "fg", params: { search?: string; date?: string; sku?: string; page?: number }) {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase
    .from("qr_generation_records")
    .select("id,batch_display_id,qr_type,shipment_number,sku_code_snapshot,sku_version_snapshot,country_code,quantity,status,created_at", { count: "exact" })
    .eq("qr_type", qrType);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`shipment_number.ilike.${like},sku_code_snapshot.ilike.${like}`);
  }
  if (params.sku) q = q.ilike("sku_code_snapshot", ilikeTerm(params.sku));
  if (params.date) {
    const next = new Date(`${params.date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    q = q.gte("created_at", `${params.date}T00:00:00`).lt("created_at", next.toISOString().slice(0, 19));
  }
  return q.order("created_at", { ascending: false }).range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
}

async function qrGetDetail(qrType: "rm" | "fg", id: string): Promise<QrGenerationDetail> {
  const { data, error } = await supabase
    .from("qr_generation_records")
    .select(
      "id,batch_display_id,qr_type,category,shipment_number,sku_code_snapshot,sku_version_snapshot,country_code,quantity,status,created_at,generated_at," +
        "source_inward_qc_id,source_production_run_id,source_goods_receipt_entry_id," +
        "source_inward_qc:inward_qc_records(shipment_number),source_production_run:production_runs(run_number)," +
        "source_goods_receipt_entry:goods_receipt_entries!qr_generation_records_source_goods_receipt_entry_id_fkey(shipment_number,pallet_count,received_quantity,unit,goods_receipt:goods_receipts(po_number))," +
        `pallets(${PALLET_SELECT})`
    )
    .eq("id", id)
    .eq("qr_type", qrType)
    .single();
  if (error || !data) throw new ApiError(404, `${qrType.toUpperCase()} QR Generation record not found`);
  const raw = data as unknown as {
    id: string; batch_display_id: string; qr_type: "rm" | "fg"; category: string | null; shipment_number: string | null;
    sku_code_snapshot: string | null; sku_version_snapshot: string | null; country_code: string | null; quantity: number;
    status: "pending" | "generated"; created_at: string; generated_at: string | null;
    source_inward_qc_id: string | null; source_production_run_id: string | null; source_goods_receipt_entry_id: string | null;
    source_inward_qc: { shipment_number: string } | null; source_production_run: { run_number: string } | null;
    source_goods_receipt_entry: { shipment_number: string; pallet_count: number | null; received_quantity: number | string | null; unit: string | null; goods_receipt: { po_number: string } | null } | null;
    pallets: RawPallet[];
  };
  const grEntry = raw.source_goods_receipt_entry;
  // Falcon: a still-pending RM batch born from an approved Inward QC
  // asks "how many QR codes should be generated?" for every material EXCEPT
  // trays (RM / LNP Tray keep one QR per received pallet, nothing asked) --
  // validated against what was received (pallets if counted, else the unit).
  const isTray = raw.category === "tray" || raw.category === "lnp_tray" || raw.category === "fgtray";
  const asksCount = raw.qr_type === "rm" && raw.status === "pending" && !!raw.source_inward_qc_id && !!grEntry && !isTray;
  const maxQuantity = asksCount && grEntry
    ? (grEntry.pallet_count ?? (grEntry.received_quantity != null ? Math.floor(Number(grEntry.received_quantity)) : null))
    : null;
  const maxQuantityUnit = asksCount && grEntry ? (grEntry.pallet_count ? "pallet(s)" : (grEntry.unit || "unit").toLowerCase()) : null;
  return {
    max_quantity: maxQuantity,
    max_quantity_unit: maxQuantityUnit,
    id: raw.id, batch_display_id: raw.batch_display_id, qr_type: raw.qr_type, category: raw.category,
    shipment_number: raw.shipment_number, sku_code_snapshot: raw.sku_code_snapshot, sku_version_snapshot: raw.sku_version_snapshot,
    country_code: raw.country_code, quantity: raw.quantity, status: raw.status, created_at: raw.created_at,
    generated_at: raw.generated_at,
    source_locked: !!(raw.source_inward_qc_id || raw.source_production_run_id || raw.source_goods_receipt_entry_id),
    source_inward_qc_id: raw.source_inward_qc_id, source_production_run_id: raw.source_production_run_id,
    source_goods_receipt_entry_id: raw.source_goods_receipt_entry_id,
    source_display_id:
      raw.source_inward_qc?.shipment_number ?? raw.source_production_run?.run_number ??
      (grEntry ? `${grEntry.goods_receipt?.po_number ?? ""} / ${grEntry.shipment_number}` : null),
    pallets: (raw.pallets || []).map(flattenPallet),
  };
}

/**
 * Factory Module 4 -- looks up the (at most one, per the partial unique
 * index on qr_generation_records.source_rqc_record_id, migration 0042) FG
 * QR batch already auto-generated for this specific RQC activity record,
 * for the combined RQC + FG QR page to show/print inline right after a save
 * reaches 'approved'. Returns null (not a thrown 404) when none exists yet
 * -- unlike qrGetDetail's by-id lookup, "no batch for this record" is an
 * expected, common state (e.g. status is still draft/hold/pending), not an
 * error.
 */
async function getFgQrBySourceRqcRecordId(rqcRecordId: string): Promise<QrGenerationDetail | null> {
  const { data, error } = await supabase
    .from("qr_generation_records")
    .select(
      "id,batch_display_id,qr_type,category,shipment_number,sku_code_snapshot,sku_version_snapshot,country_code,quantity,status,created_at,generated_at," +
        "source_inward_qc_id,source_production_run_id," +
        `pallets(${PALLET_SELECT})`
    )
    .eq("source_rqc_record_id", rqcRecordId)
    .eq("qr_type", "fg")
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) return null;
  const raw = data as unknown as {
    id: string; batch_display_id: string; qr_type: "rm" | "fg"; category: string | null; shipment_number: string | null;
    sku_code_snapshot: string | null; sku_version_snapshot: string | null; country_code: string | null; quantity: number;
    status: "pending" | "generated"; created_at: string; generated_at: string | null;
    source_inward_qc_id: string | null; source_production_run_id: string | null;
    pallets: RawPallet[];
  };
  return {
    id: raw.id, batch_display_id: raw.batch_display_id, qr_type: raw.qr_type, category: raw.category,
    shipment_number: raw.shipment_number, sku_code_snapshot: raw.sku_code_snapshot, sku_version_snapshot: raw.sku_version_snapshot,
    country_code: raw.country_code, quantity: raw.quantity, status: raw.status, created_at: raw.created_at,
    generated_at: raw.generated_at, source_locked: !!(raw.source_inward_qc_id || raw.source_production_run_id),
    source_inward_qc_id: raw.source_inward_qc_id, source_production_run_id: raw.source_production_run_id,
    source_display_id: null,
    pallets: (raw.pallets || []).map(flattenPallet),
  };
}

async function pendingPalletsQuery(
  palletType: "rm" | "fg",
  params: { search?: string; sku?: string; page?: number; goodsReceiptOnly?: boolean }
): Promise<{ items: Pallet[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase
    .from("pallets")
    .select(PALLET_SELECT, { count: "exact" })
    .eq("pallet_type", palletType)
    .eq("lifecycle_status", "pending_storage");
  // Factory product: only pallets received through Goods Receipt (same rule
  // the backend enforces on scan -- this just keeps the list consistent).
  if (params.goodsReceiptOnly) q = q.not("source_goods_receipt_entry_id", "is", null);
  // sku is an exact match against the SKU snapshot (mirrors `p.sku_code_snapshot == sku`
  // in list_pending -- not a substring filter, unlike `search`).
  if (params.sku) q = q.eq("sku_code_snapshot", params.sku);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`display_id.ilike.${like},sku_code_snapshot.ilike.${like}`);
  }
  const { data, error, count } = await q.order("created_at").range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawPallet[]).map(flattenPallet);
  return { items: rows, matched_count: count ?? rows.length };
}

const STORAGE_RECORD_SELECT =
  "id,storage_type,stored_at," +
  "pallet:pallets(display_id,sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,shipment_number,lifecycle_status,batch_code)," +
  "location:locations(display_id)," +
  "source_qr_generation:qr_generation_records(batch_display_id)," +
  "source_inward_qc_id,source_production_run_id," +
  "source_goods_receipt_entry:goods_receipt_entries!storage_records_source_goods_receipt_entry_id_fkey(goods_receipt:goods_receipts(po_number,vendor_name))," +
  "stored_by_user:app_users!storage_records_stored_by_fkey(full_name)";

type RawStorageRecord = {
  id: string; storage_type: "rm" | "fg"; stored_at: string;
  pallet: { display_id: string; sku_code: string | null; sku_version: string | null; shipment_number: string | null; lifecycle_status: string; batch_code: string | null } | null;
  location: { display_id: string } | null;
  source_qr_generation: { batch_display_id: string } | null;
  source_inward_qc_id: string | null; source_production_run_id: string | null;
  source_goods_receipt_entry: { goods_receipt: { po_number: string; vendor_name: string } | null } | null;
  stored_by_user: { full_name: string } | null;
};

function flattenStorageRecord(raw: RawStorageRecord): StorageRecordDetail {
  return {
    id: raw.id, storage_type: raw.storage_type,
    pallet_display_id: raw.pallet?.display_id ?? "",
    sku_code: raw.pallet?.sku_code ?? null, sku_version: raw.pallet?.sku_version ?? null,
    shipment_number: raw.pallet?.shipment_number ?? null,
    location_display_id: raw.location?.display_id ?? "",
    source_batch_display_id: raw.source_qr_generation?.batch_display_id ?? "",
    source_inward_qc_id: raw.source_inward_qc_id, source_production_run_id: raw.source_production_run_id,
    stored_by_name: raw.stored_by_user?.full_name ?? null,
    stored_at: raw.stored_at,
    pallet_status: (raw.pallet?.lifecycle_status ?? "generated") as StorageRecordDetail["pallet_status"],
    batch_code: raw.pallet?.batch_code ?? null,
    goods_receipt_po_number: raw.source_goods_receipt_entry?.goods_receipt?.po_number ?? null,
    goods_receipt_vendor_name: raw.source_goods_receipt_entry?.goods_receipt?.vendor_name ?? null,
  };
}

async function storageRecordsQuery(
  storageType: "rm" | "fg",
  search: string,
  page = 1,
  goodsReceiptOnly = false
): Promise<{ items: StorageRecordDetail[]; matched_count: number }> {
  // pallet_display_id/sku_code_snapshot live on the embedded `pallets`
  // resource -- `!inner` turns the embed into a real join so `.or()` can
  // filter the PARENT (storage_records) rows by it server-side, instead of
  // fetching the whole table and substring-matching in the browser.
  const selectClause = search ? STORAGE_RECORD_SELECT.replace("pallet:pallets(", "pallet:pallets!inner(") : STORAGE_RECORD_SELECT;
  let q = supabase
    .from("storage_records")
    .select(selectClause, { count: "exact" })
    .eq("storage_type", storageType);
  if (goodsReceiptOnly) q = q.not("source_goods_receipt_entry_id", "is", null);
  if (search) {
    const like = ilikeTerm(search);
    q = q.or(`display_id.ilike.${like},sku_code_snapshot.ilike.${like}`, { foreignTable: "pallets" });
  }
  const { data, error, count } = await q.order("stored_at", { ascending: false }).range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawStorageRecord[]).map(flattenStorageRecord);
  return { items: rows, matched_count: count ?? rows.length };
}

async function storageRecordDetail(storageType: "rm" | "fg", id: string): Promise<StorageRecordDetail> {
  const { data, error } = await supabase.from("storage_records").select(STORAGE_RECORD_SELECT).eq("id", id).eq("storage_type", storageType).single();
  if (error || !data) throw new ApiError(404, `${storageType.toUpperCase()} Storage record not found`);
  return flattenStorageRecord(data as unknown as RawStorageRecord);
}

/** Unfiltered row count for a table -- used for InspectionListItem's/
 * QcListItem's `total_count` (always the grand total regardless of the
 * current search/filter, exactly like FastAPI's own separate `total_all`
 * query in list_inspections/list_qc). */
async function countAll(table: string): Promise<number> {
  const { count, error } = await supabase.from(table).select("id", { count: "exact", head: true });
  if (error) throw new ApiError(500, error.message);
  return count ?? 0;
}

/**
 * Same error translation as sbRequest, for mutations whose caller only
 * cares whether the call succeeded (every Phase 1 admin-screen mutation --
 * skus/page.tsx, vendors/page.tsx, machines/page.tsx -- always immediately
 * re-fetches its own list afterward rather than using the mutation's
 * return value, matching the old FastAPI-backed behaviour exactly).
 */
async function sbVoid(
  fn: () => PromiseLike<{ error: { message: string; code?: string } | null }>,
  messages?: { conflict?: string; fk?: string; denied?: string }
): Promise<void> {
  const { error } = await fn();
  if (error) {
    if (error.code === "23505") throw new ApiError(409, messages?.conflict || error.message);
    if (error.code === "23503") throw new ApiError(409, messages?.fk || error.message);
    if (error.code === "42501") throw new ApiError(403, messages?.denied || "You do not have permission to do this.");
    // Not auto-retried (this is a write) -- see isNetworkFailureMessage's
    // doc comment above sbRequest -- but still translated to a clear,
    // actionable message instead of the raw "Failed to fetch".
    if (isNetworkFailureMessage(error.message)) {
      throw new ApiError(0, "Network error -- check your connection and try again.");
    }
    throw new ApiError(500, error.message);
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 2026-09-24 -- item 4 of the operator feedback batch ("sometimes ... it
 * shows failed to fetch"). "Failed to fetch" is the browser's own raw
 * TypeError for a request that never got a response at all -- a dropped
 * wifi packet, a tablet suspending the tab's network while backgrounded or
 * locked, or the Supabase Auth token-refresh call (inside getAuthHeader,
 * itself a network request) hitting the same thing -- and previously
 * nothing here caught it: it propagated straight out of `request()` and
 * every caller's `e instanceof Error ? e.message : ...` fallback showed
 * that literal, unhelpful browser string to the operator with no recourse
 * but to retry the whole action by hand.
 *
 * Fixes two things:
 *  1. GET requests (and the auth-header fetch every request starts with)
 *     are safe to retry blind, since nothing was written -- so a
 *     transient network blip now retries silently (short backoff, 3
 *     attempts total) instead of surfacing an error at all.
 *  2. A mutating request (POST/PUT/DELETE/PATCH) is never auto-retried
 *     blind here -- if the connection dropped after the server actually
 *     applied the change but before the response came back, retrying
 *     could double it. Its network failure is instead wrapped in a plain
 *     ApiError with a clear, actionable message, so the operator sees
 *     "Network error -- check your connection and try again" instead of
 *     "Failed to fetch", and knows whether it's safe to just tap Save
 *     again (nothing here claims it necessarily is).
 */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method || "GET").toUpperCase();
  const isRetryable = method === "GET";
  const maxAttempts = isRetryable ? 3 : 1;

  let res: Response | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const authHeader = await getAuthHeader();
      res = await fetch(`${BASE}${path}`, {
        ...init,
        headers: {
          ...(init?.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
          Authorization: authHeader,
          ...(getCurrentProduct() ? { "X-Product": getCurrentProduct() as string } : {}),
          ...(init?.headers || {}),
        },
        cache: "no-store",
      });
      break;
    } catch (e) {
      const isLastAttempt = attempt === maxAttempts;
      if (!isLastAttempt) {
        await sleep(attempt * 500);
        continue;
      }
      const reason = e instanceof Error ? e.message : String(e);
      throw new ApiError(0, `Network error -- check your connection and try again. (${reason})`);
    }
  }
  // res is always assigned by the time the loop exits without throwing.
  const response = res as Response;
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const data = await response.json();
      detail = data.detail || JSON.stringify(data);
    } catch {
      // ignore
    }
    throw new ApiError(response.status, detail);
  }
  if (response.status === 204) return undefined as unknown as T;
  return response.json();
}

// -- Material Consumption: list/detail via Supabase -------------------------
// Machine entries and their pallets are ordered by sort_order (mirrors
// `order_by="...sort_order"` on both relationships in models.py) -- sorted
// client-side below rather than via Postgrest's embedded `.order()` (which
// needs a `foreignTable` path per nesting level and is easy to get subtly
// wrong two levels deep); sort_order itself is selected only to sort by and
// dropped from the flattened shape, which doesn't expose it.

type RawMcPallet = {
  id: string; role: "primary" | SecondaryMaterialCategory; pallet_id: string; quantity: string | number;
  unit: string | null; fully_consumed: boolean | null; sort_order: number;
  pallet: { display_id: string; sku_code: string | null; sku_version: string | null; category: string | null; lifecycle_status: string } | null;
};

const MC_PALLET_SELECT =
  "id,role,pallet_id,quantity,unit,fully_consumed,sort_order," +
  "pallet:pallets(display_id,sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,category,lifecycle_status)";

type RawMcMachineEntry = {
  id: string; machine_id: string | null; machine: { code: string } | null; category: string | null;
  sku_code_id: string | null; sku_version_id: string | null;
  sku_code: string | null; sku_version: string | null; start_time: string | null; end_time: string | null;
  sort_order: number; pallets: RawMcPallet[];
};

const MC_MACHINE_ENTRY_SELECT =
  "id,machine_id,machine:machines(code),category,sku_code_id,sku_version_id," +
  "sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,start_time,end_time,sort_order," +
  `pallets:material_consumption_pallets(${MC_PALLET_SELECT})`;

type RawMc = {
  id: string; consumption_date: string; shift: string | null; shipment_number: string | null; status: "draft" | "saved";
  production_run_id: string | null;
  production_run: { run_number: string; ipqc_record: { id: string } | { id: string }[] | null } | null;
  created_by_user: { full_name: string } | { full_name: string }[] | null;
  machine_entries: RawMcMachineEntry[];
};

const MC_DETAIL_SELECT =
  "id,consumption_date,shift,shipment_number,status,production_run_id," +
  "production_run:production_runs(run_number,ipqc_record:ipqc_records(id))," +
  // Postgrest needs disambiguation here since material_consumptions has two
  // FKs to app_users (created_by, updated_by) -- the column-name hint
  // (rather than guessing the auto-generated constraint name) is what
  // Postgrest documents for exactly this case.
  "created_by_user:app_users!created_by(full_name)," +
  `machine_entries:material_consumption_machine_entries(${MC_MACHINE_ENTRY_SELECT})`;

/** Row -> MaterialConsumptionPalletOut, matches serialize_mc_pallet() exactly. */
function mcFlattenPallet(row: RawMcPallet): import("./types").MaterialConsumptionPalletRow {
  return {
    id: row.id, role: row.role, pallet_id: row.pallet_id,
    pallet_display_id: row.pallet?.display_id ?? "",
    sku_code: row.pallet?.sku_code ?? null, sku_version: row.pallet?.sku_version ?? null,
    category: row.pallet?.category ?? null, quantity: row.quantity,
    unit: (row.unit || "Pallets") as import("./types").QuantityUnit,
    fully_consumed: row.fully_consumed ?? true,
    status: (row.pallet?.lifecycle_status ?? "generated") as import("./types").MaterialConsumptionPalletRow["status"],
  };
}

function sortedBySortOrder<T extends { sort_order: number }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.sort_order - b.sort_order);
}

/** entry -> MaterialConsumptionMachineEntryOut, matches serialize_mc_machine_entry() exactly. */
function mcFlattenEntry(entry: RawMcMachineEntry) {
  const pallets = sortedBySortOrder(entry.pallets || []);
  const secondary = { cfb: [] as import("./types").MaterialConsumptionPalletRow[], pad: [] as import("./types").MaterialConsumptionPalletRow[], glue: [] as import("./types").MaterialConsumptionPalletRow[], polybag: [] as import("./types").MaterialConsumptionPalletRow[] };
  for (const row of pallets) {
    if (row.role === "cfb" || row.role === "pad" || row.role === "glue" || row.role === "polybag") secondary[row.role].push(mcFlattenPallet(row));
  }
  return {
    id: entry.id, machine_id: entry.machine_id, machine: entry.machine?.code ?? null,
    category: entry.category, sku_code_id: entry.sku_code_id, sku_version_id: entry.sku_version_id,
    sku_code: entry.sku_code, sku_version: entry.sku_version, start_time: entry.start_time, end_time: entry.end_time,
    pallets: pallets.filter((p) => p.role === "primary").map(mcFlattenPallet),
    secondary_materials: secondary,
  };
}

/** mc -> MaterialConsumptionDetailOut, matches serialize_mc_detail() exactly. */
function flattenMcDetail(raw: RawMc): MaterialConsumptionDetail {
  const ipqc = raw.production_run?.ipqc_record ?? null;
  const ipqcId = Array.isArray(ipqc) ? ipqc[0]?.id ?? null : ipqc?.id ?? null;
  const creator = Array.isArray(raw.created_by_user) ? raw.created_by_user[0] ?? null : raw.created_by_user;
  return {
    id: raw.id, consumption_date: raw.consumption_date, shift: raw.shift,
    shipment_number: raw.shipment_number, operator: creator?.full_name ?? null,
    status: raw.status,
    production_run_id: raw.production_run_id,
    production_run_number: raw.production_run?.run_number ?? null,
    ipqc_id: ipqcId,
    machine_entries: sortedBySortOrder(raw.machine_entries || []).map(mcFlattenEntry),
  };
}

/** mc -> MaterialConsumptionListItemOut, matches serialize_mc_list_item() exactly:
 * category/sku_code/sku_version come from the first machine entry that HAS a
 * category set (not necessarily entry #1); pallet_numbers/machine are
 * comma-joined across every entry's primary pallets/machines respectively. */
function flattenMcListItem(raw: RawMc): MaterialConsumptionListItem {
  const entries = sortedBySortOrder(raw.machine_entries || []);
  const allPrimary = entries.flatMap((e) => sortedBySortOrder(e.pallets || []).filter((p) => p.role === "primary"));
  const firstWithSku = entries.find((e) => e.category) ?? null;
  const machines = entries.filter((e) => e.machine).map((e) => e.machine!.code);
  return {
    id: raw.id, consumption_date: raw.consumption_date,
    category: firstWithSku?.category ?? null, sku_code: firstWithSku?.sku_code ?? null, sku_version: firstWithSku?.sku_version ?? null,
    pallet_numbers: allPrimary.map((p) => p.pallet?.display_id ?? "").join(", ") || "(none scanned)",
    machine: machines.join(", ") || null, shift: raw.shift, shipment_number: raw.shipment_number,
    entries: entries.map((e) => ({ machine: e.machine?.code ?? null, start_time: e.start_time, end_time: e.end_time })),
    status: raw.status,
  };
}

/** `MC_DETAIL_SELECT`'s embed of `material_consumption_machine_entries` as
 * `!inner` -- turns the embed into a real join Postgrest can filter the
 * PARENT (material_consumptions) rows by, instead of the old
 * fetch-everything-then-Array.filter() approach. */
const MC_DETAIL_SELECT_INNER = MC_DETAIL_SELECT.replace(
  "machine_entries:material_consumption_machine_entries(",
  "machine_entries:material_consumption_machine_entries!inner("
);

// `flattenMcListItem` above only ever reads, per machine entry: category,
// sku_code/sku_version (snapshots), machine.code, start_time, end_time, and
// sort_order (to order entries); per pallet: role, sort_order, and
// pallet.display_id. It never reads either level's own `id`, the raw
// machine_id/sku_code_id/sku_version_id, pallet quantity, or the pallet's
// own sku_code/sku_version/category/lifecycle_status -- all of that is
// MC_DETAIL_SELECT-only data that only the single-record detail view
// (getMaterialConsumptionSb) needs. The list also never reads
// production_run/production_run_id (ipqc_id and production_run_number are
// MaterialConsumptionDetail-only fields), so that embed is dropped too.
// Trimming the list's own select to exactly this shape removes 4 unused
// columns per pallet, 4 per machine entry, and an entire extra join
// (production_runs -> ipqc_records) from every list-page row.
const MC_LIST_PALLET_SELECT = "role,sort_order,pallet:pallets(display_id)";
const MC_LIST_ENTRY_SELECT =
  "machine:machines(code),category,sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,start_time,end_time,sort_order," +
  `pallets:material_consumption_pallets(${MC_LIST_PALLET_SELECT})`;
const MC_LIST_SELECT =
  "id,consumption_date,shift,shipment_number,status," +
  `machine_entries:material_consumption_machine_entries(${MC_LIST_ENTRY_SELECT})`;
const MC_LIST_SELECT_INNER = MC_LIST_SELECT.replace(
  "machine_entries:material_consumption_machine_entries(",
  "machine_entries:material_consumption_machine_entries!inner("
);

async function listMaterialConsumptionSb(
  params: { search?: string; category?: string; date?: string; status?: string; page?: number }
): Promise<{ items: MaterialConsumptionListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  // category/search need to filter by columns on the nested machine_entries
  // resource, so the embed switches to `!inner` (a real join) only when one
  // of those is active -- status/date alone stay on the plain embed since
  // they're columns on material_consumptions itself.
  const needsEntryJoin = !!(params.category || params.search);
  let q = supabase
    .from("material_consumptions")
    .select(needsEntryJoin ? MC_LIST_SELECT_INNER : MC_LIST_SELECT, { count: "exact" });
  if (params.status) q = q.eq("status", params.status);
  if (params.date) q = q.eq("consumption_date", params.date);
  if (params.category === "lnp_tray") {
    // Same legacy-value note as listQc above: older machine entries were
    // written with category="fgtray" before LNP Tray became its own
    // category, so filtering on "lnp_tray" alone would hide them.
    q = q.in("material_consumption_machine_entries.category", ["lnp_tray", "fgtray"]);
  } else if (params.category) {
    q = q.eq("material_consumption_machine_entries.category", params.category);
  }
  if (params.search) {
    const like = ilikeTerm(params.search);
    // Covers SKU code/version/category on the machine entry -- the primary
    // pallet display_id and machine code live two embed levels down
    // (machine_entries -> pallets -> pallet / machine_entries -> machine),
    // which Postgrest's single-level `.or(foreignTable:)` can't reach in
    // one filter; those two fields fall back to a client-side pass over
    // just the current page (50 rows, not the whole table) below.
    q = q.or(
      `sku_code_snapshot.ilike.${like},sku_version_snapshot.ilike.${like},category.ilike.${like}`,
      { foreignTable: "material_consumption_machine_entries" }
    );
  }
  const { data, error, count } = await q.order("created_at", { ascending: false }).range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  let recs = (data || []) as unknown as RawMc[];
  if (params.search) {
    const s = params.search.toLowerCase();
    const alreadyMatchedByEntry = (r: RawMc) =>
      r.machine_entries.some(
        (e) => (e.sku_code || "").toLowerCase().includes(s) || (e.sku_version || "").toLowerCase().includes(s) || (e.category || "").toLowerCase().includes(s)
      );
    recs = recs.filter((r) => {
      if (alreadyMatchedByEntry(r)) return true;
      for (const e of r.machine_entries) {
        if ((e.machine?.code || "").toLowerCase().includes(s)) return true;
        for (const p of e.pallets) if (p.role === "primary" && (p.pallet?.display_id || "").toLowerCase().includes(s)) return true;
      }
      return false;
    });
  }
  return { items: recs.map(flattenMcListItem), matched_count: count ?? recs.length };
}

async function getMaterialConsumptionSb(id: string): Promise<MaterialConsumptionDetail> {
  const { data, error } = await supabase.from("material_consumptions").select(MC_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "RM Requisition record not found");
  return flattenMcDetail(data as unknown as RawMc);
}

// -- Shift Record (migration 0103) -----------------------------------------
type RawShiftRecord = {
  id: string; display_id: string; record_no: number | null; entry_id: string | null; record_date: string; shift: string; shipment_number: string | null;
  fg_sku_code_snapshot: string | null; trays_produced: number; total_pcs_per_pallet: number | null; fg_pallets: number; loose_trays: number; loose_carried_in: number; fg_generated_at: string | null; fg_sku_code_id: string | null;
  scrap_trays: number; hold_trays: number | null; scrap_reason: string | null; notes: string | null; client_time: string | null; recorded_at: string; qr_generation_id: string | null;
  machine_id: string | null; shift_supervisor: string | null; edited_at: string | null; cum_hold_yes: boolean | null; cum_hold_fg_trays: number | null; cum_hold_scrap_trays: number | null;
  machine: { code: string } | null;
  recorded_by_user: { full_name: string } | null;
  materials: {
    id: string; sort_order: number; sku_code_id: string | null; sku_code_snapshot: string | null; category: string | null; pallet_display_id: string | null;
    quantity: number; unit: string; fully_consumed: boolean; inventory_quantity: number | null;
  }[];
};
const SR_SELECT =
  "id, display_id, record_no, entry_id, record_date, shift, shipment_number, fg_sku_code_snapshot, trays_produced, total_pcs_per_pallet, fg_pallets, loose_trays, loose_carried_in, fg_generated_at, fg_sku_code_id, scrap_trays, hold_trays, scrap_reason, notes, client_time, recorded_at, qr_generation_id, machine_id, shift_supervisor, edited_at, cum_hold_yes, cum_hold_fg_trays, cum_hold_scrap_trays, " +
  "machine:machines(code), recorded_by_user:app_users!recorded_by(full_name), " +
  "materials:shift_record_materials(id, sort_order, sku_code_id, sku_code_snapshot, category, pallet_display_id, quantity, unit, fully_consumed, inventory_quantity)";

function flattenShiftRecord(r: RawShiftRecord): ShiftRecordListItem {
  const mats = [...(r.materials || [])].sort((a, b) => a.sort_order - b.sort_order);
  return {
    id: r.id, display_id: r.display_id, record_no: r.record_no ?? null, record_date: r.record_date, shift: r.shift, machine: r.machine?.code ?? null, shift_supervisor: r.shift_supervisor ?? null,
    fg_sku_code: r.fg_sku_code_snapshot, trays_produced: r.trays_produced, fg_pallets: r.fg_pallets, loose_trays: r.loose_trays ?? 0, loose_carried_in: r.loose_carried_in ?? 0, fg_generated_at: r.fg_generated_at, scrap_trays: r.scrap_trays, hold_trays: r.hold_trays ?? 0,
    cum_hold_yes: r.cum_hold_yes, cum_hold_fg_trays: r.cum_hold_fg_trays ?? 0, cum_hold_scrap_trays: r.cum_hold_scrap_trays ?? 0,
    materials: mats.map((m) => `${m.sku_code_snapshot ?? "—"} ${m.quantity} ${m.unit}`).join(", "),
    recorded_by: r.recorded_by_user?.full_name ?? null, recorded_at: r.recorded_at,
  };
}

async function listShiftRecordsSb(
  params: { search?: string; date?: string; page?: number }
): Promise<{ items: ShiftRecordListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("shift_records").select(SR_SELECT, { count: "exact" });
  if (params.date) q = q.eq("record_date", params.date);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`display_id.ilike.${like},shift.ilike.${like},fg_sku_code_snapshot.ilike.${like}`);
  }
  const { data, error, count } = await q
    .order("record_date", { ascending: false }).order("recorded_at", { ascending: false })
    .range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const items = ((data || []) as unknown as RawShiftRecord[]).map(flattenShiftRecord);
  return { items, matched_count: count ?? items.length };
}

const SR_GROUP_PAGE_SIZE = 25;
const SR_GROUP_COLS =
  "record_date, shift, record_count, consolidated, trays_produced, scrap_trays, hold_trays, cum_hold_fg_trays, cum_hold_scrap_trays, fg_pallets, loose_trays, records_generated, records_qr_pending, first_recorded_at, last_recorded_at, last_edited_at, machines, supervisors, recorded_by_names, fg_sku_codes";

/** Shift Record list, one entry per production date + shift (migration 0136 view). A group older than 2 days (factory time) is
 *  consolidated: one row, its records loaded when expanded. A newer group lists its individual records. */
async function listShiftRecordRowsSb(
  params: { search?: string; date?: string; page?: number }
): Promise<{ items: ShiftRecordListRow[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("shift_record_groups").select(SR_GROUP_COLS, { count: "exact" });
  if (params.date) q = q.eq("record_date", params.date);
  if (params.search) q = q.ilike("search_text", ilikeTerm(params.search.toLowerCase()));
  const { data, error, count } = await q
    .order("record_date", { ascending: false }).order("shift", { ascending: true })
    .range((page - 1) * SR_GROUP_PAGE_SIZE, page * SR_GROUP_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const groups = (data || []) as unknown as ShiftRecordGroup[];
  const dates = [...new Set(groups.map((g) => g.record_date))];
  const openDates = [...new Set(groups.filter((g) => !g.consolidated).map((g) => g.record_date))];
  const consDates = [...new Set(groups.filter((g) => g.consolidated).map((g) => g.record_date))];
  const [recs, mats] = await Promise.all([
    openDates.length
      ? (supabase.from("shift_records").select(SR_SELECT).in("record_date", openDates).order("record_no", { ascending: true }) as unknown as Promise<{ data: RawShiftRecord[] | null; error: { message: string } | null }>)
      : Promise.resolve({ data: [] as RawShiftRecord[], error: null }),
    consDates.length
      ? (supabase.from("shift_record_group_materials").select("record_date, shift, sku_code, unit, quantity, lines").in("record_date", consDates) as unknown as Promise<{ data: (ShiftRecordGroupMaterial & { record_date: string; shift: string })[] | null; error: { message: string } | null }>)
      : Promise.resolve({ data: [] as (ShiftRecordGroupMaterial & { record_date: string; shift: string })[], error: null }),
  ]);
  if (recs.error) throw new ApiError(500, recs.error.message);
  if (mats.error) throw new ApiError(500, mats.error.message);
  void dates;
  const items: ShiftRecordListRow[] = groups.map((g) => ({
    key: `${g.record_date}|${g.shift}`,
    group: g,
    materials: g.consolidated ? (mats.data || []).filter((m) => m.record_date === g.record_date && m.shift === g.shift).map((m) => ({ sku_code: m.sku_code, unit: m.unit, quantity: Number(m.quantity), lines: m.lines })) : [],
    records: g.consolidated ? null : (recs.data || []).filter((r) => r.record_date === g.record_date && r.shift === g.shift).map(flattenShiftRecord),
  }));
  return { items, matched_count: count ?? items.length };
}

/** Everything inside one consolidated date + shift: its original records, SKU-wise breakdown and materials. */
async function getShiftRecordGroupSb(date: string, shift: string): Promise<{ records: ShiftRecordListItem[]; skus: ShiftRecordGroupSku[]; materials: ShiftRecordGroupMaterial[] }> {
  const [recs, skus, mats] = await Promise.all([
    supabase.from("shift_records").select(SR_SELECT).eq("record_date", date).eq("shift", shift).order("record_no", { ascending: true }) as unknown as Promise<{ data: RawShiftRecord[] | null; error: { message: string } | null }>,
    supabase.from("shift_record_group_skus").select("fg_sku_code, record_count, trays_produced, scrap_trays, hold_trays, cum_hold_fg_trays, fg_pallets, loose_trays").eq("record_date", date).eq("shift", shift) as unknown as Promise<{ data: ShiftRecordGroupSku[] | null; error: { message: string } | null }>,
    supabase.from("shift_record_group_materials").select("sku_code, unit, quantity, lines").eq("record_date", date).eq("shift", shift) as unknown as Promise<{ data: ShiftRecordGroupMaterial[] | null; error: { message: string } | null }>,
  ]);
  const err = recs.error || skus.error || mats.error;
  if (err) throw new ApiError(500, err.message);
  return {
    records: (recs.data || []).map(flattenShiftRecord),
    skus: skus.data || [],
    materials: (mats.data || []).map((m) => ({ ...m, quantity: Number(m.quantity) })),
  };
}

async function getShiftRecordSb(id: string): Promise<ShiftRecordDetail> {
  const { data, error } = await supabase.from("shift_records").select(SR_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "Shift Record not found");
  const r = data as unknown as RawShiftRecord;
  let pallets: ShiftRecordDetail["pallets"] = [];
  let qrBatch: string | null = null;
  if (r.qr_generation_id) {
    const [pal, batch] = await Promise.all([
      supabase.from("pallets").select("id, display_id, qr_payload, lifecycle_status, events:pallet_lifecycle_events(stage, metadata)")
        .eq("source_qr_generation_id", r.qr_generation_id).order("display_id") as unknown as Promise<{
          data: { id: string; display_id: string; qr_payload: string | null; lifecycle_status: string; events: { stage: string; metadata: { trays?: number } | null }[] }[] | null;
          error: { message: string } | null }>,
      supabase.from("qr_generation_records").select("batch_display_id").eq("id", r.qr_generation_id).maybeSingle() as unknown as Promise<{ data: { batch_display_id: string } | null }>,
    ]);
    if (pal.error) throw new ApiError(500, pal.error.message);
    pallets = (pal.data || []).map((p) => ({
      id: p.id, display_id: p.display_id, qr_payload: p.qr_payload, lifecycle_status: p.lifecycle_status,
      trays: p.events?.find((e) => e.stage === "generated")?.metadata?.trays ?? null,
    }));
    qrBatch = batch.data?.batch_display_id ?? null;
  }
  const mats = [...(r.materials || [])].sort((a, b) => a.sort_order - b.sort_order);
  // Other machine sections saved in the same form (migration 0139).
  let entryRecords: ShiftRecordDetail["entry_records"] = [];
  if (r.entry_id) {
    const { data: sib } = await supabase.from("shift_records").select("id, display_id, record_no, fg_sku_code_snapshot, machine:machines(code)")
      .eq("entry_id", r.entry_id).neq("id", r.id).order("record_no") as unknown as { data: { id: string; display_id: string; record_no: number | null; fg_sku_code_snapshot: string | null; machine: { code: string } | { code: string }[] | null }[] | null };
    entryRecords = (sib || []).map((x) => ({ id: x.id, display_id: x.display_id, record_no: x.record_no, fg_sku_code: x.fg_sku_code_snapshot, machine: (Array.isArray(x.machine) ? x.machine[0]?.code : x.machine?.code) || null }));
  }
  return {
    ...flattenShiftRecord(r),
    entry_records: entryRecords,
    shipment_number: r.shipment_number, total_pcs_per_pallet: r.total_pcs_per_pallet, notes: r.notes, scrap_reason: r.scrap_reason, client_time: r.client_time,
    qr_batch: qrBatch, fg_sku_code_id: r.fg_sku_code_id, machine_id: r.machine_id, edited_at: r.edited_at, pallets,
    material_lines: mats.map((m) => ({
      id: m.id, sort_order: m.sort_order, sku_code_id: m.sku_code_id, sku_code: m.sku_code_snapshot, category: m.category, pallet_display_id: m.pallet_display_id,
      quantity: m.quantity, unit: m.unit, fully_consumed: m.fully_consumed, inventory_quantity: m.inventory_quantity,
    })),
  };
}

// -- Production: read-only, direct Supabase -------------------------------
// Every Production Run is auto-created by Material Consumption's finalize()
// (find_or_create_production_run in material_consumption_service.py) --
// there is no manual "New Record" flow and therefore no write function
// here at all. "Machines" on the list comes from production_run_machines
// (visible independent of Material Consumption view permission, same as
// the run itself); the per-machine drill-down on the detail view comes
// from the linked material_consumptions -> machine_entries (gracefully
// empty if the viewer can't see Material Consumption data).

type RawProdMcPalletShallow = { role: string; pallet: { shipment_number: string | null } | null };
type RawProdMcShallowEntry = {
  pallets: RawProdMcPalletShallow[];
  sku_version_ref: { prod_total_pcs_per_pallet: number | null } | null;
  // Rejection Classification, per machine entry (migration 0038).
  rejection_damage: number | string; rejection_misplaced_glue: number | string; rejection_misplaced_pad: number | string;
  rejection_glue_on_pad: number | string; rejection_pad_placement_direction: number | string; rejection_adhesion_issue: number | string;
  // Factory-only Rejection Classification (migration 0065) -- always 0 for
  // a Falcon run, so summing both sets together below is safe: only
  // one set is ever nonzero for any given run.
  rejection_foreign_material: number | string; rejection_glue_strings: number | string;
  rejection_pad_direction: number | string; rejection_pad_placement: number | string; rejection_stickiness: number | string;
};
type RawProdMcShallow = { machine_entries: RawProdMcShallowEntry[] };

type RawProductionRunList = {
  id: string; run_number: string; shipment_number: string | null; shift: string | null;
  production_date: string | null; status: string;
  sku_code: { code: string } | null;
  machines: { machine: { code: string } | null }[];
  created_by_user: { full_name: string } | null;
  material_consumptions: RawProdMcShallow[];
};

const PRODUCTION_LIST_SELECT =
  "id,run_number,shipment_number,shift,production_date,status," +
  "sku_code:sku_codes(code)," +
  "machines:production_run_machines(machine:machines(code))," +
  "created_by_user:app_users!production_runs_created_by_fkey(full_name)," +
  "material_consumptions(machine_entries:material_consumption_machine_entries(" +
  "pallets:material_consumption_pallets(role,pallet:pallets(shipment_number))," +
  "sku_version_ref:sku_versions(prod_total_pcs_per_pallet)," +
  "rejection_damage,rejection_misplaced_glue,rejection_misplaced_pad,rejection_glue_on_pad,rejection_pad_placement_direction,rejection_adhesion_issue," +
  "rejection_foreign_material,rejection_glue_strings,rejection_pad_direction,rejection_pad_placement,rejection_stickiness" +
  "))";

/** Total Rejections for a run's list row: sum of every machine entry's own
 * Rejection Classification fields (migration 0038 -- was a single flat
 * value on production_runs, now per machine entry, same aggregation shape
 * as sumTotalPcsPerPallet above it). Migration 0065 added a second,
 * Factory-only 5-field set alongside the original 6 -- summed in here too
 * rather than branched on product, since a given run only ever populates
 * one set (the other stays 0), so adding both together is always correct. */
function sumRejections(mcs: RawProdMcShallow[]): number {
  let total = 0;
  for (const mc of mcs || []) {
    for (const e of mc.machine_entries || []) {
      total += [
        e.rejection_damage, e.rejection_misplaced_glue, e.rejection_misplaced_pad,
        e.rejection_glue_on_pad, e.rejection_pad_placement_direction, e.rejection_adhesion_issue,
        e.rejection_foreign_material, e.rejection_glue_strings, e.rejection_pad_direction,
        e.rejection_pad_placement, e.rejection_stickiness,
      ].reduce((sum: number, v) => sum + (Number(v) || 0), 0);
    }
  }
  return total;
}

/** Total PCS/Pallet for a run's list row: sum of each distinct machine
 * entry's SKU-derived Production Details value -- one machine, one SKU
 * Version's worth of pcs/pallet, summed across every machine on the run. */
function sumTotalPcsPerPallet(mcs: RawProdMcShallow[]): number | null {
  let total = 0;
  let any = false;
  for (const mc of mcs || []) {
    for (const e of mc.machine_entries || []) {
      const v = e.sku_version_ref?.prod_total_pcs_per_pallet;
      if (v != null) { total += Number(v) || 0; any = true; }
    }
  }
  return any ? total : null;
}

/** Production Runs never store their own shipment number (nothing in the
 * current workflow enters one) -- but every primary pallet a linked
 * Material Consumption entry consumed carries its own shipment_number
 * snapshot, so it's derivable through the existing FK chain rather than
 * left blank when it doesn't have to be. */
function deriveShipmentNumber(mcs: RawProdMcShallow[]): string | null {
  for (const mc of mcs || []) {
    for (const e of mc.machine_entries || []) {
      for (const p of e.pallets || []) {
        if (p.role === "primary" && p.pallet?.shipment_number) return p.pallet.shipment_number;
      }
    }
  }
  return null;
}

function flattenProductionListItem(raw: RawProductionRunList): ProductionListItem {
  return {
    id: raw.id, run_number: raw.run_number,
    shipment_number: raw.shipment_number ?? deriveShipmentNumber(raw.material_consumptions),
    machines: (raw.machines || []).filter((m) => m.machine).map((m) => m.machine!.code).join(", "),
    shift: raw.shift, sku_code: raw.sku_code?.code ?? null,
    operator: raw.created_by_user?.full_name ?? null,
    status: raw.status, date: raw.production_date,
    total_pcs_per_pallet: sumTotalPcsPerPallet(raw.material_consumptions),
    total_rejections: sumRejections(raw.material_consumptions),
  };
}

/** `production_runs`'s `sku_code`/`created_by_user` embeds as `!inner` for
 * server-side `.or()` search across those two (one-level-deep, so a real
 * Postgrest join filter reaches them cleanly); `machines`/
 * `material_consumptions` stay two levels deep and can't be reached by a
 * single-level `.or(foreignTable:)` filter, so a `machine` filter and the
 * "search matches a machine code" case are applied client-side below --
 * over just the current page (`LIST_PAGE_SIZE` rows), not the whole table. */
const PRODUCTION_LIST_SELECT_INNER = PRODUCTION_LIST_SELECT
  .replace("sku_code:sku_codes(code)", "sku_code:sku_codes!inner(code)")
  .replace("created_by_user:app_users!production_runs_created_by_fkey(full_name)", "created_by_user:app_users!production_runs_created_by_fkey!inner(full_name)");

async function listProductionSb(
  params: { search?: string; date?: string; shift?: string; machine?: string; page?: number } = {}
): Promise<{ items: ProductionListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  const needsJoin = !!params.search;
  let q = supabase.from("production_runs").select(needsJoin ? PRODUCTION_LIST_SELECT_INNER : PRODUCTION_LIST_SELECT, { count: "exact" });
  if (params.date) q = q.eq("production_date", params.date);
  if (params.shift) q = q.eq("shift", params.shift);
  if (params.search) {
    const like = ilikeTerm(params.search);
    // A single `.or()` with embed-qualified paths (`table.column.op.value`)
    // -- NOT two separate `.or({foreignTable})` calls, which Postgrest ANDs
    // together instead of OR-ing across tables.
    q = q.or(`sku_codes.code.ilike.${like},app_users.full_name.ilike.${like}`);
  }
  const { data, error, count } = await q.order("created_at", { ascending: false }).range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  let rows = ((data || []) as unknown as RawProductionRunList[]).map(flattenProductionListItem);
  if (params.machine) rows = rows.filter((r) => r.machines.split(", ").includes(params.machine!));
  if (params.search) {
    const s = params.search.toLowerCase();
    // sku_code/operator are already guaranteed matches (server-side `.or()`
    // above); this only ADDS BACK rows the join-based `.or()` might have
    // excluded that match on machine code instead (Postgrest's multiple
    // `.or(foreignTable:)` calls combine as AND-of-ORs across tables, not a
    // single flat OR) -- re-fetch is avoided by keeping the union client-side.
    rows = rows.filter((r) => [r.machines, r.sku_code, r.operator].some((v) => (v || "").toLowerCase().includes(s)));
  }
  return { items: rows, matched_count: count ?? rows.length };
}

type RawProductionRun = {
  id: string; run_number: string; shipment_number: string | null; category: string;
  total_fg_pallets: number; status: string;
  sku_code: { code: string } | null; sku_version: { version: string } | null;
  fg_qr: { id: string }[] | null;
};

/**
 * `GET /api/v1/production-runs` was plain FastAPI for a plain read -- no
 * business logic, no multi-table write, just a SELECT with two joins and a
 * computed EXISTS flag -- the exact kind of endpoint the hybrid architecture
 * says belongs on Supabase-direct, same as `listProductionSb` right above
 * (which already reads this same table for the paginated Production list).
 * It's also unbounded by design (this is the full dropdown source for FG QR
 * Generation's "eligible runs" picker, not a paginated list), and Postgrest
 * RLS on `production_runs` (migration 0012) already gates SELECT on
 * `app_can('production', 'view')` -- stricter than the FastAPI route this
 * replaces, which had no permission check of its own beyond authentication.
 */
async function listProductionRunsSb(): Promise<ProductionRun[]> {
  const { data, error } = await supabase
    .from("production_runs")
    .select(
      "id,run_number,shipment_number,category,total_fg_pallets,status," +
        "sku_code:sku_codes(code),sku_version:sku_versions(version)," +
        "fg_qr:qr_generation_records!source_production_run_id(id)"
    )
    .order("created_at", { ascending: false }) as unknown as {
    data: RawProductionRun[] | null;
    error: { message: string } | null;
  };
  if (error) throw new ApiError(500, error.message);
  return (data || []).map((r) => ({
    id: r.id, run_number: r.run_number, shipment_number: r.shipment_number,
    sku_code: r.sku_code?.code ?? null, sku_version: r.sku_version?.version ?? null,
    category: r.category, total_fg_pallets: r.total_fg_pallets, status: r.status,
    has_fg_qr: !!(r.fg_qr && r.fg_qr.length > 0),
  }));
}

type RawProdPallet = {
  id: string; role: string; pallet_id: string; quantity: string | number;
  unit: string | null; fully_consumed: boolean | null; sort_order: number;
  pallet: { display_id: string; sku_code: string | null; sku_version: string | null; category: string | null; lifecycle_status: string; shipment_number: string | null } | null;
};

const PRODUCTION_PALLET_SELECT =
  "id,role,pallet_id,quantity,unit,fully_consumed,sort_order," +
  "pallet:pallets(display_id,sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,category,lifecycle_status,shipment_number)";

function prodFlattenPallet(row: RawProdPallet): MaterialConsumptionPalletRow {
  return {
    id: row.id, role: row.role as MaterialConsumptionPalletRow["role"], pallet_id: row.pallet_id,
    pallet_display_id: row.pallet?.display_id ?? "",
    sku_code: row.pallet?.sku_code ?? null, sku_version: row.pallet?.sku_version ?? null,
    category: row.pallet?.category ?? null, quantity: row.quantity,
    unit: (row.unit || "Pallets") as import("./types").QuantityUnit,
    fully_consumed: row.fully_consumed ?? true,
    status: (row.pallet?.lifecycle_status ?? "generated") as MaterialConsumptionPalletRow["status"],
  };
}

type RawProdSkuVersionDetails = {
  prod_weight: string | null; prod_pcs_per_sleeve: string | null; prod_sleeve_per_case: string | null;
  prod_total_pcs_per_pallet: number | null; prod_total_pallets: number | null; prod_target_shots: string | null;
  prod_pad_type: string | null; prod_pad_color: string | null;
  prod_mould_number: string | null; prod_design: string | null; prod_liner_thickness: string | null;
} | null;

type RawProdMachineEntry = {
  id: string; machine: { code: string; machine_type: string | null; target_shots: number | null } | null; category: string | null;
  sku_code: string | null; sku_version: string | null; sku_version_id: string | null;
  start_time: string | null; end_time: string | null;
  sort_order: number; pallets: RawProdPallet[];
  sku_version_ref: RawProdSkuVersionDetails;
  // Section 12 -- per-machine-entry overrides / new fields (migration 0034).
  override_weight: string | null; override_pcs_per_sleeve: string | null; override_sleeve_per_case: string | null;
  override_total_pcs_per_pallet: string | null; override_pad_type: string | null; override_pad_color: string | null;
  machine_no: string | null; auto_padding: string | null; container_order_no: string | null;
  // Rejection Classification, per machine entry (migration 0038).
  rejection_damage: number | string; rejection_misplaced_glue: number | string; rejection_misplaced_pad: number | string;
  rejection_glue_on_pad: number | string; rejection_pad_placement_direction: number | string; rejection_adhesion_issue: number | string;
  // Factory-only Rejection Classification (migration 0065).
  rejection_foreign_material: number | string; rejection_glue_strings: number | string;
  rejection_pad_direction: number | string; rejection_pad_placement: number | string; rejection_stickiness: number | string;
  // Pallets Produced, per machine entry (migration 0039, task section 1).
  pallets_produced: number | string;
  // Migration 0093 -- Factory: trays produced (null = not entered).
  trays_produced: number | null;
  // Migration 0086 -- Actual No. of Shots entered on the Production record.
  actual_shots: number | null;
};

// sku_version_ref is the SKU-derived Production Details lookup (migration
// 0013) -- joined via the entry's own sku_version_id FK, autopopulated per
// run, exactly matching the prototype's SKU_PRODUCTION_DETAILS. As of
// Section 12 (migration 0034) each of these has a per-machine-entry
// override column, selected alongside it and merged in flattenProductionDetail.
const PRODUCTION_MACHINE_ENTRY_SELECT =
  "id,machine:machines(code,machine_type,target_shots),category,sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,sku_version_id,start_time,end_time,sort_order," +
  `pallets:material_consumption_pallets(${PRODUCTION_PALLET_SELECT}),` +
  "sku_version_ref:sku_versions(prod_weight,prod_pcs_per_sleeve,prod_sleeve_per_case,prod_total_pcs_per_pallet,prod_total_pallets,prod_target_shots,prod_pad_type,prod_pad_color,prod_mould_number,prod_design,prod_liner_thickness)," +
  "override_weight,override_pcs_per_sleeve,override_sleeve_per_case,override_total_pcs_per_pallet,override_pad_type,override_pad_color," +
  "machine_no,auto_padding,container_order_no," +
  "rejection_damage,rejection_misplaced_glue,rejection_misplaced_pad,rejection_glue_on_pad,rejection_pad_placement_direction,rejection_adhesion_issue," +
  "rejection_foreign_material,rejection_glue_strings,rejection_pad_direction,rejection_pad_placement,rejection_stickiness," +
  "pallets_produced,trays_produced,actual_shots";

type RawProdMc = { id: string; status: string; machine_entries: RawProdMachineEntry[] };

const PRODUCTION_WASTAGE_SELECT = "id,machine_id,machine:machines(code),trays,reason,sort_order";

const PRODUCTION_DETAIL_SELECT =
  "id,run_number,shipment_number,shift,production_date,status,total_fg_pallets,completed_at," +
  "vi1_pass,vi1_reject,vi1_recheck_pass,vi1_recheck_reject,vi2_pass,vi2_reject,vi2_recheck_pass,vi2_recheck_reject," +
  // Rejection Classification is now read per machine entry (migration
  // 0038, via PRODUCTION_MACHINE_ENTRY_SELECT below) -- the flat
  // production_runs.rejection_* columns are legacy/unused as of this
  // change, so no longer selected here.
  "created_by_user:app_users!production_runs_created_by_fkey(full_name)," +
  "completed_by_user:app_users!production_runs_completed_by_fkey(full_name)," +
  "ipqc_record:ipqc_records(id,status)," +
  "rqc_record:rqc_records(id,status)," +
  "fg_qr_batches:qr_generation_records(id,batch_display_id,status,qr_type)," +
  `wastage_entries:production_wastage_entries(${PRODUCTION_WASTAGE_SELECT}),` +
  `material_consumptions(id,status,machine_entries:material_consumption_machine_entries(${PRODUCTION_MACHINE_ENTRY_SELECT}))`;

type RawProdWastageEntry = {
  id: string; machine_id: string | null; machine: { code: string } | null; trays: number | string | null; reason: string | null; sort_order: number;
};

type RawProductionRunDetail = {
  id: string; run_number: string; shipment_number: string | null; shift: string | null; production_date: string | null; status: string;
  total_fg_pallets: number; completed_at: string | null;
  vi1_pass: number | null; vi1_reject: number | null; vi1_recheck_pass: number | null; vi1_recheck_reject: number | null;
  vi2_pass: number | null; vi2_reject: number | null; vi2_recheck_pass: number | null; vi2_recheck_reject: number | null;
  created_by_user: { full_name: string } | null;
  completed_by_user: { full_name: string } | null;
  ipqc_record: { id: string; status: string } | { id: string; status: string }[] | null;
  rqc_record: { id: string; status: string } | { id: string; status: string }[] | null;
  fg_qr_batches: { id: string; batch_display_id: string; status: string; qr_type: string }[];
  wastage_entries: RawProdWastageEntry[];
  material_consumptions: RawProdMc[];
};

function deriveShipmentNumberFromEntries(mcs: RawProdMc[]): string | null {
  for (const mc of mcs || []) {
    for (const e of sortedBySortOrder(mc.machine_entries || [])) {
      for (const p of sortedBySortOrder(e.pallets || [])) {
        if (p.role === "primary" && p.pallet?.shipment_number) return p.pallet.shipment_number;
      }
    }
  }
  return null;
}

/** run -> ProductionDetail. Machine entries are flattened straight from the
 * linked Material Consumption record(s)' own machine_entries -- a
 * Production Run's machine breakdown IS its source Material Consumption
 * data, per the task's "each machine must have its own corresponding
 * Production entry, with the correct linked machine/material data". */
function flattenProductionDetail(raw: RawProductionRunDetail): ProductionDetail {
  const ipqc = raw.ipqc_record;
  const ipqcObj = Array.isArray(ipqc) ? ipqc[0] ?? null : ipqc;
  const rqc = raw.rqc_record;
  const rqcObj = Array.isArray(rqc) ? rqc[0] ?? null : rqc;
  const mcs = raw.material_consumptions || [];
  const machineEntries: ProductionMachineEntry[] = [];
  for (const mc of mcs) {
    for (const e of sortedBySortOrder(mc.machine_entries || [])) {
      // Section 12: an override always wins over the SKU Version's own
      // reference value; null/"" override falls back to the reference
      // value exactly as before.
      const ref = e.sku_version_ref;
      const productionDetails = ref
        ? {
            ...ref,
            prod_weight: e.override_weight || ref.prod_weight,
            prod_pcs_per_sleeve: e.override_pcs_per_sleeve || ref.prod_pcs_per_sleeve,
            prod_sleeve_per_case: e.override_sleeve_per_case || ref.prod_sleeve_per_case,
            prod_total_pcs_per_pallet: e.override_total_pcs_per_pallet ? Number(e.override_total_pcs_per_pallet) : ref.prod_total_pcs_per_pallet,
            prod_pad_type: e.override_pad_type || ref.prod_pad_type,
            prod_pad_color: e.override_pad_color || ref.prod_pad_color,
          }
        : null;
      machineEntries.push({
        machine_consumption_id: e.id, material_consumption_id: mc.id,
        machine: e.machine?.code ?? null, category: e.category,
        machine_type: (e.machine?.machine_type ?? null) as ProductionMachineEntry["machine_type"],
        machine_target_shots: e.machine?.target_shots ?? null,
        actual_shots: e.actual_shots ?? null,
        sku_code: e.sku_code, sku_version: e.sku_version, sku_version_id: e.sku_version_id,
        start_time: e.start_time, end_time: e.end_time,
        pallets: sortedBySortOrder(e.pallets || []).filter((p) => p.role === "primary").map(prodFlattenPallet),
        production_details: productionDetails,
        machine_no: e.machine_no, auto_padding: e.auto_padding, container_order_no: e.container_order_no,
        // Rejection Classification, per machine entry (migration 0038).
        rejection_classification: {
          damage: Number(e.rejection_damage) || 0,
          misplaced_glue: Number(e.rejection_misplaced_glue) || 0,
          misplaced_pad: Number(e.rejection_misplaced_pad) || 0,
          glue_on_pad: Number(e.rejection_glue_on_pad) || 0,
          pad_placement_direction: Number(e.rejection_pad_placement_direction) || 0,
          adhesion_issue: Number(e.rejection_adhesion_issue) || 0,
          foreign_material: Number(e.rejection_foreign_material) || 0,
          glue_strings: Number(e.rejection_glue_strings) || 0,
          pad_direction: Number(e.rejection_pad_direction) || 0,
          pad_placement: Number(e.rejection_pad_placement) || 0,
          stickiness: Number(e.rejection_stickiness) || 0,
        },
        pallets_produced: Number(e.pallets_produced) || 0,
        trays_produced: e.trays_produced != null ? Number(e.trays_produced) : null,
      });
    }
  }
  const skuCodes = Array.from(new Set(machineEntries.map((e) => e.sku_code).filter((v): v is string => !!v)));
  return {
    id: raw.id, run_number: raw.run_number,
    shipment_number: raw.shipment_number ?? deriveShipmentNumberFromEntries(mcs),
    shift: raw.shift, date: raw.production_date, status: raw.status,
    operator: raw.created_by_user?.full_name ?? null,
    sku_codes: skuCodes.join(", "),
    machine_entries: machineEntries,
    total_fg_pallets: raw.total_fg_pallets ?? 0,
    total_pallets_produced: machineEntries.reduce((sum, e) => sum + e.pallets_produced, 0),
    // Aggregated across every machine entry -- the per-entry values (each
    // entry's own rejection_classification above) are the source of truth
    // and what's actually edited; this total is display-only (General
    // Information's "Total Rejections").
    rejection_classification: machineEntries.reduce(
      (sum, e) => ({
        damage: sum.damage + e.rejection_classification.damage,
        misplaced_glue: sum.misplaced_glue + e.rejection_classification.misplaced_glue,
        misplaced_pad: sum.misplaced_pad + e.rejection_classification.misplaced_pad,
        glue_on_pad: sum.glue_on_pad + e.rejection_classification.glue_on_pad,
        pad_placement_direction: sum.pad_placement_direction + e.rejection_classification.pad_placement_direction,
        adhesion_issue: sum.adhesion_issue + e.rejection_classification.adhesion_issue,
        foreign_material: sum.foreign_material + e.rejection_classification.foreign_material,
        glue_strings: sum.glue_strings + e.rejection_classification.glue_strings,
        pad_direction: sum.pad_direction + e.rejection_classification.pad_direction,
        pad_placement: sum.pad_placement + e.rejection_classification.pad_placement,
        stickiness: sum.stickiness + e.rejection_classification.stickiness,
      }),
      {
        damage: 0, misplaced_glue: 0, misplaced_pad: 0, glue_on_pad: 0, pad_placement_direction: 0, adhesion_issue: 0,
        foreign_material: 0, glue_strings: 0, pad_direction: 0, pad_placement: 0, stickiness: 0,
      },
    ),
    wastage_entries: sortedBySortOrder(raw.wastage_entries || []).map((w) => ({
      id: w.id, machine_id: w.machine_id, machine: w.machine?.code ?? null,
      trays: w.trays == null ? null : Number(w.trays), reason: w.reason, sort_order: w.sort_order,
    })),
    vision_inspection: {
      vi1_pass: raw.vi1_pass ?? null, vi1_reject: raw.vi1_reject ?? null,
      vi1_recheck_pass: raw.vi1_recheck_pass ?? null, vi1_recheck_reject: raw.vi1_recheck_reject ?? null,
      vi2_pass: raw.vi2_pass ?? null, vi2_reject: raw.vi2_reject ?? null,
      vi2_recheck_pass: raw.vi2_recheck_pass ?? null, vi2_recheck_reject: raw.vi2_recheck_reject ?? null,
    },
    completed_by: raw.completed_by_user?.full_name ?? null,
    completed_at: raw.completed_at,
    ipqc_id: ipqcObj?.id ?? null, ipqc_status: ipqcObj?.status ?? null,
    rqc_id: rqcObj?.id ?? null, rqc_status: rqcObj?.status ?? null,
    fg_qr_batches: (raw.fg_qr_batches || []).filter((b) => b.qr_type === "fg").map((b) => ({ id: b.id, batch_display_id: b.batch_display_id, status: b.status })),
  };
}

async function getProductionSb(id: string): Promise<ProductionDetail> {
  const { data, error } = await supabase.from("production_runs").select(PRODUCTION_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "Production record not found");
  return flattenProductionDetail(data as unknown as RawProductionRunDetail);
}

// -- IPQC: list/detail via Supabase, save via FastAPI ------------------------
// Records are auto-created (never manually) by Material Consumption's
// finalize() -- see material_consumption_service.find_or_create_ipqc --
// so there is no create function here, only list/detail reads and the one
// editable-fields save (Shift Incharge + Check Time blocks).

type RawIpqcListItem = {
  id: string; shipment_number: string | null; sku_code_snapshot: string | null; sku_version_snapshot: string | null;
  shift_incharge: string | null; status: string; production_date: string | null; shift: string | null;
};

const IPQC_LIST_SELECT =
  "id,shipment_number,sku_code_snapshot,sku_version_snapshot,shift_incharge,status,production_date,shift";

function flattenIpqcListItem(raw: RawIpqcListItem): IpqcListItem {
  return {
    id: raw.id, shipment_number: raw.shipment_number,
    sku_code: raw.sku_code_snapshot, sku_version: raw.sku_version_snapshot,
    shift_incharge: raw.shift_incharge, status: raw.status,
    date: raw.production_date, shift: raw.shift,
  };
}

async function listIpqcSb(
  params: { search?: string; date?: string; shift?: string; status?: string; page?: number } = {}
): Promise<{ items: IpqcListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("ipqc_records").select(IPQC_LIST_SELECT, { count: "exact" }).order("created_at", { ascending: false });
  if (params.date) q = q.eq("production_date", params.date);
  if (params.shift) q = q.eq("shift", params.shift);
  if (params.status) q = q.eq("status", params.status);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`sku_code_snapshot.ilike.${like},shift_incharge.ilike.${like},shipment_number.ilike.${like}`);
  }
  const { data, error, count } = await q.range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawIpqcListItem[]).map(flattenIpqcListItem);
  return { items: rows, matched_count: count ?? rows.length };
}

type RawIpqcBlockDefect = { defect_sr: number; failure: number | string | null; reason: string | null };
type RawIpqcCheckBlock = { id: string; check_time: string | null; overall_result: string | null; sort_order: number; defects: RawIpqcBlockDefect[] };
type RawIpqcRecordDetail = {
  id: string; production_run_id: string; shipment_number: string | null; batch_code: string | null;
  manufacturer: string | null; shift: string | null; production_date: string | null;
  pad_color: string | null; weight: string | null; dimensions: string | null; absorption_rate: string | null;
  sku_code_snapshot: string | null; sku_version_snapshot: string | null; shift_incharge: string | null; status: string;
  production_run: { run_number: string; material_consumptions: { id: string; status: string }[] } | { run_number: string; material_consumptions: { id: string; status: string }[] }[] | null;
  check_blocks: RawIpqcCheckBlock[];
};

const IPQC_DETAIL_SELECT =
  "id,production_run_id,shipment_number,batch_code,manufacturer,shift,production_date," +
  "pad_color,weight,dimensions,absorption_rate,sku_code_snapshot,sku_version_snapshot,shift_incharge,status," +
  "production_run:production_runs(run_number,material_consumptions(id,status))," +
  "check_blocks:ipqc_check_blocks(id,check_time,overall_result,sort_order,defects:ipqc_block_defects(defect_sr,failure,reason))";

function flattenIpqcDetail(raw: RawIpqcRecordDetail): IpqcDetail {
  const runObj = Array.isArray(raw.production_run) ? raw.production_run[0] ?? null : raw.production_run;
  return {
    id: raw.id, production_run_id: raw.production_run_id, production_run_number: runObj?.run_number ?? null,
    shipment_number: raw.shipment_number, batch_code: raw.batch_code, manufacturer: raw.manufacturer,
    shift: raw.shift, date: raw.production_date,
    pad_color: raw.pad_color, weight: raw.weight, dimensions: raw.dimensions, absorption_rate: raw.absorption_rate,
    sku_code: raw.sku_code_snapshot, sku_version: raw.sku_version_snapshot,
    shift_incharge: raw.shift_incharge, status: raw.status,
    check_blocks: sortedBySortOrder(raw.check_blocks || []).map((b) => ({
      id: b.id, check_time: b.check_time, overall_result: b.overall_result, sort_order: b.sort_order,
      defects: (b.defects || []).map((d) => ({
        defect_sr: d.defect_sr, failure: d.failure == null ? null : Number(d.failure), reason: d.reason,
      })).sort((a, c) => a.defect_sr - c.defect_sr),
    })),
    material_consumptions: runObj?.material_consumptions ?? [],
  };
}

async function getIpqcSb(id: string): Promise<IpqcDetail> {
  const { data, error } = await supabase.from("ipqc_records").select(IPQC_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "IPQC record not found");
  return flattenIpqcDetail(data as unknown as RawIpqcRecordDetail);
}

// -- RQC: list/detail via Supabase, save via FastAPI ------------------------
// Records are auto-created (never manually) the moment their Production
// Run's IPQC record reaches Approved -- see rqc_service.find_or_create_rqc
// -- so there is no create function here, only list/detail reads and the
// one editable-fields save (Manufacturer + defect grid + COA observations).

type RawRqcListItem = {
  id: string; shipment_number: string | null; sku_code_snapshot: string | null; sku_version_snapshot: string | null;
  manufacturer: string | null; status: string; created_at: string | null;
  // Additive (Factory Module 4) -- see RqcListItem's own comment.
  machine: { code: string } | { code: string }[] | null;
  shift: string | null; activity_date: string | null; pallets_tested: number | string | null;
  fg_pallets_generated: number | string | null; table_person_number: string | null;
};

const RQC_LIST_SELECT =
  "id,shipment_number,sku_code_snapshot,sku_version_snapshot,manufacturer,status,created_at," +
  "machine:machines(code),shift,activity_date,pallets_tested,fg_pallets_generated,table_person_number";

function flattenRqcListItem(raw: RawRqcListItem): RqcListItem {
  const machine = Array.isArray(raw.machine) ? raw.machine[0] ?? null : raw.machine;
  return {
    id: raw.id, shipment_number: raw.shipment_number,
    sku_code: raw.sku_code_snapshot, sku_version: raw.sku_version_snapshot,
    manufacturer: raw.manufacturer, status: raw.status, date: raw.created_at,
    machine: machine?.code ?? null,
    activity_shift: raw.shift, activity_date: raw.activity_date,
    pallets_tested: raw.pallets_tested == null ? null : Number(raw.pallets_tested),
    fg_pallets_generated: raw.fg_pallets_generated == null ? null : Number(raw.fg_pallets_generated),
    table_person_number: raw.table_person_number,
  };
}

async function listRqcSb(
  params: { search?: string; status?: string; page?: number } = {}
): Promise<{ items: RqcListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("rqc_records").select(RQC_LIST_SELECT, { count: "exact" }).order("created_at", { ascending: false });
  if (params.status) q = q.eq("status", params.status);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`sku_code_snapshot.ilike.${like},manufacturer.ilike.${like},shipment_number.ilike.${like}`);
  }
  const { data, error, count } = await q.range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawRqcListItem[]).map(flattenRqcListItem);
  return { items: rows, matched_count: count ?? rows.length };
}

type RawRqcDefectResult = { defect_sr: number; found: number | string | null; remarks: string | null };
type RawRqcCoaObservation = { coa_group: string; sr: number; observation: string | null };
type RawRqcMachineAllocation = { machine_id: string; fg_pallets_count: number; machine: { code: string } | null };
// Migration 0039 -- one incremental approval activity, with its own scoped
// machine_allocations and (at most one, via uq_qr_source_rqc_approval_entry)
// FG QR batch, embedded purely for a status readout.
type RawRqcApprovalEntry = {
  id: string; entry_date: string; operator_user_id: string | null; approved_pallets: number;
  table_person_number: string | null; created_at: string | null;
  operator: { full_name: string | null } | { full_name: string | null }[] | null;
  machine_allocations: RawRqcMachineAllocation[];
  fg_qr_batch: { status: string } | { status: string }[] | null;
};
// Migration 0039 (produced-vs-approved) -- just enough of the linked
// Production Run's own Material Consumption -> machine_entries chain to sum
// pallets_produced client-side for display (the real enforcement is
// server-side, in rqc_service.create_approval_entry -- this is purely a
// "how many are left to approve" readout).
type RawRqcRunMc = { machine_entries: { pallets_produced: number | string | null }[] };
type RawRqcProductionRun = {
  run_number: string; total_fg_pallets: number; shift: string | null; production_date: string | null;
  machines: { machine: { id: string; code: string } | null }[] | null;
  material_consumptions: RawRqcRunMc[] | null;
};
// 2026-09-28 -- live (not snapshotted) SKU reference for the Factory RQC
// sheet's "Product Name" (sku_codes.description) and "No. of Trays"
// (sku_versions.prod_pcs_per_sleeve x pallets_tested) fields.
type RawRqcSkuCode = { description: string | null };
type RawRqcSkuVersion = { prod_pcs_per_sleeve: string | null };
type RawRqcRecordDetail = {
  id: string; production_run_id: string | null; shipment_number: string | null; manufacturer: string | null;
  sku_code_snapshot: string | null; sku_version_snapshot: string | null; overall_result: string | null; status: string;
  ipqc_record_id: string | null; fg_pallets_generated: number | null; table_person_number: string | null;
  sku_code_ref: RawRqcSkuCode | RawRqcSkuCode[] | null;
  sku_version_ref: RawRqcSkuVersion | RawRqcSkuVersion[] | null;
  pallets_tested: number | null; machine_id: string | null; shift: string | null; activity_date: string | null;
  production_run: RawRqcProductionRun | RawRqcProductionRun[] | null;
  machine_allocations: RawRqcMachineAllocation[];
  approval_entries: RawRqcApprovalEntry[];
  defect_results: RawRqcDefectResult[];
  coa_observations: RawRqcCoaObservation[];
};

const RQC_DETAIL_SELECT =
  "id,production_run_id,shipment_number,manufacturer,sku_code_snapshot,sku_version_snapshot,overall_result,status,ipqc_record_id,fg_pallets_generated,table_person_number," +
  "pallets_tested,machine_id,shift,activity_date," +
  "sku_code_ref:sku_codes(description)," +
  "sku_version_ref:sku_versions(prod_pcs_per_sleeve)," +
  "production_run:production_runs(run_number,total_fg_pallets,shift,production_date,machines:production_run_machines(machine:machines(id,code))," +
  "material_consumptions(machine_entries:material_consumption_machine_entries(pallets_produced)))," +
  "machine_allocations:rqc_machine_allocations(machine_id,fg_pallets_count,machine:machines(code))," +
  "approval_entries:rqc_approval_entries(id,entry_date,operator_user_id,approved_pallets,table_person_number,created_at," +
  "operator:app_users(full_name),machine_allocations:rqc_machine_allocations(machine_id,fg_pallets_count,machine:machines(code))," +
  "fg_qr_batch:qr_generation_records(status))," +
  "defect_results:rqc_defect_results(defect_sr,found,remarks)," +
  "coa_observations:rqc_coa_observations(coa_group,sr,observation)";

/** Trays per Sleeve (SkuVersion.prod_pcs_per_sleeve) is free text (e.g.
 * "48 pcs"), same convention as CsLineItemsEditor's own `num()` -- pulls out
 * the first integer, or null if there isn't one. */
function firstIntIn(v: string | null | undefined): number | null {
  if (!v) return null;
  const m = /\d+/.exec(v);
  return m ? Number(m[0]) : null;
}

/** Sum of Production's own pallets_produced across every machine entry
 * feeding this run -- the hard ceiling RQC's approved pallets are checked
 * against server-side (rqc_service._run_total_pallets_produced mirrors this
 * exact aggregation). */
function sumRunPalletsProduced(run: RawRqcProductionRun | null): number {
  let total = 0;
  for (const mc of run?.material_consumptions || []) {
    for (const e of mc.machine_entries || []) {
      total += Number(e.pallets_produced) || 0;
    }
  }
  return total;
}

function flattenRqcDetail(raw: RawRqcRecordDetail): RqcDetail {
  const runObj = Array.isArray(raw.production_run) ? raw.production_run[0] ?? null : raw.production_run;
  const entries = (raw.approval_entries || [])
    .map((e) => {
      const op = Array.isArray(e.operator) ? e.operator[0] ?? null : e.operator;
      const batch = Array.isArray(e.fg_qr_batch) ? e.fg_qr_batch[0] ?? null : e.fg_qr_batch;
      return {
        id: e.id, entry_date: e.entry_date, operator_user_id: e.operator_user_id,
        operator_name: op?.full_name ?? null, approved_pallets: e.approved_pallets,
        table_person_number: e.table_person_number, created_at: e.created_at,
        machine_allocations: (e.machine_allocations || []).map((a) => ({
          machine_id: a.machine_id, machine: a.machine?.code ?? null, fg_pallets_count: a.fg_pallets_count,
        })),
        fg_qr_status: batch?.status ?? null,
      };
    })
    .sort((a, c) => (a.entry_date < c.entry_date ? -1 : a.entry_date > c.entry_date ? 1 : (a.created_at || "").localeCompare(c.created_at || "")));
  const skuCodeRef = Array.isArray(raw.sku_code_ref) ? raw.sku_code_ref[0] ?? null : raw.sku_code_ref;
  const skuVersionRef = Array.isArray(raw.sku_version_ref) ? raw.sku_version_ref[0] ?? null : raw.sku_version_ref;
  const traysPerSleeve = firstIntIn(skuVersionRef?.prod_pcs_per_sleeve ?? null);
  return {
    id: raw.id, production_run_id: raw.production_run_id, production_run_number: runObj?.run_number ?? null,
    ipqc_id: raw.ipqc_record_id,
    shipment_number: raw.shipment_number, manufacturer: raw.manufacturer,
    sku_code: raw.sku_code_snapshot, sku_version: raw.sku_version_snapshot,
    product_name: skuCodeRef?.description ?? null,
    no_of_trays: raw.pallets_tested != null && traysPerSleeve != null ? raw.pallets_tested * traysPerSleeve : null,
    total_fg_pallets: runObj?.total_fg_pallets ?? null,
    total_pallets_produced: runObj ? sumRunPalletsProduced(runObj) : null,
    fg_pallets_generated: raw.fg_pallets_generated,
    table_person_number: raw.table_person_number,
    production_run_machines: (runObj?.machines || [])
      .filter((m) => m.machine)
      .map((m) => ({ id: m.machine!.id, code: m.machine!.code })),
    approval_entries: entries,
    machine_allocations: (raw.machine_allocations || []).map((a) => ({
      machine_id: a.machine_id, machine: a.machine?.code ?? null, fg_pallets_count: a.fg_pallets_count,
    })),
    shift: runObj?.shift ?? null, date: runObj?.production_date ?? null,
    overall_result: raw.overall_result, status: raw.status,
    defect_results: (raw.defect_results || [])
      .map((d) => ({ defect_sr: d.defect_sr, found: d.found == null ? null : Number(d.found), remarks: d.remarks }))
      .sort((a, c) => a.defect_sr - c.defect_sr),
    coa_observations: (raw.coa_observations || []).map((o) => ({ coa_group: o.coa_group, sr: o.sr, observation: o.observation })),
    pallets_tested: raw.pallets_tested,
    machine_id: raw.machine_id,
    activity_shift: raw.shift,
    activity_date: raw.activity_date,
  };
}

async function getRqcSb(id: string): Promise<RqcDetail> {
  const { data, error } = await supabase.from("rqc_records").select(RQC_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "RQC record not found");
  return flattenRqcDetail(data as unknown as RawRqcRecordDetail);
}

// -- Customer Shipment / Shipment Picking: list/detail via Supabase --------
// Downstream of FG Storage: FG Storage -> Customer Shipment -> Shipment
// Picking. Customer Shipment is create-once (no edit route at all); the
// only FastAPI routes are the one atomic create transaction and delete for
// Customer Shipment, and pick/undo-pick for Shipment Picking -- everything
// else here is a lightweight direct-Supabase read, per spec point 15.

type RawCsListItem = {
  id: string; shipment_number: string; container_number: string; customer: string; created_at: string;
  line_items: { sku_code_snapshot: string | null; sku_version_snapshot: string | null; pallets_required: number }[];
};

// List reads fetch ONLY what the table needs (Shipment Number, Container
// Number, Customer, SKU summary, Total pallets, Date) -- never the full
// nested detail -- per spec point 15's "do not over-fetch for the list".
const CS_LIST_SELECT =
  "id,shipment_number,container_number,customer,created_at," +
  "line_items:customer_shipment_line_items(sku_code_snapshot,sku_version_snapshot,pallets_required)";

function flattenCsListItem(raw: RawCsListItem): CustomerShipmentListItem {
  const items = raw.line_items || [];
  const sku_summary = items
    .map((li) => [li.sku_code_snapshot, li.sku_version_snapshot].filter(Boolean).join(" / "))
    .filter(Boolean)
    .join(", ");
  const total_pallets = items.reduce((sum, li) => sum + (li.pallets_required || 0), 0);
  return {
    id: raw.id, shipment_number: raw.shipment_number, container_number: raw.container_number,
    customer: raw.customer, sku_summary, total_pallets, created_at: raw.created_at,
  };
}

async function listCustomerShipmentsSb(
  params: { search?: string; date?: string; page?: number } = {}
): Promise<{ items: CustomerShipmentListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("customer_shipments").select(CS_LIST_SELECT, { count: "exact" }).order("created_at", { ascending: false });
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`customer.ilike.${like},container_number.ilike.${like},shipment_number.ilike.${like}`);
  }
  if (params.date) {
    q = q.gte("created_at", `${params.date}T00:00:00`).lte("created_at", `${params.date}T23:59:59`);
  }
  const { data, error, count } = await q.range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawCsListItem[]).map(flattenCsListItem);
  return { items: rows, matched_count: count ?? rows.length };
}

type RawLinkedRun = { production_run: { id: string; run_number: string; total_fg_pallets: number } | { id: string; run_number: string; total_fg_pallets: number }[] | null };

function flattenLinkedRuns(raw: RawLinkedRun[] | undefined): LinkedProductionRun[] {
  return (raw || [])
    .map((r) => (Array.isArray(r.production_run) ? r.production_run[0] : r.production_run))
    .filter((r): r is { id: string; run_number: string; total_fg_pallets: number } => !!r)
    .map((r) => ({ id: r.id, run_number: r.run_number, total_fg_pallets: r.total_fg_pallets }));
}

type RawCsLineItem = {
  id: string; sku_code_id: string | null; sku_version_id: string | null;
  sku_code_snapshot: string | null; sku_version_snapshot: string | null; pallets_required: number;
  pcs: number | null; pcs_per_sleeve: string | null;
  production_runs?: RawLinkedRun[];
};
type RawCsPickingRequest = {
  id: string; sku_code_snapshot: string | null; sku_version_snapshot: string | null;
  pallets_required: number; status: string; picks: { id: string }[];
};
type RawCsDetail = {
  id: string; shipment_number: string; container_number: string; customer: string; created_at: string;
  line_items: RawCsLineItem[];
  picking_requests: RawCsPickingRequest[];
};

// Detail only fetched when the user opens a record (spec point 15) -- full
// line items + linked Shipment Picking requests, for traceability.
const CS_DETAIL_SELECT =
  "id,shipment_number,container_number,customer,created_at," +
  "line_items:customer_shipment_line_items(id,sku_code_id,sku_version_id,sku_code_snapshot,sku_version_snapshot,pallets_required,pcs,pcs_per_sleeve," +
  "production_runs:customer_shipment_line_item_production_runs(production_run:production_runs(id,run_number,total_fg_pallets)))," +
  "picking_requests:shipment_picking_requests(id,sku_code_snapshot,sku_version_snapshot,pallets_required,status,picks:shipment_picking_picks(id))";

function flattenCsDetail(raw: RawCsDetail): CustomerShipmentDetail {
  return {
    id: raw.id, shipment_number: raw.shipment_number, container_number: raw.container_number,
    customer: raw.customer, created_at: raw.created_at,
    line_items: (raw.line_items || []).map((li) => ({
      id: li.id, sku_code_id: li.sku_code_id, sku_version_id: li.sku_version_id,
      sku_code: li.sku_code_snapshot, sku_version: li.sku_version_snapshot, pallets_required: li.pallets_required,
      pcs: li.pcs, pcs_per_sleeve: li.pcs_per_sleeve,
      production_runs: flattenLinkedRuns(li.production_runs),
    })),
    picking_requests: (raw.picking_requests || []).map((r) => ({
      id: r.id, sku_code: r.sku_code_snapshot, sku_version: r.sku_version_snapshot,
      pallets_required: r.pallets_required, pallets_picked: (r.picks || []).length, status: r.status,
    })),
  };
}

async function getCustomerShipmentSb(id: string): Promise<CustomerShipmentDetail> {
  const { data, error } = await supabase.from("customer_shipments").select(CS_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "Customer Shipment record not found");
  return flattenCsDetail(data as unknown as RawCsDetail);
}

/**
 * Non-incrementing preview of the next Container Number, for the create
 * panel to display before save (spec point 8) -- a plain SELECT against
 * display_id_counters (RLS-opened read-only in migration 0020), never the
 * atomic next_seq() UPSERT the backend uses at actual save time. Shipment
 * Number is no longer previewed here -- it's user-entered (see
 * customer_shipment_service.create_customer_shipment), not system-issued.
 * "next_value" already IS "the next number that will be issued" (next_seq
 * returns next_value - 1 *after* incrementing) -- a counter row that
 * doesn't exist yet simply hasn't issued anything, so this defaults to 1.
 */
async function peekNextContainerNumber(): Promise<string> {
  const yymm = new Date().toISOString().slice(2, 7).replace("-", "");
  const { data, error } = await supabase
    .from("display_id_counters")
    .select("counter_key, next_value")
    // Each unit has its own sequence (backend id_counters.next_seq prefixes
    // Factory's keys with "factory:"), so preview the same counter the save
    // will actually use.
    .eq("counter_key", getCurrentProduct() === "factory" ? "factory:cs_container" : "cs_container")
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  const containerSeq = data?.next_value ?? 1;
  return `US-CTN-${yymm}-${String(containerSeq).padStart(4, "0")}`;
}

type RawSpListItem = {
  id: string; shipment_number: string | null; customer: string | null;
  sku_code_snapshot: string | null; sku_version_snapshot: string | null;
  pallets_required: number; status: string; created_at: string;
  picks: { id: string }[];
};

const SP_LIST_SELECT =
  "id,shipment_number,customer,sku_code_snapshot,sku_version_snapshot,pallets_required,status,created_at," +
  "picks:shipment_picking_picks(id)";

function flattenSpListItem(raw: RawSpListItem): ShipmentPickingListItem {
  return {
    id: raw.id, shipment_number: raw.shipment_number, customer: raw.customer,
    sku_code: raw.sku_code_snapshot, sku_version: raw.sku_version_snapshot,
    pallets_required: raw.pallets_required, pallets_picked: (raw.picks || []).length,
    status: raw.status, created_at: raw.created_at,
  };
}

async function listShipmentPickingSb(
  params: { search?: string; status?: string; page?: number } = {}
): Promise<{ items: ShipmentPickingListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("shipment_picking_requests").select(SP_LIST_SELECT, { count: "exact" }).order("created_at", { ascending: false });
  if (params.status) q = q.eq("status", params.status);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`customer.ilike.${like},sku_code_snapshot.ilike.${like},shipment_number.ilike.${like}`);
  }
  const { data, error, count } = await q.range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawSpListItem[]).map(flattenSpListItem);
  return { items: rows, matched_count: count ?? rows.length };
}

type RawSpDetail = {
  id: string; shipment_number: string | null; container_number: string | null; customer: string | null;
  sku_code_snapshot: string | null; sku_version_snapshot: string | null; pallets_required: number; status: string;
  picks: { id: string; pallet_id: string; picked_at: string; pallet: { display_id: string } | { display_id: string }[] | null }[];
};

const SP_DETAIL_SELECT =
  "id,shipment_number,container_number,customer,sku_code_snapshot,sku_version_snapshot,pallets_required,status," +
  "picks:shipment_picking_picks(id,pallet_id,picked_at,pallet:pallets(display_id))";

function flattenSpDetail(raw: RawSpDetail): ShipmentPickingDetail {
  return {
    id: raw.id, shipment_number: raw.shipment_number, container_number: raw.container_number, customer: raw.customer,
    sku_code: raw.sku_code_snapshot, sku_version: raw.sku_version_snapshot, pallets_required: raw.pallets_required,
    status: raw.status,
    picks: (raw.picks || []).map((p) => {
      const pallet = Array.isArray(p.pallet) ? p.pallet[0] ?? null : p.pallet;
      return { id: p.id, pallet_id: p.pallet_id, pallet_display_id: pallet?.display_id ?? null, picked_at: p.picked_at };
    }),
  };
}

async function getShipmentPickingSb(id: string): Promise<ShipmentPickingDetail> {
  const { data, error } = await supabase.from("shipment_picking_requests").select(SP_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "Shipment Picking request not found");
  return flattenSpDetail(data as unknown as RawSpDetail);
}

// -- Factory OS Module 6 -- Goods Outward (Customer Shipment + Shipment
// Picking combined) -- reads only; every write reuses the exact same
// FastAPI routes as the two separate Falcon pages (createCustomerShipment,
// deleteCustomerShipment, pickPallet, removePick below). Each line item is
// joined straight to its own 1:1 ShipmentPickingRequest (customer_shipment_
// line_items -> shipment_picking_requests is a reverse embed via that
// table's own unique customer_shipment_line_item_id FK) and that request's
// individual picks, so one query gets everything a combined detail view
// needs -- no separate round trip per line item.

type RawGoLineItemPallet = {
  display_id: string; batch_code: string | null;
  source_production_run: { run_number: string } | { run_number: string }[] | null;
};
type RawGoLineItemPick = {
  id: string; pallet_id: string; picked_at: string;
  pallet: RawGoLineItemPallet | RawGoLineItemPallet[] | null;
};
type RawGoPickingRequest = {
  id: string; status: string; picks: RawGoLineItemPick[];
} | {
  id: string; status: string; picks: RawGoLineItemPick[];
}[] | null;
type RawGoLineItem = {
  id: string; sku_code_id: string | null; sku_version_id: string | null;
  sku_code_snapshot: string | null; sku_version_snapshot: string | null;
  pallets_required: number; po_trays: number | null; pcs: number | null; pcs_per_sleeve: string | null;
  sales_order_id: string | null; ship_trays: number | null;
  sales_order: { sales_order_number: string; customer_po: string | null } | { sales_order_number: string; customer_po: string | null }[] | null;
  production_runs?: RawLinkedRun[];
  picking_request: RawGoPickingRequest;
};
type RawGoShipment = {
  id: string; shipment_number: string; container_number: string; customer: string; created_at: string;
  customer_po: string | null; sales_order_number: string | null; po_trays: number | null; status: string | null;
  line_items: RawGoLineItem[];
  outward_inspection?: { id: string; status: string } | { id: string; status: string }[] | null;
};

function flattenOutwardInspection(raw: RawGoShipment["outward_inspection"]): { id: string; status: string } | null {
  return Array.isArray(raw) ? raw[0] ?? null : raw ?? null;
}

const GO_LINE_ITEM_SELECT =
  "id,sku_code_id,sku_version_id,sku_code_snapshot,sku_version_snapshot,pallets_required,po_trays,pcs,pcs_per_sleeve,sales_order_id,ship_trays," +
  "sales_order:sales_orders(sales_order_number,customer_po)," +
  "production_runs:customer_shipment_line_item_production_runs(production_run:production_runs(id,run_number,total_fg_pallets))," +
  "picking_request:shipment_picking_requests(id,status,picks:shipment_picking_picks(id,pallet_id,picked_at," +
  "pallet:pallets(display_id,batch_code,source_production_run:production_runs(run_number))))";

/** A shipment's aggregate status: complete only once every line item's own
 * request is complete, pending only when nothing at all has been picked
 * yet, partial otherwise -- the same three states shipment_picking_
 * service._recompute_status already uses per line item, just rolled up
 * client-side (Customer Shipment itself has no status column of its own). */
function aggregateGoStatus(lineItems: { status: string }[]): "pending" | "partial" | "complete" {
  if (lineItems.length === 0) return "pending";
  if (lineItems.every((li) => li.status === "complete")) return "complete";
  if (lineItems.every((li) => li.status === "pending")) return "pending";
  return "partial";
}

/** The stored Goods Outward status (migration 0130); anything unexpected reads as Pending. */
function asGoodsOutwardStatus(v: string | null | undefined): GoodsOutwardStatus {
  return v === "pickup_in_process" || v === "pickup_complete" || v === "out_for_delivery" || v === "delivered" ? v : "pending";
}

function flattenGoLineItem(raw: RawGoLineItem): GoodsOutwardLineItem {
  const req = Array.isArray(raw.picking_request) ? raw.picking_request[0] ?? null : raw.picking_request;
  const picks = (req?.picks || []).map((p) => {
    const pallet = Array.isArray(p.pallet) ? p.pallet[0] ?? null : p.pallet;
    const run = pallet ? (Array.isArray(pallet.source_production_run) ? pallet.source_production_run[0] ?? null : pallet.source_production_run) : null;
    return {
      id: p.id, pallet_id: p.pallet_id, pallet_display_id: pallet?.display_id ?? null, batch_code: pallet?.batch_code ?? null,
      picked_at: p.picked_at, production_run: run?.run_number ?? null,
    };
  });
  return {
    id: raw.id, sku_code_id: raw.sku_code_id, sku_version_id: raw.sku_version_id,
    sku_code: raw.sku_code_snapshot, sku_version: raw.sku_version_snapshot,
    pallets_required: raw.pallets_required, po_trays: raw.po_trays, pcs: raw.pcs, pcs_per_sleeve: raw.pcs_per_sleeve,
    sales_order_id: raw.sales_order_id ?? null, ship_trays: raw.ship_trays ?? null,
    sales_order_number: (Array.isArray(raw.sales_order) ? raw.sales_order[0] : raw.sales_order)?.sales_order_number ?? null,
    sales_order_customer_po: (Array.isArray(raw.sales_order) ? raw.sales_order[0] : raw.sales_order)?.customer_po ?? null,
    production_runs: flattenLinkedRuns(raw.production_runs),
    picking_request_id: req?.id ?? null,
    status: (req?.status as GoodsOutwardLineItem["status"]) || "pending",
    picks,
  };
}

const GO_LIST_SELECT =
  `id,shipment_number,container_number,customer,customer_po,sales_order_number,po_trays,status,created_at,line_items:customer_shipment_line_items(${GO_LINE_ITEM_SELECT})`;

function flattenGoListItem(raw: RawGoShipment): GoodsOutwardListItem {
  const lineItems = (raw.line_items || []).map(flattenGoLineItem);
  // SKU Version is never displayed in Goods Outward (per explicit
  // feedback) -- the SKU(s) column shows just the code, deduped.
  const sku_summary = Array.from(new Set(lineItems.map((li) => li.sku_code).filter(Boolean))).join(", ");
  return {
    id: raw.id, shipment_number: raw.shipment_number, container_number: raw.container_number, customer: raw.customer,
    customer_po: raw.customer_po, sales_order_number: raw.sales_order_number, po_trays: raw.po_trays,
    sku_summary,
    sales_order_numbers: Array.from(new Set(lineItems.map((li) => li.sales_order_number).filter((x): x is string => !!x))),
    pallets_required_total: lineItems.reduce((sum, li) => sum + (li.pallets_required || 0), 0),
    pallets_picked_total: lineItems.reduce((sum, li) => sum + li.picks.length, 0),
    status: aggregateGoStatus(lineItems),
    shipment_status: asGoodsOutwardStatus(raw.status),
    created_at: raw.created_at,
  };
}

async function listGoodsOutwardSb(
  params: { search?: string; date?: string; page?: number } = {}
): Promise<{ items: GoodsOutwardListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("customer_shipments").select(GO_LIST_SELECT, { count: "exact" }).order("created_at", { ascending: false });
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`customer.ilike.${like},container_number.ilike.${like},shipment_number.ilike.${like},customer_po.ilike.${like},sales_order_number.ilike.${like}`);
  }
  if (params.date) {
    q = q.gte("created_at", `${params.date}T00:00:00`).lte("created_at", `${params.date}T23:59:59`);
  }
  const { data, error, count } = await q.range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawGoShipment[]).map(flattenGoListItem);
  return { items: rows, matched_count: count ?? rows.length };
}

async function getGoodsOutwardSb(id: string): Promise<GoodsOutwardDetail> {
  const { data, error } = await supabase
    .from("customer_shipments")
    .select(
      `id,shipment_number,container_number,customer,customer_po,sales_order_number,po_trays,status,created_at,line_items:customer_shipment_line_items(${GO_LINE_ITEM_SELECT}),` +
      // Only the detail read embeds this (not GO_LIST_SELECT) -- the list
      // rows don't need per-shipment inspection status, only this panel
      // does, same minimal-footprint choice Goods Receipt's own
      // inward_inspection embed made.
      `outward_inspection:outward_vehicle_inspections(id,status)`
    )
    .eq("id", id)
    .single();
  if (error || !data) throw new ApiError(404, "Goods Outward record not found");
  const raw = data as unknown as RawGoShipment;
  const lineItems = (raw.line_items || []).map(flattenGoLineItem);
  return {
    id: raw.id, shipment_number: raw.shipment_number, container_number: raw.container_number, customer: raw.customer,
    customer_po: raw.customer_po, sales_order_number: raw.sales_order_number, po_trays: raw.po_trays,
    created_at: raw.created_at, line_items: lineItems, status: aggregateGoStatus(lineItems),
    shipment_status: asGoodsOutwardStatus(raw.status),
    outward_inspection: flattenOutwardInspection(raw.outward_inspection),
  };
}

// 2026-09-25 -- Goods Outward "Print Packing List". Dedicated read, kept
// separate from GO_LINE_ITEM_SELECT/getGoodsOutwardSb above so the
// everyday Goods Outward detail read doesn't pay for the extra SKU Code/
// Version joins on every open -- only the "Create Packing List" step needs
// them. customer_shipments.customer is a plain text snapshot, not a
// foreign key (see Customer model docstring), so the matching Customer's
// address is looked up by name, best-effort (a renamed/deleted customer
// simply yields no address to prefill, never an error).
type RawPackingListLineItem = {
  id: string;
  sku_code_snapshot: string | null;
  uom: string | null;
  total_combo: number | string | null;
  sku_code: { sku_code: string | null; description: string | null } | null;
  sku_version: { hs_code: string | null; case_size: string | null; prod_pcs_per_sleeve: string | null; prod_sleeve_per_case: string | null } | null;
};

type RawPackingListShipment = {
  id: string;
  shipment_number: string;
  customer: string;
  po_number: string | null;
  po_date: string | null;
  pi_number: string | null;
  ship_to_address: string | null;
  trailer_number: string | null;
  outward_inspection?: { truck_number: string | null } | { truck_number: string | null }[] | null;
  line_items: RawPackingListLineItem[];
};

const PACKING_LIST_SELECT =
  "id,shipment_number,customer,po_number,po_date,pi_number,ship_to_address,trailer_number," +
  "outward_inspection:outward_vehicle_inspections(truck_number)," +
  "line_items:customer_shipment_line_items(id,sku_code_snapshot,uom,total_combo," +
  "sku_code:sku_codes(sku_code,description)," +
  "sku_version:sku_versions(hs_code,case_size,prod_pcs_per_sleeve,prod_sleeve_per_case))";

async function getPackingListDataSb(shipmentId: string): Promise<PackingListData> {
  const { data, error } = await supabase
    .from("customer_shipments")
    .select(PACKING_LIST_SELECT)
    .eq("id", shipmentId)
    .single();
  if (error || !data) throw new ApiError(404, "Goods Outward record not found");
  const raw = data as unknown as RawPackingListShipment;

  let customerAddress: string | null = null;
  const { data: customerRow } = await supabase.from("customers").select("address").eq("name", raw.customer).maybeSingle();
  if (customerRow) customerAddress = (customerRow as { address: string | null }).address;

  const line_items: PackingListLineItem[] = (raw.line_items || []).map((li) => ({
    id: li.id,
    sku_code: li.sku_code?.sku_code || li.sku_code_snapshot,
    description: li.sku_code?.description || li.sku_code_snapshot,
    hs_code: li.sku_version?.hs_code || null,
    case_size: li.sku_version?.case_size || null,
    trays_per_sleeve: li.sku_version?.prod_pcs_per_sleeve || null,
    sleeves_per_combo: li.sku_version?.prod_sleeve_per_case || null,
    uom: li.uom,
    total_combo: li.total_combo != null ? Number(li.total_combo) : null,
  }));

  return {
    shipment_id: raw.id,
    shipment_number: raw.shipment_number,
    customer: raw.customer,
    customer_address: customerAddress,
    po_number: raw.po_number,
    po_date: raw.po_date,
    pi_number: raw.pi_number,
    ship_to_address: raw.ship_to_address,
    // the Trailer / Truck No. typed here, else the truck number already recorded on the Outward Vehicle Inspection
    trailer_number: raw.trailer_number
      || (Array.isArray(raw.outward_inspection) ? raw.outward_inspection[0]?.truck_number : raw.outward_inspection?.truck_number)
      || null,
    line_items,
  };
}

type RawGoPalletPreview = {
  id: string; display_id: string; pallet_type: "rm" | "fg";
  sku_code_id: string | null; sku_version_id: string | null;
  sku_code_snapshot: string | null; sku_version_snapshot: string | null;
  lifecycle_status: PalletLifecycleStatus;
};

/** Parses a scanned QR payload the same way pallet_service._parse_scan_
 * payload does server-side (a JSON {"id": "..."} object, or a bare
 * display_id string typed/scanned by a HID barcode gun) -- duplicated
 * narrowly here (just the id extraction, nothing else) so the frontend can
 * look up which line item a scan belongs to BEFORE calling the real,
 * authoritative pick route. This lookup is read-only and only ever used to
 * choose which ShipmentPickingRequest to POST the pick to; it never
 * substitutes for server-side validation -- api.pickPallet below re-runs
 * the full check (lifecycle, SKU/version match, duplicate, quantity cap)
 * inside its own DB transaction regardless of what this returns. */
function parseScannedPalletId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj.id === "string") return obj.id;
    } catch {
      // fall through to treating the raw text as a bare display_id
    }
  }
  return trimmed;
}

/** Read-only preview of a scanned pallet, for Goods Outward's combined scan
 * box to route the pick to the correct line item's request. Returns null
 * if nothing matches an FG pallet -- the caller shows its own error rather
 * than this function throwing, since "not found" is an expected outcome of
 * a scan, not a system failure. */
async function previewScannedFgPallet(raw: string): Promise<GoodsOutwardScannedPallet | null> {
  const id = parseScannedPalletId(raw);
  if (!id) return null;
  const { data, error } = await supabase
    .from("pallets")
    .select("id,display_id,pallet_type,sku_code_id,sku_version_id,sku_code_snapshot,sku_version_snapshot,lifecycle_status")
    .eq("pallet_type", "fg")
    .ilike("display_id", id)
    .maybeSingle();
  if (error) throw new ApiError(500, error.message);
  if (!data) return null;
  const raw2 = data as unknown as RawGoPalletPreview;
  return {
    id: raw2.id, display_id: raw2.display_id,
    sku_code_id: raw2.sku_code_id, sku_version_id: raw2.sku_version_id,
    sku_code: raw2.sku_code_snapshot, sku_version: raw2.sku_version_snapshot,
    lifecycle_status: raw2.lifecycle_status,
  };
}

// -- Outward Vehicle Inspection: list/detail via Supabase -------------------
// Auto-created (never manually) the instant a Customer Shipment is
// recorded -- NOT linked to RQC. List/detail reads are direct-Supabase; the
// one editable-fields save goes through FastAPI (status computed
// server-side), same split as RQC/IPQC.

type RawOviListItem = { id: string; shipment_number: string | null; invoice_number: string | null; status: string; created_at: string | null };

const OVI_LIST_SELECT = "id,shipment_number,invoice_number,status,created_at";

function flattenOviListItem(raw: RawOviListItem): OviListItem {
  return { id: raw.id, shipment_number: raw.shipment_number, invoice_number: raw.invoice_number, status: raw.status, date: raw.created_at };
}

async function listOviSb(
  params: { search?: string; status?: string; date?: string; page?: number } = {}
): Promise<{ items: OviListItem[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("outward_vehicle_inspections").select(OVI_LIST_SELECT, { count: "exact" }).order("created_at", { ascending: false });
  if (params.status) q = q.eq("status", params.status);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`shipment_number.ilike.${like},invoice_number.ilike.${like},truck_number.ilike.${like}`);
  }
  if (params.date) {
    q = q.gte("created_at", `${params.date}T00:00:00`).lte("created_at", `${params.date}T23:59:59`);
  }
  const { data, error, count } = await q.range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawOviListItem[]).map(flattenOviListItem);
  return { items: rows, matched_count: count ?? rows.length };
}

type RawOviDetail = {
  id: string; customer_shipment_id: string; shipment_number: string | null; customer_name: string | null; quantity: string | null;
  quantity_unit: string | null;
  truck_number: string | null; invoice_number: string | null; transporter_name: string | null; seal_number: string | null;
  remarks: string | null; status: string;
  answers: { question_sr: number; answer: string | null }[];
  images: { id: string; image_type: string; public_url: string | null; sort_order: number }[];
};

const OVI_DETAIL_SELECT =
  "id,customer_shipment_id,shipment_number,customer_name,quantity,quantity_unit,truck_number,invoice_number,transporter_name,seal_number,remarks,status," +
  "answers:outward_vehicle_inspection_answers(question_sr,answer)," +
  "images:outward_vehicle_inspection_images(id,image_type,public_url,sort_order)";

function flattenOviDetail(raw: RawOviDetail): OviDetail {
  return {
    id: raw.id, customer_shipment_id: raw.customer_shipment_id, shipment_number: raw.shipment_number,
    customer_name: raw.customer_name, quantity: raw.quantity, quantity_unit: raw.quantity_unit || "Pallets",
    truck_number: raw.truck_number,
    invoice_number: raw.invoice_number, transporter_name: raw.transporter_name, seal_number: raw.seal_number,
    remarks: raw.remarks, status: raw.status,
    answers: (raw.answers || []).map((a) => ({ question_sr: a.question_sr, answer: (a.answer as "ok" | "not_ok" | null) })),
    images: (raw.images || [])
      .map((i) => ({ id: i.id, image_type: i.image_type as OviImageType, public_url: i.public_url, sort_order: i.sort_order }))
      .sort((a, b) => a.sort_order - b.sort_order),
  };
}

async function getOviSb(id: string): Promise<OviDetail> {
  const { data, error } = await supabase.from("outward_vehicle_inspections").select(OVI_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "Outward Vehicle Inspection record not found");
  return flattenOviDetail(data as unknown as RawOviDetail);
}

// -- Machine Downtime: full CRUD via Supabase --------------------------------
// Fully independent of the shipment workflow. No FastAPI at all -- RLS
// (migration 0021) gates Create/Delete to Admin and Edit to any user with
// edit permission, exactly like sku_codes/vendors/machines already do.

type RawMdRecord = {
  id: string; machine_id: string | null; machine_snapshot: string | null; shift: string | null;
  start_time: string | null; end_time: string | null; duration_minutes: number | null;
  reason: string | null; status: string; created_at: string;
};

const MD_SELECT = "id,machine_id,machine_snapshot,shift,start_time,end_time,duration_minutes,reason,status,created_at";

function flattenMd(raw: RawMdRecord): MachineDowntimeRecord {
  return {
    id: raw.id, machine_id: raw.machine_id, machine: raw.machine_snapshot, shift: raw.shift,
    start_time: raw.start_time, end_time: raw.end_time, duration_minutes: raw.duration_minutes,
    reason: raw.reason, status: raw.status, created_at: raw.created_at,
  };
}

async function listMachineDowntimeSb(
  params: { search?: string; date?: string; machine?: string; shift?: string; page?: number } = {}
): Promise<{ items: MachineDowntimeRecord[]; matched_count: number }> {
  const page = params.page && params.page > 0 ? params.page : 1;
  let q = supabase.from("machine_downtime_records").select(MD_SELECT, { count: "exact" }).order("created_at", { ascending: false });
  if (params.machine) q = q.eq("machine_snapshot", params.machine);
  if (params.shift) q = q.eq("shift", params.shift);
  if (params.search) {
    const like = ilikeTerm(params.search);
    q = q.or(`machine_snapshot.ilike.${like},reason.ilike.${like}`);
  }
  if (params.date) {
    q = q.gte("created_at", `${params.date}T00:00:00`).lte("created_at", `${params.date}T23:59:59`);
  }
  const { data, error, count } = await q.range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = ((data || []) as unknown as RawMdRecord[]).map(flattenMd);
  return { items: rows, matched_count: count ?? rows.length };
}

async function getMachineDowntimeSb(id: string): Promise<MachineDowntimeRecord> {
  const { data, error } = await supabase.from("machine_downtime_records").select(MD_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "Machine Downtime record not found");
  return flattenMd(data as unknown as RawMdRecord);
}

// -- Hold & Release ------------------------------------------------------
// One row per (module, record_id) -- see migration 0024. Full CRUD is
// direct-Supabase, RLS-gated on the row's own `module` column (same
// convention as Machine Downtime): there's no privileged/transactional
// logic here, just a form attached to whichever record went on Hold.
const HOLD_RELEASE_SELECT =
  "id,module,record_id,date_of_hold,product_name,batch_code,point_of_detection,qty_of_hold,reason_for_hold,record_filled_by," +
  "date_of_decision,disposition,reason_of_disposition,qty_decided,done_by,approved_by,status";

async function getOrCreateHoldReleaseSb(module: HoldReleaseModule, recordId: string): Promise<HoldReleaseRecord> {
  const { data: existing, error: selectError } = await supabase
    .from("hold_release_records").select(HOLD_RELEASE_SELECT)
    .eq("module", module).eq("record_id", recordId).maybeSingle();
  if (selectError) throw new ApiError(500, selectError.message);
  if (existing) return existing as unknown as HoldReleaseRecord;
  // Idempotent find-or-create: the unique(module, record_id) constraint is
  // the hard backstop against a duplicate row (e.g. two people opening the
  // same Hold record at once) -- a 23505 here just means someone else's
  // insert won the race, so re-select rather than treating it as an error.
  const { data: created, error: insertError } = await supabase
    .from("hold_release_records")
    .insert({ module, record_id: recordId, status: "draft" })
    .select(HOLD_RELEASE_SELECT)
    .single();
  if (insertError) {
    if ((insertError as { code?: string }).code === "23505") {
      const { data: raced, error: racedError } = await supabase
        .from("hold_release_records").select(HOLD_RELEASE_SELECT)
        .eq("module", module).eq("record_id", recordId).single();
      if (racedError || !raced) throw new ApiError(500, racedError?.message || "Failed to load Hold & Release record");
      return raced as unknown as HoldReleaseRecord;
    }
    throw new ApiError(403, insertError.message);
  }
  return created as unknown as HoldReleaseRecord;
}

// Save (unlike the find-or-create read above) goes through FastAPI, not
// straight to Supabase: when a decision is saved as Completed with a
// Disposition other than Reject, the record needs to actually advance --
// the linked Inward Vehicle Inspection / Inward QC / IPQC / RQC / Outward
// Vehicle Inspection record has to move to its passing status and fire the
// same downstream auto-creation (Inward Vehicle Inspection -> Inward QC,
// Inward QC -> RM QR Generation, RQC -> FG QR Generation) its own normal
// Submit/Save would have -- that's privileged, transactional logic that
// can't live in a plain RLS-gated Supabase update. See
// backend/app/api/hold_release.py.
async function saveHoldReleaseSb(id: string, payload: HoldReleaseSavePayload): Promise<HoldReleaseRecord> {
  return request<HoldReleaseRecord>(`/api/v1/hold-release-records/${id}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

// Sku_codes rows always come back with their versions embedded via
// PostgREST's nested-resource select -- matches the joinedload(versions)
// every FastAPI /skus and /reference/sku-codes route already did, with the
// exact same "all versions, not just active ones" shape (see LineItemsEditor,
// which itself does no active-filtering on the versions it's handed).
const SKU_SELECT =
  "id, code, category, is_active, batch_number, sku_code, default_unit, description, " +
  "versions:sku_versions(id, version, is_active, prod_weight, prod_pcs_per_sleeve, prod_sleeve_per_case, " +
  "prod_total_pcs_per_pallet, prod_total_pallets, prod_target_shots, prod_pad_type, prod_pad_color, prod_case_type, " +
  "prod_dimensions, prod_absorption_rate, prod_mould_number, prod_design, prod_liner_thickness)";

/**
 * `GET /api/v1/inward-qc/meta` was FastAPI for a plain read: three ordered/
 * filtered SELECTs (attribute definitions, fgtray criteria, sampling plan
 * tiers) plus a few hardcoded constant dicts bundled into one response --
 * no business logic, no write, no privileged access. Moved to three
 * parallel Supabase-direct reads (RLS already grants these three tables'
 * SELECT to authenticated users -- migration 0011's
 * qc_attribute_definitions_select / qc_fgtray_criteria_select /
 * qc_sampling_plan_tiers_select policies), with the constant dicts mirrored
 * client-side (see QC_MANUAL_CATEGORIES etc. above) instead of fetched.
 */
async function qcMetaSb(): Promise<QcMeta> {
  const [{ data: attrRows, error: attrErr }, { data: criteriaRows, error: critErr }, { data: tierRows, error: tierErr }] =
    await Promise.all([
      supabase
        .from("inward_qc_attribute_definitions")
        .select("id,category,label,field_type,options_json,is_required,sort_order,description,tolerance,defect_type,inspection_method,acceptable_limit,section,lot_role")
        .eq("is_active", true)
        .order("category")
        .order("sort_order") as unknown as Promise<{ data: QcAttributeDefinition[] | null; error: { message: string } | null }>,
      supabase
        .from("inward_qc_fgtray_criteria")
        .select("id,label,sort_order")
        .eq("is_active", true)
        .order("sort_order") as unknown as Promise<{ data: QcFgtrayCriterion[] | null; error: { message: string } | null }>,
      supabase
        .from("inward_qc_sampling_plan_tiers")
        .select("category,qty_label,min_qty,max_qty,sample_size,upper_limit,note")
        .order("category")
        .order("sort_order") as unknown as Promise<{ data: QcSamplingPlanTier[] | null; error: { message: string } | null }>,
    ]);
  const err = attrErr || critErr || tierErr;
  if (err) throw new ApiError(500, err.message);

  // Every form key that has definitions (the four manual categories plus the
  // India report forms), grouped in one pass over the rows already fetched.
  const attribute_definitions: Record<string, QcAttributeDefinition[]> = { cfb: [], glue: [], pad: [], polybag: [] };
  for (const a of attrRows || []) (attribute_definitions[a.category] ||= []).push(a);

  // First tier row per category is this category's qty_label -- same
  // "first match wins" lookup `quantity_label_for()` does server-side.
  const quantity_labels: Record<string, string> = { fgtray: "Quantity" };
  for (const cat of QC_MANUAL_CATEGORIES) {
    quantity_labels[cat] = (tierRows || []).find((t) => t.category === cat)?.qty_label || "Quantity";
  }

  return {
    manual_categories: QC_MANUAL_CATEGORIES,
    attribute_definitions,
    fgtray_criteria: criteriaRows || [],
    sampling_plan_tiers: tierRows || [],
    quantity_labels,
    conclusion_labels: QC_CONCLUSION_LABEL,
    count_labels: QC_COUNT_LABEL,
  };
}


// -- Factory OS Module 1: Goods Receipt -- reads via Supabase ---------------
// Explicit column lists (no SELECT *). The list embeds only the three entry
// columns its summary needs; the detail embeds each entry's own RM QR
// batch through the named FK (qr_generation_records has more than one
// path to goods_receipt_entries once pallets/storage_records are counted,
// so the hint keeps PostgREST from ever guessing).
const GR_LIST_SELECT =
  "id,po_number,vendor_name,status,created_at,zoho_purchaseorder_id,zoho_cancelled," +
  "entries:goods_receipt_entries(status,pallet_count,sku_code_snapshot,category,sku:sku_codes(category))";

const GR_DETAIL_SELECT =
  "id,po_number,category,vendor_id,vendor_name,status,created_at,updated_at," +
  "zoho_purchaseorder_id,zoho_cancelled,zoho_synced_at,zoho_sync_notes," +
  "entries:goods_receipt_entries(id,shipment_number,category,sku_code_id,sku_version_id," +
  "sku_code:sku_code_snapshot,sku_version:sku_version_snapshot,sku_name:sku_codes(code),po_quantity,received_quantity,unit,pallet_count," +
  "qr_quantity,pcs_per_box,boxes_per_pallet,coa_storage_path,coa_filename," +
  "status,inwarded_at,sort_order," +
  "qc:inward_qc_records!inward_qc_records_source_goods_receipt_entry_id_fkey(id,status)," +
  "batch_numbers:goods_receipt_pallet_batches(count)," +
  "inward_events:goods_receipt_inward_events(received_quantity,pallet_count,unit,kind,inwarded_at)," +
  "qr_batch:qr_generation_records!qr_generation_records_source_goods_receipt_entry_id_fkey(id,batch_display_id,status,quantity)," +
  "inward_inspection:inward_vehicle_inspections!inward_vehicle_inspections_source_goods_receipt_entry_id_fkey(id,status,created_at))";

type RawInwardInspectionRef = { id: string; status: InspectionStatus; created_at: string };

type RawGrEntry = Omit<GoodsReceiptEntry, "qr_batch" | "po_quantity" | "received_quantity" | "inward_inspection" | "sku_name" | "qc" | "batch_count"> & {
  sort_order: number;
  // Direct select: embedded array / count rows. RPC (gr_detail_json): a flat
  // qc object and batch_count.
  qc?: { id: string; status: QcStatus }[] | { id: string; status: QcStatus } | null;
  batch_numbers?: { count: number }[];
  batch_count?: number;
  po_quantity: number | string;
  received_quantity: number | string | null;
  qr_batch: GoodsReceiptEntry["qr_batch"][] | GoodsReceiptEntry["qr_batch"];
  inward_inspection: RawInwardInspectionRef[] | RawInwardInspectionRef | null;
  sku_name: { code: string | null } | null;
};

// Migration 0068 -- an entry can now have MORE THAN ONE inspection over its
// lifetime (one per delivery: first inward, then any "Inward remaining"
// top-ups), so the FK is no longer plainly unique and PostgREST embeds it
// as an array instead of a single object. The row this panel actually
// cares about is whichever one is still in progress (draft/hold) --
// resuming it is exactly what re-clicking "Inward"/"Inward remaining"
// should do -- or, if every delivery so far is fully approved, the most
// recent of those (so the button reads "View Inspection" rather than
// "Inward" on an entry that's already been through this once).
function currentInwardInspection(raw: RawGrEntry["inward_inspection"]): GoodsReceiptEntry["inward_inspection"] {
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (list.length === 0) return null;
  const byNewest = (a: RawInwardInspectionRef, b: RawInwardInspectionRef) => (a.created_at < b.created_at ? 1 : -1);
  const inProgress = list.filter((x) => x.status !== "approved").sort(byNewest)[0];
  const picked = inProgress || [...list].sort(byNewest)[0];
  return { id: picked.id, status: picked.status };
}

function flattenGoodsReceipt(raw: Omit<GoodsReceiptDetail, "entries"> & { entries: RawGrEntry[] }): GoodsReceiptDetail {
  const entries = [...(raw.entries || [])]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map(({ sort_order: _s, batch_numbers, qc, ...e }) => ({
      ...e,
      qc: Array.isArray(qc) ? qc[0] ?? null : qc ?? null,
      batch_count: e.batch_count ?? batch_numbers?.[0]?.count ?? 0,
      po_quantity: Number(e.po_quantity),
      received_quantity: e.received_quantity == null ? null : Number(e.received_quantity),
      qr_batch: Array.isArray(e.qr_batch) ? e.qr_batch[0] ?? null : e.qr_batch ?? null,
      inward_inspection: currentInwardInspection(e.inward_inspection),
      sku_name: e.sku_name?.code ?? null,
    }));
  return { ...raw, entries };
}

async function listGoodsReceiptsSb(params: { search?: string; status?: string; date?: string; page?: number }) {
  const page = params.page && params.page > 0 ? params.page : 1;
  const base = supabase.from("goods_receipts").select(GR_LIST_SELECT, { count: "exact" });
  // The search box also matches the SKU on a PO's lines: "7S", "8P", or the SKU code (CMP0007S).
  let extraIds: string[] = [];
  const term = (params.search || "").trim();
  if (term) {
    const like = ilikeTerm(term);
    const [bySnap, bySku] = await Promise.all([
      supabase.from("goods_receipt_entries").select("goods_receipt_id").ilike("sku_code_snapshot", like).limit(300),
      supabase.from("goods_receipt_entries").select("goods_receipt_id,sku:sku_codes!inner(code,sku_code)")
        .or(`code.ilike.${like},sku_code.ilike.${like}`, { referencedTable: "sku_codes" }).limit(300),
    ]);
    extraIds = Array.from(new Set([...(bySnap.data || []), ...(bySku.data || [])].map((r: { goods_receipt_id: string }) => r.goods_receipt_id))).slice(0, 200);
  }
  let filtered = applyListFilters(base as unknown as PgQuery, { ...params, search: undefined }, []);
  if (term) {
    const like = ilikeTerm(term);
    const parts = [`po_number.ilike.${like}`, `vendor_name.ilike.${like}`];
    if (extraIds.length) parts.push(`id.in.(${extraIds.join(",")})`);
    filtered = filtered.or(parts.join(","));
  }
  const { data, error, count } = await (filtered as unknown as typeof base)
    .order("created_at", { ascending: false })
    .range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
  if (error) throw new ApiError(500, error.message);
  const rows = (data || []) as unknown as {
    id: string; po_number: string; vendor_name: string; status: GoodsReceiptListItem["status"]; created_at: string;
    zoho_purchaseorder_id: string | null; zoho_cancelled: boolean;
    entries: { status: string; pallet_count: number | null; sku_code_snapshot: string | null; category: string | null; sku: { category: string | null } | null }[];
  }[];
  const items: GoodsReceiptListItem[] = rows.map((r) => ({
    id: r.id, po_number: r.po_number, vendor_name: r.vendor_name,
    from_zoho: !!r.zoho_purchaseorder_id, zoho_cancelled: !!r.zoho_cancelled,
    categories: Array.from(new Set(r.entries.map((e) => e.category ?? e.sku?.category).filter(Boolean))) as GoodsReceiptListItem["categories"], status: r.status, created_at: r.created_at,
    container_count: r.entries.length,
    inwarded_count: r.entries.filter((e) => e.status === "inwarded").length,
    pallet_total: r.entries.reduce((n, e) => n + (e.status === "inwarded" ? e.pallet_count || 0 : 0), 0),
    sku_summary: Array.from(new Set(r.entries.map((e) => e.sku_code_snapshot).filter(Boolean))).join(", "),
  }));
  return { items, matched_count: count ?? items.length };
}

async function getGoodsReceiptSb(id: string): Promise<GoodsReceiptDetail> {
  const { data, error } = await supabase.from("goods_receipts").select(GR_DETAIL_SELECT).eq("id", id).single();
  if (error || !data) throw new ApiError(404, "Goods Receipt not found");
  return flattenGoodsReceipt(data as unknown as Parameters<typeof flattenGoodsReceipt>[0]);
}


/** Goods Receipt write RPCs (migration 0045). Error codes raised by the
 * functions map through sbRequest exactly like table writes: 42501 -> 403,
 * 23505 (duplicate PO / container) and 23503 (locked / blocked) -> 409 with
 * the function's own message; validation errors carry their message too. */
async function goodsReceiptRpc(fn: "goods_receipt_save" | "goods_receipt_inward" | "goods_receipt_inward_remaining" | "goods_receipt_save_batch_numbers", args: Record<string, unknown>): Promise<GoodsReceiptDetail> {
  const raw = await sbRequest<Parameters<typeof flattenGoodsReceipt>[0]>(() =>
    supabase.rpc(fn, args) as unknown as Promise<{ data: Parameters<typeof flattenGoodsReceipt>[0] | null; error: { message: string; code?: string } | null }>
  );
  return flattenGoodsReceipt({ ...raw, entries: raw.entries.map((e, i) => ({ ...e, sort_order: i })) });
}

/** A SKU change must reach every screen's copy of the SKU list, not just
 * the Setup screen's: Goods Receipt, Inward QC, Inward Vehicle Inspection
 * and Goods Outward each cache it as "<page>-meta:skuCodes". */
function invalidateSkuCaches() {
  invalidateListCache("ref:skus");
  invalidateListCacheEndingWith(":skuCodes");
}

export const api = {
  me: () => request<MeResponse>("/api/v1/me"),

  // -- Users (Setup -> Users, admin-only) -- privileged multi-table
  // (app_users + module_permissions) writes, so unlike Vendors/SKUs/
  // Machines these go through FastAPI's `request()`, not direct Supabase.
  users: () => request<AppUser[]>("/api/v1/users"),
  createUser: (payload: UserCreateInput) =>
    request<AppUser>("/api/v1/users", { method: "POST", body: JSON.stringify(payload) }),
  updateUser: (id: string, patch: UserUpdateInput) =>
    request<AppUser>(`/api/v1/users/${id}`, { method: "PUT", body: JSON.stringify(patch) }),

  // -- Portfolio Access (post-login "Factory" / "Falcon" picker) ------
  // `myPortfolioAccess` deliberately does NOT require an app_users row on
  // the backend (see get_verified_email) -- it's called before we know
  // whether this signed-in email has one, since the picker itself is what
  // decides whether the person even gets into this app.
  myPortfolioAccess: () => request<PortfolioAccessMe>("/api/v1/portfolio-access/me"),
  portfolioAccessList: () => request<PortfolioAccess[]>("/api/v1/portfolio-access"),
  createPortfolioAccess: (payload: PortfolioAccessInput) =>
    request<PortfolioAccess>("/api/v1/portfolio-access", { method: "POST", body: JSON.stringify(payload) }),
  updatePortfolioAccess: (id: string, patch: PortfolioAccessUpdateInput) =>
    request<PortfolioAccess>(`/api/v1/portfolio-access/${id}`, { method: "PUT", body: JSON.stringify(patch) }),
  deletePortfolioAccess: (id: string) =>
    request<void>(`/api/v1/portfolio-access/${id}`, { method: "DELETE" }),

  // -- Phase 1: reference/master data, direct Supabase (RLS-enforced) -----
  skuCodes: (category?: string) =>
    sbRequest<SkuCode[]>(() => {
      let q = supabase.from("sku_codes").select(SKU_SELECT).eq("is_active", true);
      if (category) q = q.eq("category", category);
      return q.order("code") as unknown as Promise<{ data: SkuCode[] | null; error: { message: string; code?: string } | null }>;
    }),

  checklistItems: () =>
    sbRequest<ChecklistItemRef[]>(() =>
      supabase
        .from("inward_vehicle_inspection_checklist_items")
        .select("id, label, sort_order, affects_status")
        .eq("is_active", true)
        .order("sort_order") as unknown as Promise<{ data: ChecklistItemRef[] | null; error: { message: string; code?: string } | null }>
    ),

  vendors: (params?: { category?: string; includeInactive?: boolean }) =>
    cachedList(
      listCacheKey("ref:vendors", { category: params?.category, includeInactive: params?.includeInactive }),
      () =>
        sbRequest<Vendor[]>(() => {
          let q = supabase.from("vendors").select("id, category, name, country, is_active");
          if (params?.category) q = q.eq("category", params.category);
          if (!params?.includeInactive) q = q.eq("is_active", true);
          return q.order("category").order("name") as unknown as Promise<{ data: Vendor[] | null; error: { message: string; code?: string } | null }>;
        }),
      REFERENCE_STALE_MS
    ),

  skus: (params?: { category?: string; includeInactive?: boolean }) =>
    cachedList(
      listCacheKey("ref:skus", { category: params?.category, includeInactive: params?.includeInactive }),
      () =>
        sbRequest<SkuCode[]>(() => {
          let q = supabase.from("sku_codes").select(SKU_SELECT);
          if (params?.category) q = q.eq("category", params.category);
          if (!params?.includeInactive) q = q.eq("is_active", true);
          return q.order("category").order("code") as unknown as Promise<{ data: SkuCode[] | null; error: { message: string; code?: string } | null }>;
        }),
      REFERENCE_STALE_MS
    ),
  // Every SKU/version mutation below invalidates the `ref:skus` cache key
  // (see the `skus()` read above) so the admin screen's own next read, and
  // every other module's cached dropdown data, sees the change immediately
  // instead of serving up to REFERENCE_STALE_MS of stale SKU data.
  createSku: (category: string, code: string) =>
    sbRequest<{ id: string }>(
      () => supabase.from("sku_codes").insert({ category, code, is_active: true }).select("id").single() as unknown as Promise<{ data: { id: string } | null; error: { message: string; code?: string } | null }>,
      { conflict: `"${code}" already exists.` }
    ).then((created) => { invalidateSkuCaches(); return created; }),
  updateSku: (id: string, patch: { code?: string; is_active?: boolean; batch_number?: string | null; sku_code?: string | null; default_unit?: import("./types").QuantityUnit | null; description?: string | null }) =>
    sbVoid(
      () => supabase.from("sku_codes").update(patch).eq("id", id),
      { conflict: `"${patch.code}" already exists.` }
    ).then(() => invalidateSkuCaches()),
  // Falcon: which film / pad SKUs are compatible with which tray SKU (migration 0116, table sku_compatible_materials).
  skuCompatibleMaterials: () =>
    sbRequest<{ tray_sku_code_id: string; material_sku_code_id: string }[]>(() =>
      supabase.from("sku_compatible_materials").select("tray_sku_code_id, material_sku_code_id") as unknown as Promise<{ data: { tray_sku_code_id: string; material_sku_code_id: string }[] | null; error: { message: string; code?: string } | null }>
    ).then((rows) => rows ?? []),
  setSkuCompatibleMaterials: async (traySkuId: string, materialSkuIds: string[]) => {
    await sbVoid(() => supabase.from("sku_compatible_materials").delete().eq("tray_sku_code_id", traySkuId));
    if (materialSkuIds.length > 0) {
      await sbVoid(() => supabase.from("sku_compatible_materials").insert(materialSkuIds.map((m) => ({ tray_sku_code_id: traySkuId, material_sku_code_id: m }))));
    }
    invalidateSkuCaches();
  },
  deleteSku: (id: string) =>
    sbVoid(
      () => supabase.from("sku_codes").delete().eq("id", id),
      { fk: "This SKU is referenced by existing records and can't be deleted — deactivate it instead." }
    ).then(() => invalidateSkuCaches()),
  addSkuVersion: (
    skuId: string,
    version: string,
    productionDetails?: Partial<Omit<SkuVersion, "id" | "version" | "is_active">>
  ) =>
    sbVoid(
      () => supabase.from("sku_versions").insert({ sku_code_id: skuId, version, is_active: true, ...productionDetails }),
      { conflict: `Version "${version}" already exists for this SKU.` }
    ).then(() => invalidateSkuCaches()),
  updateSkuVersion: (
    versionId: string,
    patch: Partial<Omit<SkuVersion, "id">> & { version?: string; is_active?: boolean }
  ) =>
    sbVoid(
      () => supabase.from("sku_versions").update(patch).eq("id", versionId),
      { conflict: `Version "${patch.version}" already exists for this SKU.` }
    ).then(() => invalidateSkuCaches()),
  deleteSkuVersion: (versionId: string) =>
    sbVoid(
      () => supabase.from("sku_versions").delete().eq("id", versionId),
      { fk: "This version is referenced by existing records and can't be deleted — deactivate it instead." }
    ).then(() => invalidateSkuCaches()),
  // Unlike every other Phase 1 mutation, this one's return value is used
  // directly (Wizard.tsx's inline "add a new vendor" flow appends it to
  // the dropdown and selects it without a full refetch) -- so this is the
  // one create/update call that needs `.select().single()` chained rather
  // than the fire-and-forget sbVoid the admin screen's own equivalent call
  // uses. Still invalidates `ref:vendors` (after resolving, so the return
  // value Wizard.tsx depends on is untouched) so any OTHER already-mounted
  // vendor dropdown picks up the addition on its next read too.
  createVendor: (category: Category, name: string, country: string) =>
    sbRequest<Vendor>(
      () => supabase.from("vendors").insert({ category, name, country, is_active: true }).select("id, category, name, country, is_active").single() as unknown as Promise<{ data: Vendor | null; error: { message: string; code?: string } | null }>,
      { conflict: `"${name}" already exists for this category.` }
    ).then((v) => { invalidateListCache("ref:vendors"); return v; }),
  updateVendor: (id: string, patch: { name?: string; country?: string; is_active?: boolean }) =>
    sbVoid(
      () => supabase.from("vendors").update(patch).eq("id", id),
      { conflict: `"${patch.name}" already exists for this category.` }
    ).then(() => invalidateListCache("ref:vendors")),
  deleteVendor: (id: string) =>
    sbVoid(
      () => supabase.from("vendors").delete().eq("id", id),
      { fk: "This vendor is referenced by existing records and can't be deleted — deactivate it instead." }
    ).then(() => invalidateListCache("ref:vendors")),

  // -- Customer master data (Goods Outward's Customer / Recipient dropdown,
  // 2026-09-24) -- served through FastAPI (backend/app/api/customers.py),
  // not Supabase-direct like Vendor above.
  customers: (params: { includeInactive?: boolean } = {}) =>
    cachedList(listCacheKey("ref:customers", params), () =>
      request<Customer[]>(`/api/v1/customers${params.includeInactive ? "?include_inactive=true" : ""}`)
    ),
  createCustomer: async (name: string, address?: string | null) => {
    const res = await request<Customer>("/api/v1/customers", { method: "POST", body: JSON.stringify({ name, address: address || null }) });
    invalidateListCache("ref:customers");
    return res;
  },
  updateCustomer: async (id: string, patch: { name?: string; is_active?: boolean; address?: string | null }) => {
    const res = await request<Customer>(`/api/v1/customers/${id}`, { method: "PUT", body: JSON.stringify(patch) });
    invalidateListCache("ref:customers");
    return res;
  },
  deleteCustomer: async (id: string) => {
    await request<void>(`/api/v1/customers/${id}`, { method: "DELETE" });
    invalidateListCache("ref:customers");
  },

  // -- Phase 2: Inward Vehicle Inspection list/detail, direct Supabase ----
  listInspections: async (params: { search?: string; status?: string; category?: string; date?: string; page?: number }) => {
    const page = params.page && params.page > 0 ? params.page : 1;
    const base = supabase
      .from("inward_vehicle_inspections")
      .select("id,shipment_number,invoice_number,container_number,status,category,created_at", { count: "exact" });
    const filtered = applyIviFilters(base as unknown as PgQuery, params);
    const ordered = (filtered as unknown as typeof base).order("created_at", { ascending: false }).range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
    const { data, error, count } = await ordered;
    if (error) throw new ApiError(500, error.message);
    // total_count is the GRAND total regardless of filters, while
    // matched_count (`count` above) is scoped to whatever filters are
    // active -- those are genuinely different numbers whenever a filter is
    // active, so a second query is unavoidable then. But with no filters
    // active (the common case: opening the module with a blank search/no
    // filters) they're the same number by definition, so the extra
    // unfiltered-count round trip this used to always fire is now skipped
    // and `count` is reused directly.
    const hasActiveFilter = !!(params.search || params.status || params.category || params.date);
    const total_count = hasActiveFilter ? await countAll("inward_vehicle_inspections") : count ?? 0;
    return { items: (data || []) as InspectionListItem[], matched_count: count ?? 0, total_count };
  },

  createDraft: (category: Category, sourceGoodsReceiptEntryId?: string) =>
    request<InspectionDetail>(
      `/api/v1/inward-vehicle-inspections/draft?category=${category}` +
        (sourceGoodsReceiptEntryId ? `&source_goods_receipt_entry_id=${sourceGoodsReceiptEntryId}` : ""),
      { method: "POST" }
    ),

  getInspection: (id: string) =>
    sbRequest<InspectionDetail>(async () => {
      const [{ data: inspection, error }, { data: checklistItems }, { data: linkedQc }] = await Promise.all([
        supabase
          .from("inward_vehicle_inspections")
          .select(
            "id,shipment_number,is_auto_shipment_number,category,truck_number,container_number,vendor_name," +
              "invoice_number,transporter_name,seal_number,trays_per_pallet,trays_per_container,total_quantity,inspection_passed_quantity,remarks," +
              "status,created_at,updated_at,source_goods_receipt_entry_id," +
              "line_items:inward_vehicle_inspection_line_items(id,sku_code_id,sku_version_id,quantity,unit,sku_code:sku_codes(code),sku_version:sku_versions(version))," +
              "images:inward_vehicle_inspection_images(id,image_type,public_url,ocr_extracted_value,ocr_confidence,ocr_status,sort_order)," +
              "checklist_answers:inward_vehicle_inspection_checklist_answers(checklist_item_id,answer)"
          )
          .eq("id", id)
          .single(),
        supabase.from("inward_vehicle_inspection_checklist_items").select("id,label,sort_order,affects_status").eq("is_active", true).order("sort_order"),
        supabase.from("inward_qc_records").select("id,shipment_number").eq("linked_vehicle_inspection_id", id).limit(1),
      ]);
      if (error || !inspection) return { data: null, error: error || { message: "Inward Vehicle Inspection record not found." } };
      // line_items' embedded sku_code/sku_version come back as {code}/{version}
      // objects (or null) -- flatten to the plain string shape InspectionDetail
      // expects, matching LineItemOut's sku_code/sku_version fields exactly.
      type RawLineItem = { id: string; sku_code_id: string | null; sku_version_id: string | null; quantity: string | number; unit: string | null; sku_code: { code: string } | null; sku_version: { version: string } | null };
      const rawInspection = inspection as unknown as Record<string, unknown>;
      const line_items = ((rawInspection.line_items as RawLineItem[]) || []).map((li) => ({
        id: li.id, sku_code_id: li.sku_code_id, sku_version_id: li.sku_version_id, quantity: li.quantity,
        unit: (li.unit || "Pallets") as LineItem["unit"],
        sku_code: li.sku_code?.code ?? null, sku_version: li.sku_version?.version ?? null,
      }));
      // checklist_answers must list every active checklist item -- including
      // ones this inspection has never answered -- exactly like the old
      // FastAPI route's merge-against-checklist_items loop (answer: null for
      // anything not yet answered), not just the rows that happen to exist.
      const answersByItem = new Map(((rawInspection.checklist_answers as { checklist_item_id: string; answer: "ok" | "not_ok" | null }[]) || []).map((a) => [a.checklist_item_id, a.answer]));
      const checklist_answers: InspectionDetail["checklist_answers"] = (checklistItems || []).map((ci) => ({
        checklist_item_id: ci.id, label: ci.label, answer: answersByItem.get(ci.id) ?? null,
        affects_status: (ci as unknown as { affects_status: boolean }).affects_status,
      }));
      const linked = (linkedQc || [])[0] as { id: string; shipment_number: string } | undefined;
      // Trays per Pallet / Container come from the Zoho PO (stored on the Goods
      // Receipt entry). A draft inspection created before migration 0097 has none
      // of its own yet, so pre-fill it from the entry; the operator can edit it.
      let traysPerPallet = (rawInspection.trays_per_pallet ?? null) as string | number | null;
      let traysPerContainer = (rawInspection.trays_per_container ?? null) as string | number | null;
      const srcEntryId = rawInspection.source_goods_receipt_entry_id as string | null;
      if (srcEntryId && rawInspection.status === "draft" && traysPerPallet == null && traysPerContainer == null) {
        const { data: src } = await supabase.from("goods_receipt_entries").select("qty_per_pallet,trays_per_container").eq("id", srcEntryId).maybeSingle();
        const s = src as { qty_per_pallet: string | number | null; trays_per_container: string | number | null } | null;
        traysPerPallet = s?.qty_per_pallet ?? null;
        traysPerContainer = s?.trays_per_container ?? null;
      }
      const result: InspectionDetail = {
        ...(rawInspection as unknown as InspectionDetail),
        trays_per_pallet: traysPerPallet,
        trays_per_container: traysPerContainer,
        line_items,
        checklist_answers,
        linked_qc_id: linked?.id ?? null,
        linked_qc_shipment_number: linked?.shipment_number ?? null,
      };
      return { data: result, error: null };
    }),

  updateInspection: (id: string, payload: Record<string, unknown>) =>
    request<InspectionDetail>(`/api/v1/inward-vehicle-inspections/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),

  saveChecklist: (id: string, answers: Record<string, "ok" | "not_ok">) =>
    request<InspectionDetail>(`/api/v1/inward-vehicle-inspections/${id}/checklist`, {
      method: "PUT",
      body: JSON.stringify({ answers }),
    }),

  submit: (id: string) =>
    request<InspectionDetail>(`/api/v1/inward-vehicle-inspections/${id}/submit`, { method: "POST" }),

  saveDraft: (id: string) =>
    request<InspectionDetail>(`/api/v1/inward-vehicle-inspections/${id}/save-draft`, { method: "POST" }),

  discardIfBlank: (id: string) =>
    request<void>(`/api/v1/inward-vehicle-inspections/${id}/if-blank`, { method: "DELETE" }),

  // Cancel on a record just created this session via "+ New Record" --
  // discards it unconditionally (not just when blank), gated on can_create
  // rather than can_delete. See discard_new in the backend router.
  discardNewInspection: (id: string) =>
    request<void>(`/api/v1/inward-vehicle-inspections/${id}/discard-new`, { method: "DELETE" }),

  deleteInspection: (id: string) =>
    request<{ deleted: boolean }>(`/api/v1/inward-vehicle-inspections/${id}`, { method: "DELETE" }),

  uploadImage: (id: string, imageType: ImageType, file: File) => {
    const form = new FormData();
    form.append("image_type", imageType);
    form.append("file", file);
    return request<InspectionDetail>(`/api/v1/inward-vehicle-inspections/${id}/images`, {
      method: "POST",
      body: form,
    });
  },

  replaceImage: (id: string, imageId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<InspectionDetail>(`/api/v1/inward-vehicle-inspections/${id}/images/${imageId}`, {
      method: "PUT",
      body: form,
    });
  },

  deleteImage: (id: string, imageId: string) =>
    request<InspectionDetail>(`/api/v1/inward-vehicle-inspections/${id}/images/${imageId}`, { method: "DELETE" }),

  mediaUrl: (path: string) => (path.startsWith("http") ? path : `${BASE}${path}`),

  // -- Inward QC --------------------------------------------------------
  qcMeta: () => qcMetaSb(),

  // getQc (the detail read that seeds the QC edit flow) deliberately stays
  // on FastAPI: QcDetailOut's coa_url is built from a bare storage path
  // whose URL shape depends on which storage adapter is live
  // (`/media/<path>` locally vs. a real Supabase Storage public URL in
  // production -- see the "swap this... once Supabase Storage is live"
  // note in inward_qc.py's _serialize_detail), and every mutation on that
  // same detail (COA upload, attribute save, submit) already round-trips
  // through FastAPI and returns its own freshly built coa_url. Switching
  // only the initial read risks a URL-shape mismatch FastAPI itself
  // hasn't resolved yet; listQc has no coa_url field at all, so it's free
  // of that ambiguity.
  listQc: async (params: { search?: string; status?: string; category?: string; date?: string; page?: number; pendingFirst?: boolean }) => {
    const page = params.page && params.page > 0 ? params.page : 1;
    const base = supabase
      .from("inward_qc_records")
      .select("id,shipment_number,category,coa_filename,status,created_at,sku_code_snapshot,sku_version_snapshot", { count: "exact" });
    // Every current LNP Tray QC record is written with category="lnp_tray",
    // but records auto-created before that passthrough existed still carry
    // the old "fgtray" value (see inward_qc_service.TRAY_FAMILY_CATEGORIES)
    // -- filtering on "lnp_tray" alone would silently hide that older data
    // from this exact same view, so match both values for that one filter.
    const categoryFilter = { ...params };
    let filtered = applyListFilters(base as unknown as PgQuery, { ...categoryFilter, category: undefined }, ["shipment_number"]);
    if (params.category === "lnp_tray") {
      filtered = filtered.in("category", ["lnp_tray", "fgtray"]);
    } else if (params.category) {
      filtered = filtered.eq("category", params.category);
    }
    // Falcon: records that still need action (Pending, then On Hold)
    // sort above the finished ones -- 'pending' > 'onhold' > 'draft' >
    // 'accepted' descending -- newest first within each group. Gainesville's
    // order (newest first) is unchanged.
    let ordered0 = filtered as unknown as typeof base;
    if (params.pendingFirst) ordered0 = ordered0.order("status", { ascending: false });
    const ordered = ordered0.order("created_at", { ascending: false }).range((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE - 1);
    const { data, error, count } = await ordered;
    if (error) throw new ApiError(500, error.message);
    // 2026-09-24 -- mirror listInspections' hasActiveFilter guard: with no
    // filter active, the exact-count from the main query above already IS
    // the grand total, so calling countAll unconditionally here was one
    // extra Postgres round trip on every single Inward QC page load, not
    // just filtered ones.
    const hasActiveFilter = !!(params.search || params.status || params.category || params.date);
    const total_count = hasActiveFilter ? await countAll("inward_qc_records") : count ?? 0;
    return { items: (data || []) as QcListItem[], matched_count: count ?? 0, total_count };
  },

  createQcDraft: (category: QcManualCategory) =>
    request<QcDetail>(`/api/v1/inward-qc/draft?category=${category}`, { method: "POST" }),

  getQc: (id: string) => request<QcDetail>(`/api/v1/inward-qc/${id}`),

  updateQcBasic: (id: string, payload: Record<string, unknown>) =>
    request<QcDetail>(`/api/v1/inward-qc/${id}`, { method: "PUT", body: JSON.stringify(payload) }),

  uploadQcCoa: (id: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<QcDetail>(`/api/v1/inward-qc/${id}/coa`, { method: "POST", body: form });
  },

  deleteQcCoa: (id: string) => request<QcDetail>(`/api/v1/inward-qc/${id}/coa`, { method: "DELETE" }),

  saveFgtrayAnswers: (id: string, answers: { criteria_id: string; answer: "ok" | "not_ok" | null; remarks?: string | null }[]) =>
    request<QcDetail>(`/api/v1/inward-qc/${id}/fgtray-answers`, { method: "PUT", body: JSON.stringify(answers) }),

  saveQcAttributes: (
    id: string,
    values: { attribute_definition_id: string; value: string | null }[],
    conclusionOrSuggestions: string
  ) =>
    request<QcDetail>(
      `/api/v1/inward-qc/${id}/attributes?conclusion_or_suggestions=${encodeURIComponent(conclusionOrSuggestions)}`,
      { method: "PUT", body: JSON.stringify(values) }
    ),

  saveQcDraft: (id: string) => request<QcDetail>(`/api/v1/inward-qc/${id}/save-draft`, { method: "POST" }),

  submitQc: (id: string) => request<QcDetail>(`/api/v1/inward-qc/${id}/submit`, { method: "POST" }),

  discardQcIfBlank: (id: string) => request<void>(`/api/v1/inward-qc/${id}/if-blank`, { method: "DELETE" }),
  // See discardNewInspection -- same "Cancel on a just-created record"
  // unconditional discard, gated on can_create not can_delete.
  discardNewQc: (id: string) => request<void>(`/api/v1/inward-qc/${id}/discard-new`, { method: "DELETE" }),

  deleteQc: (id: string) => request<{ deleted: boolean }>(`/api/v1/inward-qc/${id}`, { method: "DELETE" }),

  // -- RM QR Generation --------------------------------------------------
  listRmQr: async (params: { search?: string; date?: string; sku?: string; page?: number } = {}) =>
    cachedList(listCacheKey("rm-qr", params), () =>
      sbRequestPage<QrGenerationListItem>(() => qrListQuery("rm", params) as unknown as Promise<{ data: QrGenerationListItem[] | null; error: { message: string; code?: string } | null; count: number | null }>)
    ),
  getRmQr: (id: string) => qrGetDetail("rm", id),
  generateRmQr: async (id: string, quantity?: number) => {
    const res = await request<QrGenerationDetail>(`/api/v1/rm-qr/${id}/generate`, {
      method: "POST",
      ...(quantity != null ? { body: JSON.stringify({ quantity }) } : {}),
    });
    invalidateListCache("rm-qr");
    invalidateListCache("rm-storage-pending");
    invalidateListCache("goods-receipt");
    return res;
  },
  deleteRmQr: async (id: string) => {
    const res = await request<{ ok: boolean }>(`/api/v1/rm-qr/${id}`, { method: "DELETE" });
    invalidateListCache("rm-qr");
    return res;
  },

  // -- FG QR Generation --------------------------------------------------
  listFgQr: async (params: { search?: string; date?: string; sku?: string; page?: number } = {}) =>
    cachedList(listCacheKey("fg-qr", params), () =>
      sbRequestPage<QrGenerationListItem>(() => qrListQuery("fg", params) as unknown as Promise<{ data: QrGenerationListItem[] | null; error: { message: string; code?: string } | null; count: number | null }>)
    ),
  getFgQr: (id: string) => qrGetDetail("fg", id),
  generateFgQr: async (id: string) => {
    const res = await request<QrGenerationDetail>(`/api/v1/fg-qr/${id}/generate`, { method: "POST" });
    invalidateListCache("fg-qr");
    return res;
  },
  deleteFgQr: async (id: string) => {
    const res = await request<{ ok: boolean }>(`/api/v1/fg-qr/${id}`, { method: "DELETE" });
    invalidateListCache("fg-qr");
    return res;
  },
  createFgQrFromRun: async (runId: string) => {
    const res = await request<QrGenerationDetail>(`/api/v1/fg-qr/from-production-run/${runId}`, { method: "POST" });
    invalidateListCache("fg-qr");
    return res;
  },

  // -- Production Runs (minimal, feeds FG QR Generation) ------------------
  listProductionRuns: () => listProductionRunsSb(),

  // -- RM Storage ----------------------------------------------------------
  // goodsReceiptOnly / source: "goods_receipt" -- the Factory product's RM
  // Storage only shows and accepts pallets received through Goods Receipt.
  listRmPending: (params: { search?: string; sku?: string; page?: number; goodsReceiptOnly?: boolean } = {}) =>
    cachedList(listCacheKey("rm-storage-pending", params), () => pendingPalletsQuery("rm", params)),
  listRmStorageRecords: (search = "", page = 1, goodsReceiptOnly = false) =>
    cachedList(listCacheKey("rm-storage-records", { search, page, goodsReceiptOnly }), () => storageRecordsQuery("rm", search, page, goodsReceiptOnly)),
  getRmStorageRecord: (id: string) => storageRecordDetail("rm", id),
  scanRmPallet: (payload: string, source = "") => request<Pallet>("/api/v1/rm-storage/scan-pallet", { method: "POST", body: JSON.stringify({ payload, source }) }),
  scanRmLocation: (payload: string) => request<{ id: string; display_id: string; zone: string }>("/api/v1/rm-storage/scan-location", { method: "POST", body: JSON.stringify({ payload }) }),
  confirmRmStorage: async (palletPayload: string, locationPayload: string, source = "") => {
    const res = await request<StorageRecordDetail>("/api/v1/rm-storage/confirm", { method: "POST", body: JSON.stringify({ pallet_payload: palletPayload, location_payload: locationPayload, source }) });
    invalidateListCache("rm-storage-pending");
    invalidateListCache("rm-storage-records");
    return res;
  },

  // -- FG Storage ------------------------------------------------------------
  listFgPending: (params: { search?: string; sku?: string; page?: number } = {}) =>
    cachedList(listCacheKey("fg-storage-pending", params), () => pendingPalletsQuery("fg", params)),
  listFgStorageRecords: (search = "", page = 1) =>
    cachedList(listCacheKey("fg-storage-records", { search, page }), () => storageRecordsQuery("fg", search, page)),
  getFgStorageRecord: (id: string) => storageRecordDetail("fg", id),
  scanFgPallet: (payload: string) => request<Pallet>("/api/v1/fg-storage/scan-pallet", { method: "POST", body: JSON.stringify({ payload }) }),
  scanFgLocation: (payload: string) => request<{ id: string; display_id: string; zone: string }>("/api/v1/fg-storage/scan-location", { method: "POST", body: JSON.stringify({ payload }) }),
  confirmFgStorage: async (palletPayload: string, locationPayload: string) => {
    const res = await request<StorageRecordDetail>("/api/v1/fg-storage/confirm", { method: "POST", body: JSON.stringify({ pallet_payload: palletPayload, location_payload: locationPayload }) });
    invalidateListCache("fg-storage-pending");
    invalidateListCache("fg-storage-records");
    return res;
  },

  // -- Locations (reference, shared by RM + FG storage) --------------------
  // Every location is seeded once via migration with its QR already
  // generated (no `models.Location(...)` create path exists anywhere in
  // the app), so the lazy "generate QR on first read" side effect the old
  // FastAPI route had is a permanent no-op today -- confirmed against the
  // real dev DB (all 15 rows already carry qr_public_url) -- and dropping
  // it here loses nothing.
  listLocations: () =>
    sbRequest<LocationRef[]>(() =>
      supabase
        .from("locations")
        .select("id, display_id, zone, qr_url:qr_public_url")
        .eq("is_active", true)
        .order("display_id") as unknown as Promise<{ data: LocationRef[] | null; error: { message: string; code?: string } | null }>
    ),

  // -- Machines (master data for Material Consumption) ---------------------
  // Fetched fresh on nearly every module mount (Production, Material
  // Consumption) despite being a small, rarely-changing list -- cached like
  // vendors()/skus() above, invalidated by the three mutations right below.
  machines: (includeInactive = false) =>
    cachedList(
      listCacheKey("ref:machines", { includeInactive }),
      () =>
        sbRequest<Machine[]>(() => {
          let q = supabase.from("machines").select("id, code, is_active, batch_number, machine_type, target_shots");
          if (!includeInactive) q = q.eq("is_active", true);
          return q.order("code") as unknown as Promise<{ data: Machine[] | null; error: { message: string; code?: string } | null }>;
        }),
      REFERENCE_STALE_MS
    ),
  createMachine: (code: string) =>
    sbVoid(
      () => supabase.from("machines").insert({ code, is_active: true }),
      { conflict: `"${code}" already exists.` }
    ).then(() => invalidateListCache("ref:machines")),
  updateMachine: (id: string, patch: { code?: string; is_active?: boolean; batch_number?: string | null }) =>
    sbVoid(
      () => supabase.from("machines").update(patch).eq("id", id),
      { conflict: `"${patch.code}" already exists.` }
    ).then(() => invalidateListCache("ref:machines")),
  deleteMachine: (id: string) =>
    sbVoid(
      () => supabase.from("machines").delete().eq("id", id),
      { fk: "This machine is referenced by an existing RM Requisition or Production record and cannot be deleted. Deactivate it instead." }
    ).then(() => invalidateListCache("ref:machines")),

  // -- Setup -> Locations (migration 0048). Same pattern as machines: plain
  // master-data CRUD straight to Supabase; RLS confines it to the current
  // unit and stamps new rows with it. The QR payload is the same JSON the
  // storage scanners already read ({"t":"location","id":...,"zone":...}).
  locationsAdmin: (includeInactive = false) =>
    cachedList(
      listCacheKey("ref:locations", { includeInactive }),
      () =>
        sbRequest<LocationAdmin[]>(() => {
          let q = supabase.from("locations").select("id, display_id, zone, is_active, qr_url:qr_public_url, qr_payload");
          if (!includeInactive) q = q.eq("is_active", true);
          return q.order("display_id") as unknown as Promise<{ data: LocationAdmin[] | null; error: { message: string; code?: string } | null }>;
        }),
      REFERENCE_STALE_MS
    ),
  createLocation: (displayId: string, zone: string) =>
    sbVoid(
      () => supabase.from("locations").insert({
        display_id: displayId, zone, is_active: true,
        qr_payload: JSON.stringify({ t: "location", id: displayId, zone }),
      }),
      { conflict: `"${displayId}" already exists.`, denied: "You need RM Storage edit permission to add locations." }
    ).then(() => invalidateListCache("ref:locations")),
  // Deactivating tries a real delete first, so an unused location's
  // display_id (globally unique) actually becomes reusable -- a plain
  // is_active=false never freed it. Falls back to the old soft-hide
  // only when the location has real RM/FG Storage history behind it
  // (Postgres's own FK "on delete restrict" surfaces that as 23503;
  // see migration 0063), same delete-then-409-fallback pattern already
  // used for Vendors/SKUs/Machines. Reactivating is unchanged.
  updateLocation: async (id: string, patch: { is_active?: boolean }): Promise<{ deleted: boolean }> => {
    if (patch.is_active === false) {
      const { error } = await supabase.from("locations").delete().eq("id", id);
      if (!error) {
        invalidateListCache("ref:locations");
        return { deleted: true };
      }
      if (error.code === "42501") throw new ApiError(403, "You do not have permission to do this.");
      if (error.code !== "23503") throw new ApiError(500, error.message);
      // Referenced by existing storage/pallet/pick history -- keep it,
      // just hide it, exactly like before.
    }
    await sbVoid(() => supabase.from("locations").update(patch).eq("id", id));
    invalidateListCache("ref:locations");
    return { deleted: false };
  },

  // -- Material Consumption -------------------------------------------------
  // list/detail go direct to Supabase (Phase 2); every draft/scan/finalize
  // write below stays on FastAPI, unchanged.
  listMaterialConsumption: (params: { search?: string; category?: string; date?: string; status?: string; page?: number } = {}) =>
    cachedList(listCacheKey("material-consumption", params), () => listMaterialConsumptionSb(params)),
  materialConsumptionShifts: () => request<string[]>("/api/v1/material-consumption/shifts"),
  createMaterialConsumptionDraft: async () => {
    const res = await request<MaterialConsumptionDetail>("/api/v1/material-consumption/draft", { method: "POST" });
    invalidateListCache("material-consumption");
    return res;
  },
  getMaterialConsumption: (id: string) => getMaterialConsumptionSb(id),
  updateMaterialConsumptionBasic: (id: string, patch: { shift?: string; shipment_number?: string }) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/basic`, { method: "PUT", body: JSON.stringify(patch) }),
  addMaterialConsumptionMachineEntry: (id: string, machineId?: string | null) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/machine-entries`, { method: "POST", body: JSON.stringify({ machine_id: machineId ?? null }) }),
  removeMaterialConsumptionMachineEntry: (id: string, entryId: string) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/machine-entries/${entryId}`, { method: "DELETE" }),
  setMaterialConsumptionMachineEntryMachine: (id: string, entryId: string, machineId: string | null) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/machine-entries/${entryId}`, { method: "PUT", body: JSON.stringify({ machine_id: machineId }) }),
  scanMaterialConsumptionPallet: (
    id: string, entryId: string, payload: string, clientTime?: string,
    // Section 8 -- partial pallet consumption: how much of this pallet is
    // being drawn on this scan, and whether it's now fully used up.
    // Omitting quantity keeps the pre-Section-8 default (whole pallet,
    // fully consumed) exactly.
    opts?: { quantity?: string; unit?: string; fullyConsumed?: boolean },
  ) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/machine-entries/${entryId}/scan-pallet`, {
      method: "POST",
      body: JSON.stringify({
        payload, client_time: clientTime,
        quantity: opts?.quantity || undefined, unit: opts?.unit || "Pallets",
        fully_consumed: opts?.fullyConsumed ?? true,
      }),
    }),
  scanMaterialConsumptionSecondary: (id: string, entryId: string, payload: string, category: SecondaryMaterialCategory) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/machine-entries/${entryId}/scan-secondary`, { method: "POST", body: JSON.stringify({ payload, category }) }),
  // One generic scanner (2026-09-25): previewMaterialConsumptionScan
  // resolves + validates a scan without committing it, so the UI can show
  // an OK/Cancel confirmation with what was actually scanned (pallet or
  // secondary material -- the pallet's own category decides which, the
  // operator no longer picks upfront); commitMaterialConsumptionScan is
  // the OK step, re-resolving the same payload and adding it for real.
  previewMaterialConsumptionScan: (id: string, entryId: string, payload: string) =>
    request<MaterialConsumptionScanPreview>(`/api/v1/material-consumption/${id}/machine-entries/${entryId}/scan-preview`, {
      method: "POST", body: JSON.stringify({ payload }),
    }),
  commitMaterialConsumptionScan: (id: string, entryId: string, payload: string, clientTime?: string) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/machine-entries/${entryId}/scan-commit`, {
      method: "POST", body: JSON.stringify({ payload, client_time: clientTime }),
    }),
  removeMaterialConsumptionPallet: (id: string, rowId: string) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/pallets/${rowId}`, { method: "DELETE" }),
  setMaterialConsumptionPalletQuantity: (id: string, rowId: string, quantity: string, opts?: { unit?: string; fullyConsumed?: boolean }) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/pallets/${rowId}/quantity`, {
      method: "PUT",
      body: JSON.stringify({ quantity, unit: opts?.unit, fully_consumed: opts?.fullyConsumed }),
    }),
  // 2026-09-17 -- the "unlock after save" flip: flips Fully Consumed on an
  // already-scanned pallet row WITHOUT touching Quantity/Unit, so it works
  // even after the Material Consumption record itself has been saved (see
  // material_consumption_service.update_pallet_consumption's docstring for
  // the lifecycle-reversal it does server-side). Deliberately omits
  // `quantity` from the body entirely -- sending it (even unchanged) would
  // trip the new "Quantity/Unit can only be changed while draft" guard on a
  // saved record, since the backend can't tell "unchanged" from "changed"
  // once the value is present in the payload at all.
  setMaterialConsumptionPalletFullyConsumed: (id: string, rowId: string, fullyConsumed: boolean) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/pallets/${rowId}/quantity`, {
      method: "PUT",
      body: JSON.stringify({ fully_consumed: fullyConsumed }),
    }),
  saveMaterialConsumptionDraft: (id: string) =>
    request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/save-draft`, { method: "POST" }),
  finalizeMaterialConsumption: async (id: string) => {
    const res = await request<MaterialConsumptionDetail>(`/api/v1/material-consumption/${id}/finalize`, { method: "POST" });
    invalidateListCache("material-consumption");
    invalidateListCache("production");
    invalidateListCache("ipqc");
    return res;
  },
  discardMaterialConsumptionIfBlank: async (id: string) => {
    const res = await request<void>(`/api/v1/material-consumption/${id}/if-blank`, { method: "DELETE" });
    invalidateListCache("material-consumption");
    return res;
  },
  // See discardNewInspection -- same "Cancel on a just-created record"
  // unconditional discard, gated on can_create not can_delete.
  discardNewMaterialConsumption: async (id: string) => {
    const res = await request<void>(`/api/v1/material-consumption/${id}/discard-new`, { method: "DELETE" });
    invalidateListCache("material-consumption");
    return res;
  },
  deleteMaterialConsumption: async (id: string) => {
    const res = await request<{ ok: boolean }>(`/api/v1/material-consumption/${id}`, { method: "DELETE" });
    invalidateListCache("material-consumption");
    return res;
  },

  // -- Production -------------------------------------------------------
  // List/detail reads are Supabase-direct (every record is auto-created by
  // Material Consumption's finalize()); the one editable-fields save goes
  // through FastAPI, matching the hybrid split -- reads direct, transactional
  // writes through the backend.
  listProduction: (params: { search?: string; date?: string; shift?: string; machine?: string; page?: number } = {}) =>
    cachedList(listCacheKey("production", params), () => listProductionSb(params)),
  getProduction: (id: string) => getProductionSb(id),
  // Section 15 -- PDF Export by Shipment Number. Fetches the PDF as a blob
  // (not JSON, so this bypasses the shared `request()` helper) and triggers
  // a browser download -- the endpoint itself is tolerant of incomplete
  // traceability chains, so this never throws just because a later stage
  // hasn't happened yet for this shipment.
  exportTraceabilityPdf: async (shipmentNumber: string) => {
    const authHeader = await getAuthHeader();
    // 2026-09-28 fix -- this raw fetch bypasses the shared request() helper
    // (a PDF response, not JSON), which also meant it silently skipped
    // request()'s own X-Product header. Every ProductScoped table (Customer
    // Shipment included) is filtered server-side by the current product/
    // unit (see db/product_scope.py); without this header the backend
    // falls back to its default unit, so a Factory-unit shipment's PDF
    // export from a Falcon session (or vice versa) 404'd even though
    // the record genuinely exists -- same bug fixed on downloadPackingListPdf
    // below.
    const res = await fetch(`${BASE}/api/v1/traceability/${encodeURIComponent(shipmentNumber)}/pdf`, {
      headers: {
        Authorization: authHeader,
        ...(getCurrentProduct() ? { "X-Product": getCurrentProduct() as string } : {}),
      },
      cache: "no-store",
    });
    if (!res.ok) {
      let detail = res.statusText;
      try {
        const data = await res.json();
        detail = data.detail || JSON.stringify(data);
      } catch {
        // ignore
      }
      throw new ApiError(res.status, detail);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `traceability-${shipmentNumber}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  // Blocked (409, with the reason) while an RM Consumption record, RQC
  // record or FG QR batch still depends on the run.
  deleteProductionRun: async (id: string) => {
    await request<void>(`/api/v1/production-runs/${id}`, { method: "DELETE" });
    invalidateListCache("production");
    invalidateListCache("ipqc");
  },
  saveProduction: async (id: string, payload: ProductionSavePayload) => {
    const res = await request<{ id: string; status: string }>(`/api/v1/production-runs/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    invalidateListCache("production");
    return res;
  },

  // -- IPQC -----------------------------------------------------------
  // Same split as RQC: list/detail reads Supabase-direct, the one
  // editable-fields save (Shift Incharge + Check Time blocks) through
  // FastAPI. Most records are still auto-created by Material Consumption's
  // finalize(); "+ New Record" (createIpqc) additionally allows manual
  // creation -- see ipqc_service.create_ipqc.
  listIpqc: (params: { search?: string; date?: string; shift?: string; status?: string; page?: number } = {}) =>
    cachedList(listCacheKey("ipqc", params), () => listIpqcSb(params)),
  getIpqc: (id: string) => getIpqcSb(id),
  createIpqc: async (payload: { shipment_number?: string | null; manufacturer?: string | null }) => {
    const res = await request<{ id: string; shipment_number: string | null; status: string }>("/api/v1/ipqc-records", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    invalidateListCache("ipqc");
    return res;
  },
  saveIpqc: async (id: string, payload: IpqcSavePayload) => {
    const res = await request<{ id: string; status: string }>(`/api/v1/ipqc-records/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    invalidateListCache("ipqc");
    return res;
  },

  // -- Falcon IPQC: Burst Test, Pinhole Test, attachments (migration 0090) ------
  // All through FastAPI (one call per action): the list / detail reads, the one
  // atomic save, the idempotent create (client_request_id) and the file routes.
  ipqcRunOptions: (search: string) =>
    request<IpqcRunOption[]>(`/api/v1/ipqc-tests/run-options?search=${encodeURIComponent(search)}`),
  listIpqcTests: (kind: IpqcTestKind, params: { search?: string; status?: string; machine?: string; production_run_id?: string; page?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.search) qs.set("search", params.search);
    if (params.status) qs.set("status", params.status);
    if (params.machine) qs.set("machine", params.machine);
    if (params.production_run_id) qs.set("production_run_id", params.production_run_id);
    qs.set("page", String(params.page && params.page > 0 ? params.page : 1));
    return request<{ items: IpqcTestListItem[]; matched_count: number }>(`/api/v1/ipqc-tests/${kind}-tests?${qs.toString()}`);
  },
  getBurstTest: (id: string) => request<BurstTest>(`/api/v1/ipqc-tests/burst-tests/${id}`),
  getPinholeTest: (id: string) => request<PinholeTest>(`/api/v1/ipqc-tests/pinhole-tests/${id}`),
  // Safe to call again with the SAME client_request_id (retry / double click):
  // the server returns the record it already created instead of a second one.
  createBurstTest: (payload: { client_request_id: string; production_run_id: string; machine_id?: string | null }) =>
    request<BurstTest>("/api/v1/ipqc-tests/burst-tests", { method: "POST", body: JSON.stringify(payload) }),
  createPinholeTest: (payload: { client_request_id: string; production_run_id: string; machine_id?: string | null }) =>
    request<PinholeTest>("/api/v1/ipqc-tests/pinhole-tests", { method: "POST", body: JSON.stringify(payload) }),
  saveBurstTest: (id: string, payload: BurstTestSavePayload) =>
    request<BurstTest>(`/api/v1/ipqc-tests/burst-tests/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  savePinholeTest: (id: string, payload: PinholeTestSavePayload) =>
    request<PinholeTest>(`/api/v1/ipqc-tests/pinhole-tests/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  deleteIpqcTest: (kind: IpqcTestKind, id: string) =>
    request<void>(`/api/v1/ipqc-tests/${kind}-tests/${id}`, { method: "DELETE" }),
  uploadIpqcTestAttachment: (kind: IpqcTestKind, id: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<IpqcAttachment>(`/api/v1/ipqc-tests/${kind}-tests/${id}/attachments`, { method: "POST", body: form });
  },
  deleteIpqcTestAttachment: (kind: IpqcTestKind, id: string, attachmentId: string) =>
    request<void>(`/api/v1/ipqc-tests/${kind}-tests/${id}/attachments/${attachmentId}`, { method: "DELETE" }),
  listIpqcAttachments: (recordId: string) => request<IpqcAttachment[]>(`/api/v1/ipqc-records/${recordId}/attachments`),
  uploadIpqcAttachment: (recordId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<IpqcAttachment>(`/api/v1/ipqc-records/${recordId}/attachments`, { method: "POST", body: form });
  },
  deleteIpqcAttachment: (recordId: string, attachmentId: string) =>
    request<void>(`/api/v1/ipqc-records/${recordId}/attachments/${attachmentId}`, { method: "DELETE" }),

  // -- RQC (Final Quality Control) --------------------------------------
  // Same split as IPQC: list/detail reads Supabase-direct, create + the one
  // editable-fields save (Manufacturer + defect grid + COA observations)
  // through FastAPI. Records are created manually only ("+ New Record"),
  // keyed on Shipment Number -- see rqc_service.create_rqc.
  listRqc: (params: { search?: string; status?: string; page?: number } = {}) =>
    cachedList(listCacheKey("rqc", params), () => listRqcSb(params)),
  getRqc: (id: string) => getRqcSb(id),
  // Factory Module 4 -- the combined RQC + FG QR page's own lookup of the FG
  // QR batch (if any) already auto-generated for one specific RQC activity
  // record. Not cached via cachedList/listCacheKey (it's a single-record
  // lookup keyed by RQC record id, not a filtered list), and the "fg-qr"
  // list cache is still invalidated wherever a save can create/change a
  // batch (see saveRqc below), so a stale read here is never possible.
  getFgQrForRqcRecord: (rqcRecordId: string) => getFgQrBySourceRqcRecordId(rqcRecordId),
  createRqc: async (payload: { shipment_number: string; manufacturer?: string | null }) => {
    const res = await request<{ id: string; shipment_number: string; status: string }>("/api/v1/rqc-records", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    invalidateListCache("rqc");
    return res;
  },
  saveRqc: async (id: string, payload: RqcSavePayload) => {
    const res = await request<{ id: string; status: string }>(`/api/v1/rqc-records/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    invalidateListCache("rqc");
    // A save that reaches 'approved' triggers this record's own FG QR
    // Generation server-side (get_or_create_fg_qr_for_rqc_record) -- keep
    // both the shared FG QR list cache and this page's own list in sync so
    // the newly-generated batch shows up immediately without a hard reload.
    invalidateListCache("fg-qr");
    return res;
  },
  // Blocked (409) if any approval entry already has a GENERATED FG QR
  // batch -- see rqc_service.blocked_delete_reason.
  deleteRqc: async (id: string) => {
    await request<void>(`/api/v1/rqc-records/${id}`, { method: "DELETE" });
    invalidateListCache("rqc");
  },
  // Migration 0039 -- records one incremental RQC approval activity (date +
  // operator + approved pallet count) and always creates that entry's own
  // FG QR Generation batch (idempotent -- re-posting the same entry never
  // duplicates it; a Production Run link is not required -- see
  // qr_generation_service.get_or_create_fg_qr_for_rqc_approval_entry).
  // Replaces the old "save reaches Approved -> auto-create FG QR for the
  // whole run" behavior.
  createRqcApprovalEntry: async (id: string, payload: RqcApprovalEntryPayload) => {
    const res = await request<{ id: string; fg_qr_batch_id: string | null }>(`/api/v1/rqc-records/${id}/approval-entries`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    invalidateListCache("rqc");
    invalidateListCache("fg-qr");
    return res;
  },
  // Manual retry/backfill for an entry recorded before this record had FG
  // QR Generation wired up (e.g. an unlinked record, back when that
  // blocked it) -- idempotent, same as createRqcApprovalEntry's own
  // FG QR trigger.
  generateFgQrForApprovalEntry: async (recordId: string, entryId: string) => {
    const res = await request<{ id: string; fg_qr_batch_id: string | null }>(
      `/api/v1/rqc-records/${recordId}/approval-entries/${entryId}/generate-fg-qr`,
      { method: "POST" }
    );
    invalidateListCache("rqc");
    invalidateListCache("fg-qr");
    return res;
  },

  // 2026-09-17 -- COA, decoupled from RqcRecord: one entry per shipment
  // (backend/app/api/rqc_coa.py). Find-or-create by shipment_number never
  // 409s -- opening "+ New Record"/"View/Edit" for the same shipment twice
  // just returns the one existing entry.
  createOrGetRqcCoaEntry: async (shipmentNumber: string) => {
    return request<RqcCoaEntry>("/api/v1/rqc-coa-entries", {
      method: "POST",
      body: JSON.stringify({ shipment_number: shipmentNumber }),
    });
  },
  saveRqcCoaEntry: async (id: string, coaObservations: RqcCoaObservation[]) => {
    return request<RqcCoaEntry>(`/api/v1/rqc-coa-entries/${id}`, {
      method: "PUT",
      body: JSON.stringify({ coa_observations: coaObservations }),
    });
  },
  // Used by the RQC list's COA column to show "+ New Record" vs.
  // "View/Edit" per shipment without a 404 bubbling up as an error --
  // returns null instead of throwing when none exists yet.
  getRqcCoaEntryByShipment: async (shipmentNumber: string): Promise<RqcCoaEntry | null> => {
    try {
      return await request<RqcCoaEntry>(`/api/v1/rqc-coa-entries/by-shipment/${encodeURIComponent(shipmentNumber)}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  },

  // -- Customer Shipment / Shipment Picking ------------------------------
  // List/detail reads are direct-Supabase (spec point 15); the atomic
  // create transaction, delete, and pick/undo-pick actions go through
  // FastAPI since they're privileged multi-table writes.
  listCustomerShipments: (params: { search?: string; date?: string; page?: number } = {}) =>
    cachedList(listCacheKey("customer-shipment", params), () => listCustomerShipmentsSb(params)),
  getCustomerShipment: (id: string) => getCustomerShipmentSb(id),
  peekNextContainerNumber: () => peekNextContainerNumber(),
  createCustomerShipment: async (payload: CustomerShipmentCreatePayload) => {
    const res = await request<CustomerShipmentCreateResult>("/api/v1/customer-shipments", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    invalidateListCache("customer-shipment");
    // Every Customer Shipment save fans out new Shipment Picking requests
    // (see customer_shipment_service.create_customer_shipment) -- invalidate
    // its list cache too so they show up without a hard refresh. Also
    // invalidate the combined Factory "goods-outward" list/detail cache
    // (Module 6), which reads the exact same tables through its own key.
    invalidateListCache("shipment-picking");
    invalidateListCache("goods-outward");
    return res;
  },
  // 2026-09-24 -- Goods Outward Edit. Same atomic-transaction shape as
  // createCustomerShipment; blocked (409) if the edit would touch a line
  // item that already has real FG pallets picked against it (see
  // customer_shipment_service.blocked_line_item_edit_reason).
  updateCustomerShipment: async (id: string, payload: CustomerShipmentUpdatePayload) => {
    const res = await request<CustomerShipmentCreateResult>(`/api/v1/customer-shipments/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    invalidateListCache("customer-shipment");
    invalidateListCache("shipment-picking");
    invalidateListCache("goods-outward");
    return res;
  },
  deleteCustomerShipment: async (id: string) => {
    await request<void>(`/api/v1/customer-shipments/${id}`, { method: "DELETE" });
    invalidateListCache("customer-shipment");
    invalidateListCache("goods-outward");
  },

  listShipmentPicking: (params: { search?: string; status?: string; page?: number } = {}) =>
    cachedList(listCacheKey("shipment-picking", params), () => listShipmentPickingSb(params)),
  getShipmentPicking: (id: string) => getShipmentPickingSb(id),
  pickPallet: async (requestId: string, payload: string) => {
    const res = await request<{ request_id: string; status: string; pallet_display_id: string; pallets_picked: number; pallets_required: number }>(
      `/api/v1/shipment-picking/${requestId}/pick`,
      { method: "POST", body: JSON.stringify({ payload }) }
    );
    invalidateListCache("shipment-picking");
    invalidateListCache("goods-outward");
    return res;
  },
  removePick: async (requestId: string, pickId: string) => {
    await request<void>(`/api/v1/shipment-picking/${requestId}/picks/${pickId}`, { method: "DELETE" });
    invalidateListCache("shipment-picking");
    invalidateListCache("goods-outward");
  },

  // -- Factory OS Module 6 -- Goods Outward (Customer Shipment + Shipment
  // Picking combined) -- reads only; every write above (createCustomerShipment,
  // deleteCustomerShipment, pickPallet, removePick) is reused unchanged.
  listGoodsOutward: (params: { search?: string; date?: string; page?: number } = {}) =>
    cachedList(listCacheKey("goods-outward", params), () => listGoodsOutwardSb(params)),
  getGoodsOutward: (id: string) => getGoodsOutwardSb(id),
  // Read-only convenience lookup so the combined scan box can route a scan
  // to the correct line item's picking request before calling pickPallet
  // (the real, authoritative validation). Never a substitute for it.
  previewScannedFgPallet: (raw: string) => previewScannedFgPallet(raw),

  // 2026-09-25 -- "Print Packing List". getPackingListData loads the
  // current defaults (SKU packaging specs + Customer address) the form
  // pre-fills from; savePackingList persists the operator's edits (so a
  // later reprint needs no re-entry) via FastAPI; downloadPackingListPdf
  // then renders Cirkla's exact Packing List document off whatever was
  // just saved -- same blob/anchor-download pattern as
  // exportTraceabilityPdf above, since this is a PDF response, not JSON.
  getPackingListData: (shipmentId: string) => getPackingListDataSb(shipmentId),
  // Goods Outward status (migration 0130): Pending / Pickup in Process / Container Loaded follow the pallet scans by themselves;
  // this sets the manual ones (Out for Delivery, Delivered) and steps back from them.
  setGoodsOutwardStatus: async (shipmentId: string, status: "pickup_complete" | "out_for_delivery" | "delivered") => {
    invalidateListCache("goods-outward");
    return request<{ id: string; status: string }>(`/api/v1/customer-shipments/${shipmentId}/status`, {
      method: "PUT",
      body: JSON.stringify({ status }),
    });
  },
  // Sales orders on a Goods Outward record (migration 0141): one packing list can cover several, and one sales order can be spread
  // over several records. The sales_order_summary view gives ordered / on-records / remaining trays per order.
  listSalesOrdersForCustomer: async (customer: string): Promise<SalesOrderSummary[]> => {
    const { data, error } = await supabase
      .from("sales_order_summary")
      .select("id,sales_order_number,customer,customer_po,po_date,ordered_trays,on_shipments_trays,shipment_count,shipment_numbers")
      .ilike("customer", customer.replace(/[%_]/g, "\\$&"))
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw new ApiError(500, error.message);
    return ((data || []) as unknown as Omit<SalesOrderSummary, "remaining_trays">[]).map((r) => ({
      ...r, remaining_trays: Math.max((r.ordered_trays || 0) - (r.on_shipments_trays || 0), 0),
    }));
  },
  addSalesOrderToGoodsOutward: async (shipmentId: string, salesOrderId: string) => {
    invalidateListCache("goods-outward");
    return request<{ moved_lines: number; new_lines: number; records_removed: number }>(`/api/v1/customer-shipments/${shipmentId}/sales-orders`, {
      method: "POST", body: JSON.stringify({ sales_order_id: salesOrderId }),
    });
  },
  removeSalesOrderFromGoodsOutward: async (shipmentId: string, salesOrderId: string) => {
    invalidateListCache("goods-outward");
    await request<void>(`/api/v1/customer-shipments/${shipmentId}/sales-orders/${salesOrderId}`, { method: "DELETE" });
  },
  createSalesOrder: async (payload: { customer: string; sales_order_number: string; customer_po?: string | null; po_date?: string | null; lines: { sku_code_id: string; ordered_trays: number }[] }) =>
    request<{ id: string; sales_order_number: string; customer: string }>(`/api/v1/sales-orders`, { method: "POST", body: JSON.stringify(payload) }),
  createGoodsOutwardForRemaining: async (salesOrderId: string, shipmentNumber?: string) => {
    invalidateListCache("goods-outward");
    return request<{ id: string; shipment_number: string; container_number: string }>(`/api/v1/sales-orders/${salesOrderId}/new-shipment`, {
      method: "POST", body: JSON.stringify({ shipment_number: shipmentNumber?.trim() || null }),
    });
  },
  savePackingList: async (shipmentId: string, payload: PackingListSavePayload) => {
    await request<void>(`/api/v1/customer-shipments/${shipmentId}/packing-list`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  },
  // "View": renders the packing list from the values currently in the form, WITHOUT saving them (POST .../packing-list-preview
  // rolls its transaction back). Returns a blob URL the caller opens in a tab.
  previewPackingListPdf: async (shipmentId: string, payload: PackingListSavePayload): Promise<string> => {
    const authHeader = await getAuthHeader();
    const res = await fetch(`${BASE}/api/v1/customer-shipments/${shipmentId}/packing-list-preview`, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
        ...(getCurrentProduct() ? { "X-Product": getCurrentProduct() as string } : {}),
      },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
    if (!res.ok) {
      let detail = res.statusText;
      try { const d = await res.json(); detail = d.detail || JSON.stringify(d); } catch { /* ignore */ }
      throw new ApiError(res.status, detail);
    }
    return URL.createObjectURL(await res.blob());
  },
  downloadPackingListPdf: async (shipmentId: string, shipmentNumber: string) => {
    const authHeader = await getAuthHeader();
    // 2026-09-28 fix -- this raw fetch was missing the X-Product header
    // every other authenticated call sends (see request()'s own comment
    // above and exportTraceabilityPdf's, the same bug fixed there). Without
    // it the backend scoped this query to the wrong unit and returned
    // "Customer Shipment not found" for a shipment that genuinely exists --
    // reported directly via a screenshot of that exact error.
    const res = await fetch(`${BASE}/api/v1/customer-shipments/${shipmentId}/packing-list-pdf`, {
      headers: {
        Authorization: authHeader,
        ...(getCurrentProduct() ? { "X-Product": getCurrentProduct() as string } : {}),
      },
      cache: "no-store",
    });
    if (!res.ok) {
      let detail = res.statusText;
      try {
        const data = await res.json();
        detail = data.detail || JSON.stringify(data);
      } catch {
        // ignore
      }
      throw new ApiError(res.status, detail);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `Packing_List_${shipmentNumber}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  // -- Outward Vehicle Inspection ------------------------------------------
  // Auto-created from Customer Shipment -- no create call here. List/detail
  // are direct-Supabase; save/delete go through FastAPI.
  listOvi: (params: { search?: string; status?: string; date?: string; page?: number } = {}) =>
    cachedList(listCacheKey("ovi", params), () => listOviSb(params)),
  getOvi: (id: string) => getOviSb(id),
  saveOvi: async (id: string, payload: OviSavePayload) => {
    const res = await request<{ id: string; status: string }>(`/api/v1/outward-vehicle-inspections/${id}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    invalidateListCache("ovi");
    return res;
  },
  deleteOvi: async (id: string) => {
    await request<void>(`/api/v1/outward-vehicle-inspections/${id}`, { method: "DELETE" });
    invalidateListCache("ovi");
  },

  // Loading-process photos -- same FastAPI-owned upload/replace/delete
  // pattern as Inward Vehicle Inspection's images (storage adapter, no
  // OCR here). Each endpoint returns the record's full current image list.
  uploadOviImage: (id: string, imageType: OviImageType, file: File) => {
    const form = new FormData();
    form.append("image_type", imageType);
    form.append("file", file);
    return request<OviImage[]>(`/api/v1/outward-vehicle-inspections/${id}/images`, {
      method: "POST",
      body: form,
    });
  },
  replaceOviImage: (id: string, imageId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<OviImage[]>(`/api/v1/outward-vehicle-inspections/${id}/images/${imageId}`, {
      method: "PUT",
      body: form,
    });
  },
  deleteOviImage: (id: string, imageId: string) =>
    request<OviImage[]>(`/api/v1/outward-vehicle-inspections/${id}/images/${imageId}`, { method: "DELETE" }),

  // -- Machine Downtime -----------------------------------------------------
  // Fully independent, full CRUD direct-Supabase (RLS-gated) -- no FastAPI.
  listMachineDowntime: (params: { search?: string; date?: string; machine?: string; shift?: string; page?: number } = {}) =>
    cachedList(listCacheKey("machine-downtime", params), () => listMachineDowntimeSb(params)),
  getMachineDowntime: (id: string) => getMachineDowntimeSb(id),
  createMachineDowntime: async (payload: MachineDowntimeSavePayload) => {
    const res = await sbRequest<RawMdRecord>(() =>
      supabase
        .from("machine_downtime_records")
        .insert({
          machine_id: payload.machine_id, machine_snapshot: payload.machine,
          shift: payload.shift, start_time: payload.start_time, end_time: payload.end_time,
          duration_minutes: payload.duration_minutes, reason: payload.reason, status: payload.status,
        })
        .select(MD_SELECT)
        .single() as unknown as Promise<{ data: RawMdRecord | null; error: { message: string; code?: string } | null }>,
      { denied: "Only Admins can create Machine Downtime records." }
    ).then(flattenMd);
    invalidateListCache("machine-downtime");
    return res;
  },
  updateMachineDowntime: async (id: string, payload: MachineDowntimeSavePayload) => {
    const res = await sbRequest<RawMdRecord>(() =>
      supabase
        .from("machine_downtime_records")
        .update({
          machine_id: payload.machine_id, machine_snapshot: payload.machine,
          shift: payload.shift, start_time: payload.start_time, end_time: payload.end_time,
          duration_minutes: payload.duration_minutes, reason: payload.reason, status: payload.status,
        })
        .eq("id", id)
        .select(MD_SELECT)
        .single() as unknown as Promise<{ data: RawMdRecord | null; error: { message: string; code?: string } | null }>
    ).then(flattenMd);
    invalidateListCache("machine-downtime");
    return res;
  },
  deleteMachineDowntime: async (id: string) => {
    await sbRequest<null>(() =>
      supabase.from("machine_downtime_records").delete().eq("id", id) as unknown as Promise<{ data: null; error: { message: string; code?: string } | null }>,
      { denied: "Only Admins can delete Machine Downtime records." }
    );
    invalidateListCache("machine-downtime");
  },

  // -- Hold & Release --------------------------------------------------
  // Attached to a 'hold'-status record in any of the five gated modules.
  // Full CRUD direct-Supabase (RLS-gated on the row's own module column) --
  // no FastAPI. getOrCreateHoldRelease is the idempotent find-or-create
  // called the moment a Hold record's detail view is opened.
  getOrCreateHoldRelease: (module: HoldReleaseModule, recordId: string) => getOrCreateHoldReleaseSb(module, recordId),
  saveHoldRelease: (id: string, payload: HoldReleaseSavePayload) => saveHoldReleaseSb(id, payload),

  // -- Factory OS Module 1: Goods Receipt ----------------------------------
  // 100% Supabase: reads are Supabase-direct, and save / inward / delete /
  // generate-pallets are atomic Postgres functions (supabase.rpc,
  // migrations 0045/0046). Save and inward return the fresh
  // GoodsReceiptDetail, so the panel updates from the response.
  listGoodsReceipts: (params: { search?: string; status?: string; date?: string; page?: number } = {}) =>
    listGoodsReceiptsSb(params),
  getGoodsReceipt: (id: string) => getGoodsReceiptSb(id),
  createGoodsReceipt: async (payload: GoodsReceiptSavePayload) => {
    const res = await goodsReceiptRpc("goods_receipt_save", { _id: null, _payload: payload });
    invalidateListCache("goods-receipt");
    return res;
  },
  updateGoodsReceipt: async (id: string, payload: GoodsReceiptSavePayload) => {
    const res = await goodsReceiptRpc("goods_receipt_save", { _id: id, _payload: payload });
    invalidateListCache("goods-receipt");
    return res;
  },
  // A short container's later delivery (optional): adds to its totals and
  // grows its one RM QR batch; the new pallets' QRs are generated next.
  inwardRemainingGoodsReceiptEntry: async (entryId: string, payload: { received_quantity?: number; unit?: import("./types").QuantityUnit; pallet_count?: number; qr_quantity?: number }) => {
    const res = await goodsReceiptRpc("goods_receipt_inward_remaining", { _entry_id: entryId, _payload: payload });
    invalidateListCache("goods-receipt");
    return res;
  },
  // Migration 0099 -- saves a Soaker Pad's No. of Pcs/Box and No. of Boxes/Pallet; called right before its inward.
  setGoodsReceiptPadPacking: async (entryId: string, pcsPerBox: number, boxesPerPallet: number) => {
    await sbRequest<null>(() =>
      supabase.rpc("goods_receipt_set_pad_packing", { _entry_id: entryId, _pcs_per_box: pcsPerBox, _boxes_per_pallet: boxesPerPallet }) as unknown as Promise<{ data: null; error: { message: string; code?: string } | null }>
    );
  },
  inwardGoodsReceiptEntry: async (_id: string, entryId: string, payload: GoodsReceiptInwardPayload) => {
    const res = await goodsReceiptRpc("goods_receipt_inward", { _entry_id: entryId, _payload: payload });
    invalidateListCache("goods-receipt");
    return res;
  },
  // Falcon: one Batch Number per received pallet, saved in one RPC
  // (migration 0082). Creates the entry's Pending Inward QC on first save.
  getGoodsReceiptBatchNumbers: async (entryId: string): Promise<string[]> => {
    const rows = await sbRequest<{ pallet_index: number; batch_number: string }[]>(() =>
      supabase.from("goods_receipt_pallet_batches").select("pallet_index,batch_number").eq("goods_receipt_entry_id", entryId).order("pallet_index") as unknown as Promise<{ data: { pallet_index: number; batch_number: string }[] | null; error: { message: string; code?: string } | null }>
    );
    return (rows || []).map((r) => r.batch_number);
  },
  saveGoodsReceiptBatchNumbers: async (entryId: string, batchNumbers: string[]) => {
    const res = await goodsReceiptRpc("goods_receipt_save_batch_numbers", { _entry_id: entryId, _payload: { batch_numbers: batchNumbers } });
    invalidateListCache("goods-receipt");
    invalidateListCache("inward-qc");
    return res;
  },
  // One Postgres function inserts the batch + every pallet in a single
  // transaction (no image uploads -- the browser draws each QR from
  // qr_payload), then one read returns the batch with its pallets.
  generateGoodsReceiptEntryQr: async (_id: string, entryId: string) => {
    const batchId = await sbRequest<string>(() =>
      supabase.rpc("goods_receipt_generate_pallets", { _entry_id: entryId }) as unknown as Promise<{ data: string | null; error: { message: string; code?: string } | null }>
    );
    const res = await qrGetDetail("rm", batchId);
    invalidateListCache("goods-receipt");
    invalidateListCache("rm-storage-pending");
    invalidateListCache("rm-qr");
    return res;
  },
  // COA upload for Polybag/Soaker Pad/CFB Goods Receipt entries (2026-09-30,
  // migration 0080) -- a real file (PDF/Word/image), so this goes through
  // FastAPI rather than Supabase-direct, same as Inward QC's own COA
  // (uploadQcCoa above). Written straight onto the goods_receipt_entries
  // row, independent of the inward RPCs -- it can be uploaded any time
  // before Generate QRs, not only during the Inward wizard.
  uploadGoodsReceiptCoa: (entryId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<{ coa_storage_path: string; coa_filename: string; coa_url: string }>(
      `/api/v1/goods-receipt-entries/${entryId}/coa`, { method: "POST", body: form }
    );
  },
  deleteGoodsReceiptCoa: (entryId: string) =>
    request<void>(`/api/v1/goods-receipt-entries/${entryId}/coa`, { method: "DELETE" }),
  deleteGoodsReceipt: async (id: string) => {
    await sbRequest<null>(() =>
      supabase.rpc("goods_receipt_delete", { _id: id }) as unknown as Promise<{ data: null; error: { message: string; code?: string } | null }>
    );
    invalidateListCache("goods-receipt");
  },

  // -- Shift Record (migration 0103), Factory only. Reads are Supabase-direct
  // (RLS); every write is one Postgres function (scan check / save / delete).
  listShiftRecords: (params: { search?: string; date?: string; page?: number } = {}) =>
    cachedList(listCacheKey("shift-record", { search: params.search, date: params.date, page: params.page }), () => listShiftRecordsSb(params)),
  listShiftRecordRows: (params: { search?: string; date?: string; page?: number } = {}) =>
    cachedList(listCacheKey("shift-record", { rows: 1, search: params.search, date: params.date, page: params.page }), () => listShiftRecordRowsSb(params)),
  getShiftRecordGroup: (date: string, shift: string) => getShiftRecordGroupSb(date, shift),
  getShiftRecord: (id: string) => getShiftRecordSb(id),
  previewShiftRecordScan: (scan: string, skuCodeId: string | null, recordId?: string | null) =>
    sbRequest<ShiftRecordScanPreview>(() =>
      supabase.rpc("shift_record_scan_preview", recordId ? { _scan: scan, _sku_code_id: skuCodeId, _record_id: recordId } : { _scan: scan, _sku_code_id: skuCodeId }) as unknown as Promise<{ data: ShiftRecordScanPreview | null; error: { message: string; code?: string } | null }>,
      { denied: "You do not have permission to use Shift Record." }
    ),
  // Total Pcs per Pallet of an FG tray SKU version (Production's own value) -- drives the live pallet calculation.
  getShiftRecordPcsPerPallet: async (skuVersionId: string): Promise<number | null> => {
    const row = await sbRequest<{ prod_total_pcs_per_pallet: number | null }>(() =>
      supabase.from("sku_versions").select("prod_total_pcs_per_pallet").eq("id", skuVersionId).maybeSingle() as unknown as Promise<{ data: { prod_total_pcs_per_pallet: number | null } | null; error: { message: string; code?: string } | null }>
    );
    return row?.prod_total_pcs_per_pallet ?? null;
  },
  // Same, from just a chosen tray SKU (before any pallet is scanned): the first version that has it set.
  getSkuPcsPerPallet: async (skuCodeId: string): Promise<number | null> => {
    const rows = await sbRequest<{ prod_total_pcs_per_pallet: number | null }[]>(() =>
      supabase.from("sku_versions").select("prod_total_pcs_per_pallet").eq("sku_code_id", skuCodeId).not("prod_total_pcs_per_pallet", "is", null).limit(1) as unknown as Promise<{ data: { prod_total_pcs_per_pallet: number | null }[] | null; error: { message: string; code?: string } | null }>
    );
    return rows?.[0]?.prod_total_pcs_per_pallet ?? null;
  },
  saveShiftRecord: async (payload: ShiftRecordSavePayload) => {
    const res = await sbRequest<{ id: string; display_id: string; fg_pallets: { id: string; display_id: string; trays: number }[]; qr_generation_id: string | null }>(() =>
      supabase.rpc("shift_record_save", { _payload: payload }) as unknown as Promise<{ data: { id: string; display_id: string; fg_pallets: { id: string; display_id: string; trays: number }[]; qr_generation_id: string | null } | null; error: { message: string; code?: string } | null }>,
      { denied: "You do not have permission to create Shift Records." }
    );
    invalidateListCache("shift-record");
    invalidateListCache("inventory");
    invalidateListCache("rm-storage");
    invalidateListCache("fg-storage");
    return res;
  },
  // One form with several machine sections: one linked record per section, all or nothing (migration 0139).
  saveShiftRecordMulti: async (payload: ShiftRecordMultiPayload) => {
    const res = await sbRequest<ShiftRecordMultiResult>(() =>
      supabase.rpc("shift_record_save_multi", { _payload: payload }) as unknown as Promise<{ data: ShiftRecordMultiResult | null; error: { message: string; code?: string } | null }>,
      { denied: "You do not have permission to create Shift Records." }
    );
    invalidateListCache("shift-record");
    invalidateListCache("inventory");
    invalidateListCache("rm-storage");
    invalidateListCache("fg-storage");
    return res;
  },
  // Edit: reverses the old record and saves the new one under the same SR number (migration 0111).
  updateShiftRecord: async (id: string, payload: ShiftRecordSavePayload) => {
    const res = await sbRequest<{ id: string; display_id: string }>(() =>
      supabase.rpc("shift_record_update", { _id: id, _payload: payload }) as unknown as Promise<{ data: { id: string; display_id: string } | null; error: { message: string; code?: string } | null }>,
      { denied: "You do not have permission to edit Shift Records." }
    );
    invalidateListCache("shift-record");
    invalidateListCache("inventory");
    invalidateListCache("rm-storage");
    invalidateListCache("fg-storage");
    return res;
  },
  // Loose trays of an FG SKU left by earlier generated records that no later record has taken yet.
  getShiftRecordCarryIn: async (fgSkuCodeId: string, excludeId?: string): Promise<number> => {
    let q = supabase.from("shift_records").select("id, loose_trays").eq("fg_sku_code_id", fgSkuCodeId).not("fg_generated_at", "is", null).gt("loose_trays", 0).is("loose_carried_to", null);
    if (excludeId) q = q.neq("id", excludeId);
    const rows = await sbRequest<{ id: string; loose_trays: number }[]>(() =>
      q as unknown as Promise<{ data: { id: string; loose_trays: number }[] | null; error: { message: string; code?: string } | null }>
    );
    return (rows || []).reduce((n, r) => n + r.loose_trays, 0);
  },
  // Cumulative Hold for an FG tray SKU: the sum of Hold Trays over its Shift Records, less what Cumulative Hold records already released.
  getShiftRecordCumHold: async (fgSkuCodeId: string, excludeId?: string): Promise<number> => {
    let q = supabase.from("shift_records").select("id, hold_trays, cum_hold_fg_trays, cum_hold_scrap_trays").eq("fg_sku_code_id", fgSkuCodeId);
    if (excludeId) q = q.neq("id", excludeId);
    type Row = { id: string; hold_trays: number | null; cum_hold_fg_trays: number | null; cum_hold_scrap_trays: number | null };
    const rows = await sbRequest<Row[]>(() => q as unknown as Promise<{ data: Row[] | null; error: { message: string; code?: string } | null }>);
    return (rows || []).reduce((n, r) => n + (r.hold_trays ?? 0) - (r.cum_hold_fg_trays ?? 0) - (r.cum_hold_scrap_trays ?? 0), 0);
  },
  // The end of a record: makes the FG pallets / QRs (loose trays from earlier shifts are added in).
  generateShiftRecordFg: async (id: string) => {
    const res = await sbRequest<{ id: string; fg_pallets: { id: string; display_id: string; trays: number }[]; carried_in: number; loose_trays: number }>(() =>
      supabase.rpc("shift_record_generate_fg", { _id: id }) as unknown as Promise<{ data: { id: string; fg_pallets: { id: string; display_id: string; trays: number }[]; carried_in: number; loose_trays: number } | null; error: { message: string; code?: string } | null }>,
      { denied: "You do not have permission to generate FG QRs." }
    );
    invalidateListCache("shift-record");
    invalidateListCache("fg-storage");
    return res;
  },
  // Goods Outward (Factory): FG pallets still available to promise, per SKU (migration 0113's factory_fg_available).
  // excludeShipmentId = the record being edited, so its own earlier request is not counted against itself.
  fgAvailability: async (excludeShipmentId?: string): Promise<Record<string, number>> => {
    type Row = { sku_code_id: string; available: number };
    const rows = await sbRequest<Row[]>(() =>
      supabase.rpc("factory_fg_available", excludeShipmentId ? { _exclude_shipment: excludeShipmentId } : {}) as unknown as Promise<{ data: Row[] | null; error: { message: string; code?: string } | null }>
    );
    return Object.fromEntries((rows || []).map((r) => [r.sku_code_id, r.available]));
  },
  // Factory Inventory -- the FG section: finished goods from Shift Records per FG SKU (migration 0124).
  getFgInventory: async (): Promise<FgInventoryRow[]> =>
    (await sbRequest<FgInventoryRow[]>(() =>
      supabase.rpc("factory_fg_inventory") as unknown as Promise<{ data: FgInventoryRow[] | null; error: { message: string; code?: string } | null }>,
      { denied: "You do not have permission to view Inventory." }
    )) || [],
  deleteShiftRecord: async (id: string) => {
    await sbRequest<null>(() =>
      supabase.rpc("shift_record_delete", { _id: id }) as unknown as Promise<{ data: null; error: { message: string; code?: string } | null }>,
      { denied: "You do not have permission to delete Shift Records." }
    );
    invalidateListCache("shift-record");
    invalidateListCache("inventory");
    invalidateListCache("rm-storage");
    invalidateListCache("fg-storage");
  },

  // -- Inventory (2026-09-28) -- SKU-centric raw-material stock, backed by
  // FastAPI (migration 0059's inventory_items/inventory_sources), not
  // direct Supabase -- quantity is aggregated at the database/query level
  // (see inventory_service.list_inventory), so the dashboard is one fast
  // request rather than every PO/vendor/inward row fetched up front.
  listInventory: (search = "", page = 1, pageSize = 50) =>
    cachedList(listCacheKey("inventory", { search, page, pageSize }), () =>
      request<InventoryListResponse>(
        `/api/v1/inventory?search=${encodeURIComponent(search)}&page=${page}&page_size=${pageSize}`
      )
    ),
  getInventoryItem: (id: string) => request<InventoryDetail>(`/api/v1/inventory/${id}`),
  createInventoryItem: async (payload: {
    sku_code_id: string; uom?: string; compatible_tray_sku_code_ids?: string[];
    initial_quantity?: number | null; vendor_id?: string | null; vendor_name?: string | null; supplier_country?: string | null; note?: string | null;
  }) => {
    const res = await request<InventoryDetail>("/api/v1/inventory", { method: "POST", body: JSON.stringify(payload) });
    invalidateListCache("inventory");
    return res;
  },
  updateInventoryItem: async (id: string, patch: { uom?: string; compatible_tray_sku_code_ids?: string[] }) => {
    const res = await request<InventoryDetail>(`/api/v1/inventory/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
    invalidateListCache("inventory");
    return res;
  },
  // Update Stock: set several SKUs' stock to the counts entered (adds or lowers to match).
  updateInventoryStock: async (entries: { item_id: string; quantity: number }[]) => {
    const res = await request<{ changed: number }>("/api/v1/inventory/update-stock", { method: "POST", body: JSON.stringify({ entries }) });
    invalidateListCache("inventory");
    return res;
  },
  addInventorySource: async (id: string, payload: {
    quantity: number; vendor_id?: string | null; vendor_name?: string | null; supplier_country?: string | null; unit?: string | null; note?: string | null;
  }) => {
    const res = await request<InventoryDetail>(`/api/v1/inventory/${id}/sources`, { method: "POST", body: JSON.stringify(payload) });
    invalidateListCache("inventory");
    return res;
  },

};
