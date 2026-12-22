import uuid
from datetime import date as date_type, datetime
from decimal import Decimal
from typing import Literal, Optional, Union

from pydantic import BaseModel, ConfigDict


class SkuVersionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    version: str
    is_active: bool = True


class SkuCodeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    code: str
    category: str
    is_active: bool = True
    versions: list[SkuVersionOut] = []


class SkuCodeIn(BaseModel):
    category: str
    code: str


class SkuCodeUpdateIn(BaseModel):
    code: Optional[str] = None
    is_active: Optional[bool] = None


class SkuVersionIn(BaseModel):
    version: str


class SkuVersionUpdateIn(BaseModel):
    version: Optional[str] = None
    is_active: Optional[bool] = None


class VendorOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    category: str
    name: str
    country: Optional[str] = None
    is_active: bool


class VendorIn(BaseModel):
    category: str
    name: str
    country: str


class VendorUpdateIn(BaseModel):
    name: Optional[str] = None
    country: Optional[str] = None
    is_active: Optional[bool] = None


# 2026-09-24 -- Customer master data for Goods Outward (see models.Customer).
class CustomerOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    name: str
    is_active: bool
    address: Optional[str] = None


class CustomerIn(BaseModel):
    name: str
    address: Optional[str] = None


class CustomerUpdateIn(BaseModel):
    name: Optional[str] = None
    is_active: Optional[bool] = None
    address: Optional[str] = None


class ChecklistItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    label: str
    sort_order: int
    affects_status: bool = True


class LineItemIn(BaseModel):
    sku_code_id: Optional[uuid.UUID] = None
    sku_version_id: Optional[uuid.UUID] = None
    quantity: Decimal = Decimal("0")
    # "Pallets" | "Kgs" | "Units" -- migration 0031.
    unit: str = "Pallets"


class LineItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    sku_code_id: Optional[uuid.UUID]
    sku_version_id: Optional[uuid.UUID]
    quantity: Decimal
    unit: str = "Pallets"
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None


class ImageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    image_type: str
    public_url: Optional[str]
    ocr_extracted_value: Optional[str]
    ocr_confidence: Optional[Decimal]
    ocr_status: Optional[str]
    sort_order: int


class OviImageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    image_type: str
    public_url: Optional[str]
    sort_order: int


class ChecklistAnswerOut(BaseModel):
    checklist_item_id: uuid.UUID
    label: str
    answer: Optional[str]
    # Section 11 -- "Vehicle arrived within scheduled time window" is
    # informational only (affects_status=False, migration 0022). Carried
    # through to the frontend so its own "will be set to Hold/Approved"
    # status-preview banner (ChecklistStep.tsx) can exclude it exactly like
    # compute_status() already does server-side -- a NOT OK answer there
    # must never imply Hold, even in the preview.
    affects_status: bool = True


class InspectionListItemOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    invoice_number: Optional[str]
    container_number: Optional[str]
    status: str
    category: str
    created_at: str


class InspectionBasicUpdate(BaseModel):
    category: Optional[str] = None
    shipment_number: Optional[str] = None
    truck_number: Optional[str] = None
    container_number: Optional[str] = None
    vendor_name: Optional[str] = None
    invoice_number: Optional[str] = None
    transporter_name: Optional[str] = None
    seal_number: Optional[str] = None
    remarks: Optional[str] = None
    inspection_passed_quantity: Optional[str] = None
    trays_per_pallet: Optional[Decimal] = None
    trays_per_container: Optional[Decimal] = None
    line_items: Optional[list[LineItemIn]] = None


class ChecklistSubmitIn(BaseModel):
    answers: dict[str, str]  # checklist_item_id (str) -> "ok" | "not_ok"


class InspectionDetailOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    is_auto_shipment_number: bool
    category: str
    truck_number: Optional[str]
    container_number: Optional[str]
    vendor_name: Optional[str]
    invoice_number: Optional[str]
    transporter_name: Optional[str]
    seal_number: Optional[str]
    trays_per_pallet: Optional[Decimal] = None
    trays_per_container: Optional[Decimal] = None
    total_quantity: Optional[Decimal]
    inspection_passed_quantity: Optional[str]
    remarks: Optional[str]
    status: str
    created_at: str
    updated_at: str
    line_items: list[LineItemOut]
    images: list[ImageOut]
    checklist_answers: list[ChecklistAnswerOut]
    linked_qc_id: Optional[uuid.UUID] = None
    linked_qc_shipment_number: Optional[str] = None
    # Migration 0066 -- set only for an inspection opened from Factory's own
    # Goods Receipt "Inward" action.
    source_goods_receipt_entry_id: Optional[uuid.UUID] = None


# ---------------------------------------------------------------------------
# Inward QC
# ---------------------------------------------------------------------------

class QcAttributeDefinitionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    category: str
    label: str
    field_type: str
    options_json: Optional[list[str]] = None
    is_required: bool
    sort_order: int
    description: Optional[str] = None
    tolerance: Optional[str] = None
    defect_type: Optional[str] = None
    inspection_method: Optional[str] = None
    acceptable_limit: Optional[str] = None
    section: str = "attribute"
    lot_role: Optional[str] = None
    auto_source: Optional[str] = None


class QcFgtrayCriterionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    label: str
    sort_order: int


class QcSamplingPlanTierOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    category: str
    qty_label: str
    min_qty: Decimal
    max_qty: Optional[Decimal]
    sample_size: int
    upper_limit: Optional[int]
    note: Optional[str]


class QcMetaOut(BaseModel):
    manual_categories: list[str]
    attribute_definitions: dict[str, list[QcAttributeDefinitionOut]]
    fgtray_criteria: list[QcFgtrayCriterionOut]
    sampling_plan_tiers: list[QcSamplingPlanTierOut]
    quantity_labels: dict[str, str]
    conclusion_labels: dict[str, str]
    count_labels: dict[str, str]


class QcListItemOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    category: str
    coa_filename: Optional[str]
    status: str
    created_at: str


class QcAttributeValueIn(BaseModel):
    attribute_definition_id: uuid.UUID
    value: Optional[str] = None


class QcAttributeValueOut(BaseModel):
    attribute_definition_id: uuid.UUID
    label: str
    field_type: str
    options_json: Optional[list[str]] = None
    is_required: bool
    value: Optional[str]
    description: Optional[str] = None
    tolerance: Optional[str] = None
    defect_type: Optional[str] = None
    inspection_method: Optional[str] = None
    acceptable_limit: Optional[str] = None
    section: str = "attribute"
    lot_role: Optional[str] = None
    auto_source: Optional[str] = None


class QcFgtrayAnswerIn(BaseModel):
    criteria_id: uuid.UUID
    answer: Optional[str] = None
    remarks: Optional[str] = None


class QcFgtrayAnswerOut(BaseModel):
    criteria_id: uuid.UUID
    label: str
    answer: Optional[str]
    remarks: Optional[str]


class QcLineItemSnapshotOut(BaseModel):
    sku_code: Optional[str]
    sku_version: Optional[str]
    quantity: Decimal


class QcBasicUpdate(BaseModel):
    vendor_name: Optional[str] = None
    quantity: Optional[Decimal] = None
    # "Pallets" | "Kgs" | "Units" -- migration 0031.
    quantity_unit: Optional[str] = None
    sku_code_id: Optional[uuid.UUID] = None
    sku_version_id: Optional[uuid.UUID] = None


class QcDetailOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    is_auto_shipment_number: bool
    category: str
    status: str
    vendor_name: Optional[str]
    quantity: Optional[Decimal]
    quantity_label: Optional[str]
    quantity_unit: str = "Pallets"
    sku_code_id: Optional[uuid.UUID]
    sku_version_id: Optional[uuid.UUID]
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    coa_filename: Optional[str]
    coa_url: Optional[str] = None
    conclusion_or_suggestions: Optional[str]
    sampling_sample_size: Optional[str]
    sampling_upper_limit: Optional[str]
    sampling_note: Optional[str]
    created_at: str
    updated_at: str
    submitted_at: Optional[str]
    created_by_name: Optional[str] = None
    linked_vehicle_inspection_id: Optional[uuid.UUID] = None
    line_item_snapshots: list[QcLineItemSnapshotOut] = []
    fgtray_answers: list[QcFgtrayAnswerOut] = []
    attribute_values: list[QcAttributeValueOut] = []
    vehicle_inspection: Optional[dict] = None
    # 2026-10-14 -- present only for a QC record created from a Falcon
    # Goods Receipt entry (gr_ensure_qc): the inward details shown read-only
    # on the form, whether a COA is required before approval, and the RM QR
    # batch an Accepted record feeds (so the page can offer "how many QRs?").
    source_goods_receipt_entry_id: Optional[uuid.UUID] = None
    goods_receipt: Optional[dict] = None
    requires_coa: bool = False
    rm_qr_batch_id: Optional[uuid.UUID] = None
    rm_qr_status: Optional[str] = None
    # India report forms: which field-definition set this record uses
    # (rm_tray / in_pad / in_polybag / in_cfb / film / corner_protector, or
    # the plain category), whether it is the fixed OK / NOT OK checklist, and
    # the server's own reading of the form: what is missing, the sampling plan
    # and the outcome Submit would record. The form just displays this.
    form_key: Optional[str] = None
    uses_fgtray: bool = False
    evaluation: Optional[dict] = None


# ============================================================================
# RM/FG QR Generation, Pallets, RM/FG Storage
# ============================================================================

class PalletOut(BaseModel):
    id: uuid.UUID
    display_id: str
    pallet_type: str
    category: Optional[str]
    sku_code: Optional[str]
    sku_version: Optional[str]
    shipment_number: Optional[str]
    lifecycle_status: str
    qr_url: Optional[str] = None
    location_display_id: Optional[str] = None
    storage_id: Optional[uuid.UUID] = None
    batch_code: Optional[str] = None  # FG pallets only, Section 11


class QrGenerationListItemOut(BaseModel):
    id: uuid.UUID
    batch_display_id: str
    qr_type: str
    shipment_number: Optional[str]
    sku_code_snapshot: Optional[str]
    sku_version_snapshot: Optional[str]
    country_code: Optional[str] = None
    quantity: int
    status: str
    created_at: str


class QrGenerationDetailOut(BaseModel):
    id: uuid.UUID
    batch_display_id: str
    qr_type: str
    category: Optional[str]
    shipment_number: Optional[str]
    sku_code_snapshot: Optional[str]
    sku_version_snapshot: Optional[str]
    country_code: Optional[str] = None
    quantity: int
    status: str
    created_at: str
    generated_at: Optional[str]
    source_locked: bool
    source_inward_qc_id: Optional[uuid.UUID] = None
    source_production_run_id: Optional[uuid.UUID] = None
    source_goods_receipt_entry_id: Optional[uuid.UUID] = None
    source_display_id: Optional[str] = None
    # Upper bound for "how many QR codes to generate" on a Goods Receipt-
    # sourced RM batch that hasn't been generated yet (pallets received, or
    # the whole-number received quantity when the entry isn't palletised).
    max_quantity: Optional[int] = None
    # What max_quantity counts ("pallet(s)", "rolls", "pcs"...), for the prompt.
    max_quantity_unit: Optional[str] = None
    pallets: list[PalletOut] = []


class RmQrGenerateIn(BaseModel):
    # Optional: only Goods Receipt-sourced RM batches ask for it.
    quantity: Optional[int] = None


class ScanIn(BaseModel):
    payload: str


class StorageScanResultOut(BaseModel):
    stage: str  # "pallet_scanned" | "ready_to_confirm"
    pallet: Optional[PalletOut] = None
    location_display_id: Optional[str] = None
    location_zone: Optional[str] = None


class StorageRecordOut(BaseModel):
    id: uuid.UUID
    storage_type: str
    pallet_display_id: str
    sku_code: Optional[str]
    sku_version: Optional[str]
    shipment_number: Optional[str]
    location_display_id: str
    source_batch_display_id: str
    source_inward_qc_id: Optional[uuid.UUID] = None
    source_production_run_id: Optional[uuid.UUID] = None
    stored_by_name: Optional[str] = None
    stored_at: str
    pallet_status: str


class ProductionRunOut(BaseModel):
    id: uuid.UUID
    run_number: str
    shipment_number: Optional[str]
    sku_code: Optional[str]
    sku_version: Optional[str]
    category: str
    total_fg_pallets: int
    status: str
    has_fg_qr: bool = False


# ---------------------------------------------------------------------------
# Production -- editable fields (migration 0013). Rejection Classification,
# Wastage entries and Total FG Pallets Generated are the only genuinely
# per-run editable data (see migration 0013's design notes) -- everything
# else on a Production record is autopopulated/read-only, sourced from
# Material Consumption and the SKU Version, both direct-Supabase reads.
# ---------------------------------------------------------------------------

class ProductionWastageEntryIn(BaseModel):
    machine_id: Optional[uuid.UUID] = None
    trays: Optional[Decimal] = None
    reason: Optional[str] = None


class ProductionWastageEntryOut(BaseModel):
    id: uuid.UUID
    machine_id: Optional[uuid.UUID] = None
    trays: Optional[Decimal] = None
    reason: Optional[str] = None
    sort_order: int


class ProductionMachineEntryAttributesIn(BaseModel):
    # Section 12 -- per-machine-entry overrides / brand-new fields, editable
    # in both the Pending-completion and Edit flows. Any field left None is
    # not touched (keeps whatever it already had); to explicitly clear an
    # override back to "use the SKU Version's own value", send "".
    machine_entry_id: uuid.UUID
    weight: Optional[str] = None
    pcs_per_sleeve: Optional[str] = None
    sleeve_per_case: Optional[str] = None
    total_pcs_per_pallet: Optional[str] = None
    pad_type: Optional[str] = None
    pad_color: Optional[str] = None
    case_type: Optional[str] = None
    machine_no: Optional[str] = None
    auto_padding: Optional[str] = None
    container_order_no: Optional[str] = None
    # Rejection Classification, per machine entry (migration 0038) -- same
    # None-means-"don't touch" convention as the fields above; unlike those,
    # an empty/omitted value means 0 (there's no "shared reference value"
    # for a rejection count to fall back to), not "leave unset".
    rejection_damage: Optional[str] = None
    rejection_misplaced_glue: Optional[str] = None
    rejection_misplaced_pad: Optional[str] = None
    rejection_glue_on_pad: Optional[str] = None
    rejection_pad_placement_direction: Optional[str] = None
    rejection_adhesion_issue: Optional[str] = None
    # Factory-only Rejection Classification (migration 0065) -- same
    # None-means-"don't touch", empty-means-0 convention as the US
    # Factory rejection_* fields above. A Falcon save never sends
    # these; a Factory save never sends the six above.
    rejection_foreign_material: Optional[str] = None
    rejection_glue_strings: Optional[str] = None
    rejection_pad_direction: Optional[str] = None
    rejection_pad_placement: Optional[str] = None
    rejection_stickiness: Optional[str] = None
    # Migration 0039, task section 1 -- FG pallets actually produced on this
    # machine entry (per shift + machine, same "one column per machine"
    # pattern as Rejection Classification). None-means-"don't touch",
    # empty/omitted means 0 -- same convention as the rejection_* fields.
    pallets_produced: Optional[str] = None
    # Migration 0093 -- Factory only: trays produced (whole number). The server
    # works pallets_produced out from it. None = don't touch; "" clears it.
    trays_produced: Optional[str] = None
    # Migration 0086 -- Actual No. of Shots (whole number >= 0). None means
    # "don't touch"; empty string clears it back to "not entered".
    actual_shots: Optional[str] = None


class VisionInspectionIn(BaseModel):
    """Falcon Daily Quality Checks (migration 0089). Each value is a string:
    "" clears it (not entered), otherwise a whole number >= 0. A key that is
    left None is not touched."""
    vi1_pass: Optional[str] = None
    vi1_reject: Optional[str] = None
    vi1_recheck_pass: Optional[str] = None
    vi1_recheck_reject: Optional[str] = None
    vi2_pass: Optional[str] = None
    vi2_reject: Optional[str] = None
    vi2_recheck_pass: Optional[str] = None
    vi2_recheck_reject: Optional[str] = None


class ProductionSaveIn(BaseModel):
    # DEPRECATED as of migration 0038 -- Rejection Classification is now
    # collected per machine entry (see ProductionMachineEntryAttributesIn's
    # rejection_* fields below, sent via machine_entry_attributes). These
    # flat fields are accepted for backward-compatible payload shape only;
    # the backend no longer writes them anywhere (see save_production_run).
    rejection_damage: Decimal = Decimal("0")
    rejection_misplaced_glue: Decimal = Decimal("0")
    rejection_misplaced_pad: Decimal = Decimal("0")
    rejection_glue_on_pad: Decimal = Decimal("0")
    rejection_pad_placement_direction: Decimal = Decimal("0")
    rejection_adhesion_issue: Decimal = Decimal("0")
    total_fg_pallets: int = 0
    wastage_entries: list[ProductionWastageEntryIn] = []
    machine_entry_attributes: list[ProductionMachineEntryAttributesIn] = []
    vision_inspection: Optional[VisionInspectionIn] = None
    # This device's own clock, same convention as Material Consumption's
    # start_time -- saving this record is now what stamps end_time on every
    # machine entry that fed it (see stamp_end_times_for_production_run).
    # Optional: falls back to the server's clock if not sent.
    client_time: Optional[str] = None


class ProductionSaveOut(BaseModel):
    id: uuid.UUID
    status: str
    total_fg_pallets: int
    rejection_damage: Decimal
    rejection_misplaced_glue: Decimal
    rejection_misplaced_pad: Decimal
    rejection_glue_on_pad: Decimal
    rejection_pad_placement_direction: Decimal
    rejection_adhesion_issue: Decimal
    # Factory-only Rejection Classification (migration 0065) -- same
    # not-actually-consumed-by-the-frontend aggregate-response convention
    # as the six fields above (see _sum_rejections).
    rejection_foreign_material: Decimal
    rejection_glue_strings: Decimal
    rejection_pad_direction: Decimal
    rejection_pad_placement: Decimal
    rejection_stickiness: Decimal
    wastage_entries: list[ProductionWastageEntryOut] = []


# ---------------------------------------------------------------------------
# IPQC -- editable fields (migration 0015). Shift Incharge and the Check
# Time inspection blocks (each with its fixed 8-defect Failure/Reason
# grid) are the only genuinely per-record editable data -- everything else
# (Shipment Number, Batch Code, Manufacturer, Pad Color, Weight,
# Dimensions, Absorption Rate, SKU/Version) is autopopulated at creation
# from Material Consumption / the SKU Version and never re-entered here.
# ---------------------------------------------------------------------------

class IpqcBlockDefectIn(BaseModel):
    defect_sr: int
    failure: Optional[Decimal] = None
    reason: Optional[str] = None


class IpqcBlockDefectOut(BaseModel):
    defect_sr: int
    failure: Optional[Decimal] = None
    reason: Optional[str] = None


class IpqcCheckBlockIn(BaseModel):
    # check_time is stamped client-side off the device clock the moment
    # "+ Add Another Record" is clicked (same client_time pattern Material
    # Consumption uses for start_time) and never edited afterward -- the
    # backend just persists whatever arrives, it doesn't generate it.
    check_time: Optional[str] = None
    overall_result: Optional[str] = None
    defects: list[IpqcBlockDefectIn] = []


class IpqcCheckBlockOut(BaseModel):
    id: uuid.UUID
    check_time: Optional[str] = None
    overall_result: Optional[str] = None
    sort_order: int
    defects: list[IpqcBlockDefectOut] = []


class IpqcSaveIn(BaseModel):
    shift_incharge: Optional[str] = None
    # 'draft' always saves as Draft (Save Draft button); 'final' computes
    # Approved/Hold from whether any defect's Failure is >= 1 across every
    # block (Save button) -- matches ipqcSaveDraft/ipqcSave exactly, no
    # other status model.
    save_mode: Literal["draft", "final"] = "draft"
    blocks: list[IpqcCheckBlockIn] = []


class IpqcSaveOut(BaseModel):
    id: uuid.UUID
    status: str
    shift_incharge: Optional[str] = None
    blocks: list[IpqcCheckBlockOut] = []


class IpqcCreateIn(BaseModel):
    # Manual "+ New Record" creation. Shipment Number is optional here
    # (unlike RQC, where it's the required unique business key) -- see
    # ipqc_service.create_ipqc's docstring.
    shipment_number: Optional[str] = None
    manufacturer: Optional[str] = None


class IpqcCreateOut(BaseModel):
    id: uuid.UUID
    shipment_number: Optional[str] = None
    status: str


# ---------------------------------------------------------------------------
# RQC (Final Quality Control) -- migration 0019. Auto-created the moment the
# relevant Material Consumption record is finalized, independent of IPQC's
# status (see rqc_service.find_or_create_rqc).
# Shape is flat (no "blocks" concept like IPQC's Check Time entries) -- one
# fixed 15-item defect grid (RQC_DEFECT_GROUPS) and 4 fixed COA parameter
# tables (RQC_COA_BASE/FUNCTIONAL/PACKING/PRINTING) answered once per record.
# Shipment Number / SKU Code / SKU Version / No. of Pallets are all
# autopopulated from the Production Run at creation and never re-entered
# here -- only Manufacturer (no real upstream source, placeholder + editable)
# and the inspection answers themselves are genuinely user-editable.
# ---------------------------------------------------------------------------

class RqcDefectResultIn(BaseModel):
    defect_sr: int
    found: Optional[Decimal] = None
    remarks: Optional[str] = None


class RqcDefectResultOut(BaseModel):
    defect_sr: int
    found: Optional[Decimal] = None
    remarks: Optional[str] = None


class RqcCoaObservationIn(BaseModel):
    coa_group: str
    sr: int
    observation: Optional[str] = None


class RqcCoaObservationOut(BaseModel):
    coa_group: str
    sr: int
    observation: Optional[str] = None


class RqcMachineAllocationIn(BaseModel):
    machine_id: uuid.UUID
    fg_pallets_count: int


class RqcMachineAllocationOut(BaseModel):
    machine_id: uuid.UUID
    machine: Optional[str] = None
    fg_pallets_count: int


class RqcSaveIn(BaseModel):
    manufacturer: Optional[str] = None
    overall_result: Optional[str] = None
    # 2026-09-17 -- un-deprecated as of the per-activity RQC redesign. Each
    # RqcRecord is now one activity (Page 3 of the wizard: Date/Machine/
    # Shift/Approved Pallets/Table-Person Number), so fg_pallets_generated
    # ("Approved Pallets") and table_person_number are written directly onto
    # this record again -- no more approval-entries-ledger indirection for
    # new records (that ledger, RqcApprovalEntryIn below, stays in place
    # untouched, serving only already-existing historical records).
    # machine_allocations is kept only for backward compatibility with any
    # still-open old-style panel/entry; the wizard writes machine_id
    # directly instead (a single machine per activity, no splitting).
    fg_pallets_generated: Optional[int] = None
    table_person_number: Optional[str] = None
    machine_allocations: list[RqcMachineAllocationIn] = []
    # New per-activity fields (Phase 2/3 of the RQC redesign).
    pallets_tested: Optional[int] = None
    machine_id: Optional[uuid.UUID] = None
    shift: Optional[str] = None
    activity_date: Optional[str] = None
    # 'draft' always saves as Draft (Save Draft button); 'final' computes
    # Approved/Hold from whether any defect's Found >= that defect group's
    # reject number across the whole grid (Save button) -- matches
    # rqcRecalcResult/rqcOverallStatus exactly, same shape as IPQC's own
    # save_mode/status computation.
    save_mode: Literal["draft", "final"] = "draft"
    defect_results: list[RqcDefectResultIn] = []
    coa_observations: list[RqcCoaObservationIn] = []


class RqcSaveOut(BaseModel):
    id: uuid.UUID
    status: str
    fg_pallets_generated: Optional[int] = None
    table_person_number: Optional[str] = None
    machine_allocations: list[RqcMachineAllocationOut] = []
    manufacturer: Optional[str] = None
    overall_result: Optional[str] = None
    pallets_tested: Optional[int] = None
    machine_id: Optional[uuid.UUID] = None
    shift: Optional[str] = None
    activity_date: Optional[str] = None
    defect_results: list[RqcDefectResultOut] = []
    coa_observations: list[RqcCoaObservationOut] = []


class RqcCreateIn(BaseModel):
    # Manual "+ New Record" creation, and Page 1 of the RQC wizard. Shipment
    # Number is required but, as of the per-activity redesign (migration
    # 0041), no longer unique across RQC records -- a shipment can have many
    # activity records (one per date/machine/shift batch), each created via
    # this same route.
    shipment_number: str
    manufacturer: Optional[str] = None


class RqcCreateOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    status: str


# Migration 0039 -- one incremental RQC approval activity (task sections
# 2-6). Immutable once created -- no PUT/PATCH route, only POST.
class RqcApprovalEntryIn(BaseModel):
    entry_date: str
    approved_pallets: int
    table_person_number: Optional[str] = None
    machine_allocations: list[RqcMachineAllocationIn] = []


class RqcApprovalEntryOut(BaseModel):
    id: uuid.UUID
    entry_date: str
    operator_user_id: Optional[uuid.UUID] = None
    approved_pallets: int
    table_person_number: Optional[str] = None
    machine_allocations: list[RqcMachineAllocationOut] = []
    fg_qr_batch_id: Optional[uuid.UUID] = None
    fg_pallets_generated: Optional[int] = None


# 2026-09-17 -- COA, decoupled from RqcRecord: one entry per SHIPMENT (never
# per RQC activity record, never more than one per shipment -- see
# RqcCoaEntry's class docstring). find-or-create by shipment_number (POST),
# atomic whole-table save (PUT), same shape as RqcSaveIn's own
# coa_observations list.
class RqcCoaEntryCreateIn(BaseModel):
    shipment_number: str


class RqcCoaEntrySaveIn(BaseModel):
    coa_observations: list[RqcCoaObservationIn] = []


class RqcCoaEntryOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    coa_observations: list[RqcCoaObservationOut] = []


# ---------------------------------------------------------------------------
# Machines (master data for Material Consumption / Production)
# ---------------------------------------------------------------------------

class MachineOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    code: str
    is_active: bool = True
    # Migration 0086 (Falcon); null for legacy / Factory machines.
    machine_type: Optional[str] = None
    target_shots: Optional[int] = None


class MachineIn(BaseModel):
    code: str


class MachineUpdateIn(BaseModel):
    code: Optional[str] = None
    is_active: Optional[bool] = None


# ---------------------------------------------------------------------------
# Material Consumption
# ---------------------------------------------------------------------------

class MaterialConsumptionScanIn(BaseModel):
    payload: str
    # Optional "HH:MM" from the scanning device's own clock, used to stamp
    # this machine entry's start_time atomically with its very first
    # primary-pallet scan (see add_primary_pallet). Sent by the frontend so
    # the factory workstation's local time is what's recorded, not the
    # backend server's -- the backend can run anywhere, the workstation is
    # what's physically at the factory.
    client_time: Optional[str] = None
    # Section 8 -- partial pallet consumption. Omitted (None) means "whole
    # pallet, fully consumed", matching pre-Section-8 behaviour exactly.
    quantity: Optional[Decimal] = None
    unit: str = "Pallets"
    fully_consumed: bool = True


class MaterialConsumptionSecondaryScanIn(BaseModel):
    payload: str
    category: str  # 'cfb' | 'pad' | 'glue' | 'polybag'


class MaterialConsumptionScanPreviewIn(BaseModel):
    payload: str


class MaterialConsumptionScanPreviewOut(BaseModel):
    """One generic scanner (2026-09-25) replaces the old up-front 'scan a
    pallet' vs 'scan a secondary material' choice -- this is what it shows
    the operator to confirm (OK) or discard (Cancel) before the scan is
    actually added; see preview_scanned_pallet."""
    role: str  # 'primary' | 'cfb' | 'pad' | 'glue' | 'polybag' -- matches MaterialConsumptionPalletOut.role once committed
    category: Optional[str] = None
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    pallet_display_id: str


class MaterialConsumptionBasicUpdate(BaseModel):
    shift: Optional[str] = None
    shipment_number: Optional[str] = None


class MaterialConsumptionMachineEntryIn(BaseModel):
    machine_id: Optional[uuid.UUID] = None


class MaterialConsumptionPalletOut(BaseModel):
    id: uuid.UUID
    role: str
    pallet_id: uuid.UUID
    pallet_display_id: str
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    category: Optional[str] = None
    quantity: Decimal
    unit: str = "Pallets"
    fully_consumed: bool = True
    status: str  # the pallet's own lifecycle_status, for display


class MaterialConsumptionSecondaryMaterialsOut(BaseModel):
    cfb: list[MaterialConsumptionPalletOut] = []
    pad: list[MaterialConsumptionPalletOut] = []
    glue: list[MaterialConsumptionPalletOut] = []
    polybag: list[MaterialConsumptionPalletOut] = []


class MaterialConsumptionMachineEntryOut(BaseModel):
    id: uuid.UUID
    machine_id: Optional[uuid.UUID] = None
    machine: Optional[str] = None
    category: Optional[str] = None
    sku_code_id: Optional[uuid.UUID] = None
    sku_version_id: Optional[uuid.UUID] = None
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    pallets: list[MaterialConsumptionPalletOut] = []
    secondary_materials: MaterialConsumptionSecondaryMaterialsOut = MaterialConsumptionSecondaryMaterialsOut()


class MaterialConsumptionEntrySummaryOut(BaseModel):
    """Compact per-machine summary for the list page -- the full pallet/
    secondary-material breakdown only appears in MaterialConsumptionDetailOut,
    opened from the wizard."""
    machine: Optional[str] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None


class MaterialConsumptionListItemOut(BaseModel):
    id: uuid.UUID
    consumption_date: str
    category: Optional[str]
    sku_code: Optional[str]
    sku_version: Optional[str]
    pallet_numbers: str  # comma-joined display of primary pallets across every machine
    machine: Optional[str]  # comma-joined machine codes, e.g. "MACH-001, MACH-002"
    shift: Optional[str]
    shipment_number: Optional[str] = None
    entries: list[MaterialConsumptionEntrySummaryOut] = []
    status: str


class MaterialConsumptionDetailOut(BaseModel):
    id: uuid.UUID
    consumption_date: str
    shift: Optional[str]
    shipment_number: Optional[str] = None
    operator: Optional[str] = None
    status: str
    production_run_id: Optional[uuid.UUID]
    production_run_number: Optional[str] = None
    ipqc_id: Optional[uuid.UUID] = None
    machine_entries: list[MaterialConsumptionMachineEntryOut] = []


# ---------------------------------------------------------------------------
# Customer Shipment / Shipment Picking -- downstream of FG Storage:
#   FG Storage -> Customer Shipment -> Shipment Picking
# Customer Shipment list/detail reads are direct-Supabase (per spec); the
# only FastAPI routes are the one atomic create transaction and delete for
# Customer Shipment, and pick/undo-pick for Shipment Picking.
# ---------------------------------------------------------------------------

class CustomerShipmentLineItemIn(BaseModel):
    sku_code_id: uuid.UUID
    sku_version_id: uuid.UUID
    pallets_required: int
    # Section 13.
    pcs: Optional[int] = None
    pcs_per_sleeve: Optional[str] = None
    # 2026-09-28 -- when non-empty, `pcs` (Trays) is recomputed server-side
    # from these runs' total_fg_pallets x pcs_per_sleeve, overriding
    # whatever `pcs` value was sent (see customer_shipment_service.py).
    # Empty/omitted keeps `pcs` as a manual, hand-typed value.
    production_run_ids: list[uuid.UUID] = []


class CustomerShipmentCreateIn(BaseModel):
    customer: str
    # User-entered, not system-generated (see customer_shipment_service.
    # create_customer_shipment's docstring) -- Container Number is still
    # allocated automatically.
    # Optional: left blank, the record's Container Number is used as its Shipment / Packing List number.
    shipment_number: Optional[str] = None
    # The customer's PO, typed by hand (also printed as PO No. on the packing list).
    customer_po: Optional[str] = None
    line_items: list[CustomerShipmentLineItemIn] = []


class LinkedProductionRunOut(BaseModel):
    id: uuid.UUID
    run_number: str
    total_fg_pallets: int


class CustomerShipmentLineItemOut(BaseModel):
    id: uuid.UUID
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    pallets_required: int
    pcs: Optional[int] = None
    pcs_per_sleeve: Optional[str] = None
    production_runs: list[LinkedProductionRunOut] = []


class CustomerShipmentCreateOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    container_number: str
    customer: str
    line_items: list[CustomerShipmentLineItemOut] = []


# 2026-09-24 -- Goods Outward Edit. `id` is the existing CustomerShipmentLineItem
# id for a kept line item, or None for a brand-new one being added on this
# edit -- same "id present = update, id absent = insert" convention as every
# other diff-by-id save in this app (e.g. RQC's coa_observations). There is
# no explicit "deleted" list: any existing line item whose id is simply left
# out of the payload is treated as removed (see customer_shipment_service.
# update_customer_shipment), same as IPQC/RQC's own child-list "replace
# wholesale, minus what's blocked" convention.
class CustomerShipmentLineItemUpdateIn(BaseModel):
    id: Optional[uuid.UUID] = None
    sku_code_id: uuid.UUID
    sku_version_id: uuid.UUID
    pallets_required: int
    pcs: Optional[int] = None
    pcs_per_sleeve: Optional[str] = None
    production_run_ids: list[uuid.UUID] = []


class CustomerShipmentUpdateIn(BaseModel):
    customer: str
    shipment_number: Optional[str] = None     # blank = keep the current number
    customer_po: Optional[str] = None
    line_items: list[CustomerShipmentLineItemUpdateIn] = []


# 2026-09-25 -- Packing List (Goods Outward's "Print Packing List"). Saved
# via PUT before the PDF is generated, so a reprint later needs no
# re-entry (customer_shipment_service.save_packing_list_fields).
class PackingListLineItemIn(BaseModel):
    id: uuid.UUID
    uom: Optional[str] = None
    total_combo: Optional[Decimal] = None
    # 2026-09-28 -- these four are still "once per SKU Version" reference
    # data (see packing_list_service.save_packing_list_fields), normally
    # entered via the SKU Names admin screen. Accepting them here too lets
    # the operator fill in a gap right from the Packing List step instead of
    # making a separate trip -- whatever's typed here is written back onto
    # the line item's own SKU Version, so it's picked up everywhere else
    # (and on any later shipment/reprint) exactly like the admin-entered
    # values always have been, not just a one-off override for this PDF.
    hs_code: Optional[str] = None
    case_size: Optional[str] = None
    trays_per_sleeve: Optional[str] = None
    sleeves_per_combo: Optional[str] = None


class PackingListSaveIn(BaseModel):
    po_number: Optional[str] = None
    po_date: Optional[date_type] = None
    pi_number: Optional[str] = None
    ship_to_address: Optional[str] = None
    trailer_number: Optional[str] = None
    line_items: list[PackingListLineItemIn] = []


# 2026-12-15 -- Goods Outward status. Only the manual steps are accepted; Pending / Pickup in Process / Container Loaded follow the scans.
class CustomerShipmentStatusIn(BaseModel):
    status: Literal["pickup_complete", "out_for_delivery", "delivered"]


class SalesOrderLineIn(BaseModel):
    sku_code_id: uuid.UUID
    ordered_trays: int


class SalesOrderCreateIn(BaseModel):
    customer: str
    sales_order_number: str
    customer_po: Optional[str] = None
    po_date: Optional[date_type] = None
    lines: list[SalesOrderLineIn] = []


class SalesOrderAddIn(BaseModel):
    sales_order_id: uuid.UUID


class NewShipmentForSalesOrderIn(BaseModel):
    shipment_number: Optional[str] = None


class SalesOrderOut(BaseModel):
    id: uuid.UUID
    sales_order_number: str
    customer: str


class SalesOrderShipmentOut(BaseModel):
    id: uuid.UUID
    shipment_number: str
    container_number: str


class SalesOrderAddOut(BaseModel):
    moved_lines: int = 0
    new_lines: int = 0
    records_removed: int = 0


class CustomerShipmentStatusOut(BaseModel):
    id: uuid.UUID
    status: str


class ShipmentPickIn(BaseModel):
    payload: str  # scanned pallet QR payload


class ShipmentPickOut(BaseModel):
    request_id: uuid.UUID
    status: str
    pallet_display_id: str
    pallets_picked: int
    pallets_required: int


# ---------------------------------------------------------------------------
# Outward Vehicle Inspection -- auto-created from Customer Shipment (see
# customer_shipment_service.create_customer_shipment); this router exists
# solely for the one atomic save (Step 1 fields + the 7-question checklist
# + remarks) and Admin-only delete. No create schema -- there is no
# POST/create route.
# ---------------------------------------------------------------------------

class OviAnswerIn(BaseModel):
    question_sr: int
    answer: Optional[Literal["ok", "not_ok"]] = None


class OviAnswerOut(BaseModel):
    question_sr: int
    answer: Optional[str] = None


class OviSaveIn(BaseModel):
    truck_number: Optional[str] = None
    invoice_number: Optional[str] = None
    transporter_name: Optional[str] = None
    seal_number: Optional[str] = None
    quantity: Optional[str] = None
    # "Pallets" | "Kgs" | "Units" -- migration 0031.
    quantity_unit: Optional[str] = "Pallets"
    remarks: Optional[str] = None
    save_mode: Literal["draft", "final"] = "draft"
    answers: list[OviAnswerIn] = []


class OviSaveOut(BaseModel):
    id: uuid.UUID
    status: str
    quantity_unit: str = "Pallets"
    truck_number: Optional[str] = None
    invoice_number: Optional[str] = None
    transporter_name: Optional[str] = None
    seal_number: Optional[str] = None
    quantity: Optional[str] = None
    remarks: Optional[str] = None
    answers: list[OviAnswerOut] = []


# ---------------------------------------------------------------------------
# User management (Setup -> Users) -- app_users + module_permissions CRUD,
# admin-only (see require_admin in app/api/deps.py). Mirrors the exact
# module list and permission flags /api/v1/me already returns
# (app/api/me.py MODULES) so the "shape" of a user's permissions is
# identical whether you're reading your own via /me or managing someone
# else's here.
# ---------------------------------------------------------------------------

USER_MODULES = [
    "inward_vehicle_inspection", "inward_qc",
    "rm_qr_generation", "rm_storage", "material_consumption", "production", "ipqc", "rqc", "fg_qr_generation", "fg_storage",
    "customer_shipment", "shipment_picking", "outward_vehicle_inspection", "machine_downtime",
    "goods_receipt",
    # Factory's own permission rows (migration 0047).
    "factory_rm_storage", "factory_material_consumption", "factory_production",
    "factory_rqc_fg_qr", "factory_fg_storage", "factory_goods_outward",
    # Inventory (migration 0059) -- missing here, so saving a permission set
    # that included it failed with "Unknown module: inventory".
    "inventory",
    # Shift Record (migration 0103).
    "shift_record",
    # Inventory > Update Stock (migration 0131) -- only "Edit" is used.
    "inventory_update_stock",
]


class PermissionFlags(BaseModel):
    can_view: bool = True
    can_create: bool = False
    can_edit: bool = False
    can_delete: bool = False
    can_approve: bool = False
    can_fill_section: bool = False


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    email: str
    full_name: str
    is_active: bool
    is_admin: bool
    permissions: dict[str, PermissionFlags]


class UserCreateIn(BaseModel):
    email: str
    full_name: str
    is_admin: bool = False
    is_active: bool = True
    permissions: dict[str, PermissionFlags] = {}


class UserUpdateIn(BaseModel):
    full_name: Optional[str] = None
    is_active: Optional[bool] = None
    is_admin: Optional[bool] = None
    permissions: Optional[dict[str, PermissionFlags]] = None


class HoldReleaseSaveIn(BaseModel):
    date_of_hold: Optional[str] = None
    product_name: Optional[str] = None
    batch_code: Optional[str] = None
    point_of_detection: Optional[str] = None
    qty_of_hold: Optional[str] = None
    reason_for_hold: Optional[str] = None
    record_filled_by: Optional[str] = None
    date_of_decision: Optional[str] = None
    disposition: Optional[str] = None
    reason_of_disposition: Optional[str] = None
    qty_decided: Optional[str] = None
    done_by: Optional[str] = None
    approved_by: Optional[str] = None
    status: str  # 'draft' | 'completed'


class HoldReleaseOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    module: str
    record_id: uuid.UUID
    date_of_hold: Optional[str] = None
    product_name: Optional[str] = None
    batch_code: Optional[str] = None
    point_of_detection: Optional[str] = None
    qty_of_hold: Optional[str] = None
    reason_for_hold: Optional[str] = None
    record_filled_by: Optional[str] = None
    date_of_decision: Optional[str] = None
    disposition: Optional[str] = None
    reason_of_disposition: Optional[str] = None
    qty_decided: Optional[str] = None
    done_by: Optional[str] = None
    approved_by: Optional[str] = None
    status: str


# ---------------------------------------------------------------------------
# Portfolio Access (post-login "Factory" / "Falcon" picker, admin-managed)
# ---------------------------------------------------------------------------

class PortfolioAccessMeOut(BaseModel):
    """What GET /api/v1/portfolio-access/me returns for the signed-in
    email -- just the two flags the picker needs to decide whether to show
    itself, skip straight into one product, or show a no-access message."""
    access_factory: bool
    access_falcon: bool


class PortfolioAccessOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    email: str
    access_factory: bool
    access_falcon: bool
    created_at: str


class PortfolioAccessIn(BaseModel):
    email: str
    access_factory: bool = False
    access_falcon: bool = False


class PortfolioAccessUpdateIn(BaseModel):
    access_factory: Optional[bool] = None
    access_falcon: Optional[bool] = None


# ---------------------------------------------------------------------------
# Inventory (2026-09-28) -- SKU-centric raw-material stock.
# ---------------------------------------------------------------------------

class InventoryListItemOut(BaseModel):
    """One dashboard row -- exactly SKU / SKU Code / UOM / clubbed
    Quantity, per the task's explicit "do NOT include Cirkla Entity"."""
    id: uuid.UUID
    sku_code_id: Optional[uuid.UUID] = None
    sku: str
    sku_code: Optional[str] = None
    uom: str
    quantity: float
    # Migration 0098 -- tray SKUs: total trays on hand (null for other materials).
    trays: Optional[float] = None
    # Migration 0102 -- glue: boxes received / still on the floor (null for other materials).
    boxes_in: Optional[float] = None
    boxes_on_floor: Optional[float] = None
    # Date the stock last changed (latest receipt, adjustment or use).
    updated_at: Optional[str] = None


class InventoryListOut(BaseModel):
    items: list[InventoryListItemOut]
    matched_count: int


class InventorySourceOut(BaseModel):
    id: uuid.UUID
    vendor_name: Optional[str] = None
    supplier_country: Optional[str] = None
    quantity: float
    unit: str
    trays_per_pallet: Optional[float] = None
    trays: Optional[float] = None
    pallets_in: Optional[int] = None
    boxes_per_pallet: Optional[int] = None
    boxes_in: Optional[int] = None
    kg_per_box: Optional[float] = None
    is_manual: bool
    note: Optional[str] = None
    po_number: Optional[str] = None
    shipment_number: Optional[str] = None
    goods_receipt_id: Optional[uuid.UUID] = None
    created_at: str


class CompatibleTrayOut(BaseModel):
    id: uuid.UUID
    code: str


class InventoryDetailOut(BaseModel):
    id: uuid.UUID
    sku_code_id: uuid.UUID
    sku: str
    sku_code: Optional[str] = None
    category: str
    uom: str
    quantity: float
    trays: Optional[float] = None
    # Migration 0102 -- glue: boxes received, consumed and still on the floor.
    boxes_in: Optional[float] = None
    boxes_consumed: Optional[float] = None
    boxes_on_floor: Optional[float] = None
    # Migration 0061 -- a material can pair with more than one tray SKU
    # (the reference sheet lists e.g. "3P & 3D" for one Polybag SKU).
    compatible_trays: list[CompatibleTrayOut] = []
    sources: list[InventorySourceOut]


class InventoryCreateIn(BaseModel):
    sku_code_id: uuid.UUID
    uom: str = "Kgs"
    compatible_tray_sku_code_ids: list[uuid.UUID] = []
    # An optional first manual source line, so "Add" can record an initial
    # quantity/supplier in the same step rather than a bare empty item.
    initial_quantity: Optional[float] = None
    vendor_id: Optional[uuid.UUID] = None
    # A supplier who isn't in Setup -> Vendors, typed in by name (kept on
    # this stock entry only; Vendors is left as it is).
    vendor_name: Optional[str] = None
    supplier_country: Optional[str] = None
    note: Optional[str] = None


class InventoryUpdateIn(BaseModel):
    uom: Optional[str] = None
    compatible_tray_sku_code_ids: Optional[list[uuid.UUID]] = None


class InventoryStockEntryIn(BaseModel):
    item_id: uuid.UUID
    quantity: float


class InventoryStockUpdateIn(BaseModel):
    """Update Stock: the current stock counted for each listed Inventory item."""
    entries: list[InventoryStockEntryIn]


class InventorySourceIn(BaseModel):
    """Adds a manual source line onto an existing Inventory item -- e.g. a
    supplier delivery with no PO behind it yet, or a correction. PO-backed
    quantity only ever arrives via Goods Receipt inward (see migration
    0059's inventory_apply_receipt), never entered here."""
    quantity: float
    vendor_id: Optional[uuid.UUID] = None
    vendor_name: Optional[str] = None
    supplier_country: Optional[str] = None
    unit: Optional[str] = None
    note: Optional[str] = None


# ---------------------------------------------------------------------------
# Falcon IPQC -- Burst Test, Pinhole Test, attachments (migration 0090)
# ---------------------------------------------------------------------------

Num = Union[str, int, float, Decimal, None]


class IpqcTestCreateIn(BaseModel):
    # Generated by the browser when the "new test" panel opens and re-sent on a
    # retry / double click, so the same click can never create two tests.
    client_request_id: uuid.UUID
    production_run_id: uuid.UUID
    machine_id: Optional[uuid.UUID] = None


class BurstReadingIn(BaseModel):
    sealing_temp_c: Num = None
    sealing_time_s: Num = None
    burst_inhg: Num = None


class BurstTestSaveIn(BaseModel):
    save_mode: Literal["draft", "final"]
    container_number: Optional[str] = None
    remarks: Optional[str] = None
    readings: list[BurstReadingIn] = []


class PinholeReadingIn(BaseModel):
    shot_number: Optional[str] = None
    avg_weight_g: Num = None
    trays_failed: Num = None
    remarks: Optional[str] = None


class PinholeTestSaveIn(BaseModel):
    save_mode: Literal["draft", "final"]
    container_number: Optional[str] = None
    remarks: Optional[str] = None
    readings: list[PinholeReadingIn] = []


class IpqcAttachmentOut(BaseModel):
    id: uuid.UUID
    filename: str
    content_type: Optional[str] = None
    size_bytes: Optional[int] = None
    public_url: Optional[str] = None
    uploaded_by_name: Optional[str] = None
    created_at: Optional[datetime] = None


class IpqcTestEventOut(BaseModel):
    id: uuid.UUID
    action: str
    status_after: Optional[str] = None
    detail: Optional[str] = None
    user_name: Optional[str] = None
    created_at: Optional[datetime] = None


class BurstReadingOut(BaseModel):
    sr: int
    sealing_temp_c: Optional[Decimal] = None
    sealing_time_s: Optional[Decimal] = None
    burst_inhg: Optional[Decimal] = None
    result: Optional[str] = None


class PinholeReadingOut(BaseModel):
    sr: int
    shot_number: Optional[str] = None
    avg_weight_g: Optional[Decimal] = None
    trays_failed: Optional[int] = None
    remarks: Optional[str] = None
    result: Optional[str] = None


class IpqcTestCommonOut(BaseModel):
    id: uuid.UUID
    production_run_id: uuid.UUID
    run_number: Optional[str] = None
    machine_id: uuid.UUID
    machine_code: str
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    shift: Optional[str] = None
    production_date: Optional[str] = None
    test_number: int
    container_number: Optional[str] = None
    remarks: Optional[str] = None
    status: str
    fail_count: int = 0
    tested_at: Optional[datetime] = None
    recorded_by_name: Optional[str] = None
    updated_by_name: Optional[str] = None
    updated_at: Optional[datetime] = None
    attachments: list[IpqcAttachmentOut] = []
    events: list[IpqcTestEventOut] = []
    created: bool = False  # true only on the response that actually created the row


class BurstTestOut(IpqcTestCommonOut):
    undetermined_count: int = 0
    readings: list[BurstReadingOut] = []


class PinholeTestOut(IpqcTestCommonOut):
    sku_weight: Optional[str] = None
    readings: list[PinholeReadingOut] = []


class IpqcTestListItem(BaseModel):
    id: uuid.UUID
    run_number: Optional[str] = None
    production_run_id: uuid.UUID
    machine_code: str
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    shift: Optional[str] = None
    test_number: int
    container_number: Optional[str] = None
    status: str
    reading_count: int = 0
    attachment_count: int = 0
    tested_at: Optional[datetime] = None
    recorded_by_name: Optional[str] = None


class IpqcTestListOut(BaseModel):
    items: list[IpqcTestListItem]
    matched_count: int


class IpqcRunMachineOut(BaseModel):
    machine_id: uuid.UUID
    machine_code: str
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None


class IpqcRunOptionOut(BaseModel):
    production_run_id: uuid.UUID
    run_number: str
    shipment_number: Optional[str] = None
    shift: Optional[str] = None
    production_date: Optional[str] = None
    sku_code: Optional[str] = None
    sku_version: Optional[str] = None
    # Lamination machines used on the run. Empty => the user picks from `all_machines`.
    machines: list[IpqcRunMachineOut] = []
    all_machines: list[IpqcRunMachineOut] = []
