import uuid
from datetime import datetime

from sqlalchemy import (
    Column, String, Text, Boolean, Numeric, DateTime, Date, ForeignKey, Integer, UniqueConstraint, text
)
from sqlalchemy.dialects.postgresql import UUID, JSONB
from sqlalchemy.orm import relationship

from app.db.session import Base
from app.core.product import current_unit


def gen_uuid():
    return uuid.uuid4()



class ProductScoped:
    """Marker for tables that belong to one working unit (Factory or US
    Factory). `product` defaults to the unit of the request creating the row,
    and every ORM query only sees the current unit's rows -- see
    app/db/product_scope.py and migration 0048."""
    product = Column(Text, nullable=False, default=current_unit)


class AppUser(Base):
    __tablename__ = "app_users"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    auth_user_id = Column(UUID(as_uuid=True), nullable=True)
    email = Column(Text, nullable=False, unique=True)
    full_name = Column(Text, nullable=False)
    is_active = Column(Boolean, nullable=False, default=True)
    is_admin = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    permissions = relationship("ModulePermission", back_populates="user")


class ModulePermission(Base):
    __tablename__ = "module_permissions"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    user_id = Column(UUID(as_uuid=True), ForeignKey("app_users.id", ondelete="CASCADE"), nullable=False)
    module = Column(Text, nullable=False)
    can_view = Column(Boolean, nullable=False, default=True)
    can_create = Column(Boolean, nullable=False, default=False)
    can_edit = Column(Boolean, nullable=False, default=False)
    can_delete = Column(Boolean, nullable=False, default=False)
    can_approve = Column(Boolean, nullable=False, default=False)
    can_fill_section = Column(Boolean, nullable=False, default=False)

    user = relationship("AppUser", back_populates="permissions")

    __table_args__ = (UniqueConstraint("user_id", "module"),)


class PortfolioAccess(Base):
    """Portfolio-level access gate (migration 0043) -- which top-level
    product(s) ("factory" / "falcon") a signed-in email may open, shown
    as the post-login picker. Keyed by email, not app_users.id, on purpose:
    an email with only Factory access may never get an app_users row in
    this database at all (this database only runs the Falcon app), so
    this can't be another boolean column on app_users. See
    app/api/portfolio_access.py."""
    __tablename__ = "portfolio_access"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    email = Column(Text, nullable=False, unique=True)
    access_factory = Column(Boolean, nullable=False, default=False)
    access_falcon = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)


class DisplayIdCounter(Base):
    """Backing store for app.domain.id_counters.next_seq -- one row per
    distinct sequence this app hands out (see that module's docstring for
    the counter_key convention). Not read directly anywhere else; every
    caller goes through next_seq()'s atomic UPSERT."""
    __tablename__ = "display_id_counters"
    counter_key = Column(Text, primary_key=True)
    next_value = Column(Integer, nullable=False, default=1)


class SkuCode(ProductScoped, Base):
    __tablename__ = "sku_codes"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    code = Column(Text, nullable=False, unique=True)
    description = Column(Text, nullable=True)  # full name, e.g. "Cirkla Fiber Overwrap 3P Tray - Processor" (0049)
    category = Column(Text, nullable=False)
    description = Column(Text, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True)
    # Section 11 -- admin-supplied 5-digit "SKU number" used as the first
    # segment of the FG Storage Batch Code. Nullable: the real mapping is
    # "to be supplied later" per the task -- batch_code_service falls back
    # to a placeholder until this is populated.
    batch_number = Column(Text, nullable=True)
    # Section 11 (correction) -- a genuinely separate, alphanumeric "SKU Code"
    # field, distinct from both `code` (SKU Name) and `batch_number` (numeric
    # -only, FG Storage Batch Code segment). Nullable/optional, same pattern
    # as batch_number.
    sku_code = Column(Text, nullable=True)
    # 2026-09-30 (migration 0077) -- fallback unit for this SKU's Zoho-synced
    # Goods Receipt lines, used only when Zoho's own line carries no usable
    # unit (an empty "unit" field on the Zoho Item, not just an unrecognized
    # value). Zoho's own unit always wins when it sends one.
    default_unit = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    # cascade="all, delete-orphan" so deleting a SkuCode via the ORM (see
    # app/api/skus.py delete_sku) issues real DELETEs for its versions
    # instead of SQLAlchemy's default of trying to null out each version's
    # NOT NULL sku_code_id -- which would raise an IntegrityError and make
    # deleting an otherwise-unreferenced SKU fail every time it has any
    # versions at all.
    versions = relationship("SkuVersion", back_populates="sku_code", cascade="all, delete-orphan")


class SkuVersion(Base):
    __tablename__ = "sku_versions"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id", ondelete="CASCADE"), nullable=False)
    version = Column(Text, nullable=False)
    is_active = Column(Boolean, nullable=False, default=True)
    # Production Details reference attributes (migration 0013) -- entered
    # once per SKU Version via the SKU Names admin screen, then read
    # (never re-entered) by every Production record that uses this
    # version, matching the prototype's SKU_PRODUCTION_DETAILS lookup.
    # Written exclusively via direct Supabase (Phase 1), same as every
    # other SkuVersion column -- not read or written anywhere in FastAPI.
    prod_weight = Column(Text, nullable=True)
    prod_pcs_per_sleeve = Column(Text, nullable=True)
    prod_sleeve_per_case = Column(Text, nullable=True)
    prod_total_pcs_per_pallet = Column(Integer, nullable=True)
    prod_total_pallets = Column(Integer, nullable=True)
    prod_target_shots = Column(Text, nullable=True)
    prod_pad_type = Column(Text, nullable=True)
    prod_pad_color = Column(Text, nullable=True)
    prod_case_type = Column(Text, nullable=True)
    # Completes the prototype's SKU_PRODUCTION_DETAILS lookup (migration
    # 0015) -- these two weren't needed by Production but IPQC's
    # autopopulation (Dimensions of Pad, Absorption Rate) reads them from
    # the exact same per-SKU-Version reference data.
    prod_dimensions = Column(Text, nullable=True)
    prod_absorption_rate = Column(Text, nullable=True)
    # Migration 0086 -- Falcon lamination-machine attributes, entered
    # once on the SKU Names screen and auto-populated on Production.
    prod_mould_number = Column(Text, nullable=True)
    prod_design = Column(Text, nullable=True)
    prod_liner_thickness = Column(Text, nullable=True)
    # 2026-09-25 -- Packing List packaging specs (migration 0058), same
    # "entered once via the SKU Names admin screen" reference-data
    # convention as the prod_* columns above. Trays/Combo on the printed
    # packing list is derived (prod_pcs_per_sleeve x prod_sleeve_per_case)
    # rather than stored again here.
    hs_code = Column(Text, nullable=True)
    case_size = Column(Text, nullable=True)

    sku_code = relationship("SkuCode", back_populates="versions")

    __table_args__ = (UniqueConstraint("sku_code_id", "version"),)


class Vendor(ProductScoped, Base):
    """Vendor master data for the Inward Vehicle Inspection "Vendor Name"
    field, scoped per category (tray/pad/polybag/cfb/glue) since a vendor
    that supplies Padding material may be irrelevant to Glue, etc. Managed
    from a dedicated Vendors admin screen rather than typed freehand on
    every inspection, so the list stays clean and consistent."""
    __tablename__ = "vendors"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    category = Column(Text, nullable=False)
    name = Column(Text, nullable=False)
    # 2-letter country code (e.g. "CN", "US") -- the country this vendor
    # ships/packs from. Drives the country prefix on RM pallet display_ids
    # generated from this vendor's Inward QC (see qr_generation_service).
    country = Column(Text, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    __table_args__ = (UniqueConstraint("category", "name"),)


class Customer(ProductScoped, Base):
    """Customer master data for Goods Outward's "Customer / Recipient"
    field (2026-09-24) -- same admin-managed-list pattern as Vendor/Machine
    above, replacing what used to be a freehand text input on Customer
    Shipment / Goods Outward. customer_shipments.customer stays a plain
    text snapshot (not a foreign key), so renaming/deactivating a customer
    here never rewrites an already-created shipment's history."""
    __tablename__ = "customers"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    name = Column(Text, nullable=False)
    is_active = Column(Boolean, nullable=False, default=True)
    # 2026-09-25 -- Packing List's "Address" row, and the default starting
    # value for "Ship To" on every shipment for this customer (migration
    # 0058). Nullable; filled in from the Customers admin screen.
    address = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    __table_args__ = (UniqueConstraint("product", "name"),)


class Machine(ProductScoped, Base):
    """Machine master data for Material Consumption / Production, following
    the exact same admin-managed-list pattern as Vendor (see Vendor above)
    rather than the prototype's hardcoded MACHINES array duplicated in
    several places in its markup."""
    __tablename__ = "machines"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    code = Column(Text, nullable=False, unique=True)
    is_active = Column(Boolean, nullable=False, default=True)
    # Section 11 -- admin-supplied 2-digit "machine number" used as the
    # M<nn> segment of the FG Storage Batch Code. Nullable, populated later.
    batch_number = Column(Text, nullable=True)
    # Migration 0086 -- Falcon: lamination / trimming / padding, and the
    # machine's own target number of shots. Both nullable (legacy machines
    # have neither and behave exactly as before).
    machine_type = Column(Text, nullable=True)
    target_shots = Column(Integer, nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)


class InwardVehicleInspection(ProductScoped, Base):
    __tablename__ = "inward_vehicle_inspections"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    shipment_number = Column(Text, nullable=False)
    is_auto_shipment_number = Column(Boolean, nullable=False, default=False)
    category = Column(Text, nullable=False)
    truck_number = Column(Text, nullable=True)
    container_number = Column(Text, nullable=True)
    vendor_name = Column(Text, nullable=True)
    # Migration 0066 -- set only when this inspection was opened from
    # Factory's own Goods Receipt "Inward" / "Inward remaining" action
    # (never by Falcon's own Vehicle Inspection flow). Migration 0068
    # relaxed the plain unique constraint this column started with to a
    # partial unique index (source_goods_receipt_entry_id, enforced in SQL)
    # scoped to status <> 'approved': only one inspection may be IN
    # PROGRESS for a given entry at a time -- re-clicking "Inward"/"Inward
    # remaining" resumes that one instead of creating a second -- but once
    # it's approved, a fresh inspection can be opened for the entry's next
    # delivery, so an entry accumulates one approved inspection per
    # delivery over its lifetime. See goods_receipt's GrInwardWizard.tsx and
    # this file's product-scoping note just below (ProductScoped): this is
    # also the first time this table is ever written from Factory, hence
    # the mixin.
    source_goods_receipt_entry_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipt_entries.id"), nullable=True)
    # Nullable FK alongside vendor_name (see migration 0010): vendor_name
    # stays the permanent display snapshot; vendor_id is the real
    # relationship, resolved at write time from the same vendors dropdown
    # the UI already sources vendor_name from, so downstream lookups (RM
    # pallet country resolution) don't have to re-match text at read time.
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id"), nullable=True)
    invoice_number = Column(Text, nullable=True)
    transporter_name = Column(Text, nullable=True)
    seal_number = Column(Text, nullable=True)
    # Migration 0097 -- Factory Inward: trays per pallet / per container (40HQ), prefilled from the Zoho PO, editable.
    trays_per_pallet = Column(Numeric, nullable=True)
    trays_per_container = Column(Numeric, nullable=True)
    total_quantity = Column(Numeric, nullable=True)
    inspection_passed_quantity = Column(Text, nullable=True)
    remarks = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="draft")
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    updated_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    vendor = relationship("Vendor", foreign_keys=[vendor_id])
    source_goods_receipt_entry = relationship("GoodsReceiptEntry")
    line_items = relationship(
        "InwardVehicleInspectionLineItem", back_populates="inspection",
        cascade="all, delete-orphan", order_by="InwardVehicleInspectionLineItem.sort_order",
    )
    images = relationship(
        "InwardVehicleInspectionImage", back_populates="inspection",
        cascade="all, delete-orphan", order_by="InwardVehicleInspectionImage.sort_order",
    )
    checklist_answers = relationship(
        "InwardVehicleInspectionChecklistAnswer", back_populates="inspection",
        cascade="all, delete-orphan",
    )


class InwardVehicleInspectionLineItem(Base):
    __tablename__ = "inward_vehicle_inspection_line_items"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inspection_id = Column(UUID(as_uuid=True), ForeignKey("inward_vehicle_inspections.id", ondelete="CASCADE"), nullable=False)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    quantity = Column(Numeric, nullable=False, default=0)
    # "Pallets" | "Kgs" | "Units" -- migration 0031, so a bare quantity
    # number is never ambiguous. Defaults 'Pallets' (this factory's
    # dominant unit); genuinely user-editable via the same line item row.
    unit = Column(Text, nullable=False, default="Pallets")
    sort_order = Column(Integer, nullable=False, default=0)

    inspection = relationship("InwardVehicleInspection", back_populates="line_items")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")


class InwardVehicleInspectionImage(Base):
    __tablename__ = "inward_vehicle_inspection_images"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inspection_id = Column(UUID(as_uuid=True), ForeignKey("inward_vehicle_inspections.id", ondelete="CASCADE"), nullable=False)
    image_type = Column(Text, nullable=False)
    storage_path = Column(Text, nullable=False)
    public_url = Column(Text, nullable=True)
    ocr_extracted_value = Column(Text, nullable=True)
    ocr_confidence = Column(Numeric, nullable=True)
    ocr_status = Column(Text, nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    inspection = relationship("InwardVehicleInspection", back_populates="images")


class ChecklistItem(ProductScoped, Base):
    # Migration 0066 -- per-unit master data (same treatment as Vendors/SKU
    # Names/Machines): Factory's own 7-item Inward Inspection checklist is a
    # different list from Falcon's original 8, not a shared one. The
    # ProductScoped mixin's automatic query filtering (product_scope.py) is
    # what makes vehicle_inspection_service.get_active_checklist_items()
    # transparently return only the current unit's own items.
    __tablename__ = "inward_vehicle_inspection_checklist_items"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    label = Column(Text, nullable=False)
    sort_order = Column(Integer, nullable=False, default=0)
    is_active = Column(Boolean, nullable=False, default=True)
    # False only for "Vehicle arrived within scheduled time window"
    # (migration 0022) -- an informational-only question whose answer must
    # never affect Approved/Hold status or block submission. True for every
    # other item, which keep behaving exactly as before.
    affects_status = Column(Boolean, nullable=False, default=True)


class InwardVehicleInspectionChecklistAnswer(Base):
    __tablename__ = "inward_vehicle_inspection_checklist_answers"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inspection_id = Column(UUID(as_uuid=True), ForeignKey("inward_vehicle_inspections.id", ondelete="CASCADE"), nullable=False)
    checklist_item_id = Column(UUID(as_uuid=True), ForeignKey("inward_vehicle_inspection_checklist_items.id"), nullable=False)
    answer = Column(Text, nullable=True)

    inspection = relationship("InwardVehicleInspection", back_populates="checklist_answers")
    checklist_item = relationship("ChecklistItem")

    __table_args__ = (UniqueConstraint("inspection_id", "checklist_item_id"),)


class InwardQcRecord(Base):
    __tablename__ = "inward_qc_records"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    shipment_number = Column(Text, nullable=False)
    is_auto_shipment_number = Column(Boolean, nullable=False, default=False)
    category = Column(Text, nullable=False)
    status = Column(Text, nullable=False, default="pending")
    linked_vehicle_inspection_id = Column(UUID(as_uuid=True), ForeignKey("inward_vehicle_inspections.id"), nullable=True)
    vendor_name = Column(Text, nullable=True)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id"), nullable=True)
    quantity = Column(Numeric, nullable=True)
    quantity_label = Column(Text, nullable=True)
    # "Pallets" | "Kgs" | "Units" -- migration 0031. Distinct from
    # quantity_label above (which names WHAT is being counted, e.g. "Number
    # of pads to be checked") -- this is the actual unit the quantity
    # number is denominated in.
    quantity_unit = Column(Text, nullable=False, default="Pallets")
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    coa_storage_path = Column(Text, nullable=True)
    coa_filename = Column(Text, nullable=True)
    conclusion_or_suggestions = Column(Text, nullable=True)
    sampling_sample_size = Column(Text, nullable=True)
    sampling_upper_limit = Column(Text, nullable=True)
    sampling_note = Column(Text, nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    updated_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)
    submitted_at = Column(DateTime(timezone=True), nullable=True)
    # 2026-10-14 (migration 0082) -- Falcon's Goods Receipt entry this
    # record was created for (gr_ensure_qc). Null for every record created
    # the old way (Tray QC from an approved Vehicle Inspection, or manually).
    # One QC per entry, enforced by a partial unique index.
    source_goods_receipt_entry_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipt_entries.id"), nullable=True)

    vehicle_inspection = relationship("InwardVehicleInspection")
    source_goods_receipt_entry = relationship("GoodsReceiptEntry", foreign_keys=[source_goods_receipt_entry_id])
    vendor = relationship("Vendor", foreign_keys=[vendor_id])
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    fgtray_answers = relationship(
        "InwardQcFgtrayCriteriaAnswer", back_populates="inward_qc", cascade="all, delete-orphan",
    )
    attribute_values = relationship(
        "InwardQcAttributeValue", back_populates="inward_qc", cascade="all, delete-orphan",
    )
    line_item_snapshots = relationship(
        "InwardQcLineItemSnapshot", back_populates="inward_qc",
        cascade="all, delete-orphan", order_by="InwardQcLineItemSnapshot.sort_order",
    )


class InwardQcFgtrayCriterion(Base):
    __tablename__ = "inward_qc_fgtray_criteria"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    label = Column(Text, nullable=False)
    sort_order = Column(Integer, nullable=False, default=0)
    is_active = Column(Boolean, nullable=False, default=True)


class InwardQcFgtrayCriteriaAnswer(Base):
    __tablename__ = "inward_qc_fgtray_criteria_answers"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inward_qc_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_records.id", ondelete="CASCADE"), nullable=False)
    criteria_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_fgtray_criteria.id"), nullable=False)
    answer = Column(Text, nullable=True)
    remarks = Column(Text, nullable=True)

    inward_qc = relationship("InwardQcRecord", back_populates="fgtray_answers")
    criteria = relationship("InwardQcFgtrayCriterion")

    __table_args__ = (UniqueConstraint("inward_qc_id", "criteria_id"),)


class InwardQcAttributeDefinition(Base):
    __tablename__ = "inward_qc_attribute_definitions"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    category = Column(Text, nullable=False)
    label = Column(Text, nullable=False)
    field_type = Column(Text, nullable=False)
    options_json = Column(JSONB, nullable=True)
    is_required = Column(Boolean, nullable=False, default=False)
    sort_order = Column(Integer, nullable=False, default=0)
    is_active = Column(Boolean, nullable=False, default=True)
    # India report forms (migration 0084): the printed report's own columns.
    description = Column(Text, nullable=True)
    tolerance = Column(Text, nullable=True)
    defect_type = Column(Text, nullable=True)        # Critical | Major | Minor
    inspection_method = Column(Text, nullable=True)
    acceptable_limit = Column(Text, nullable=True)   # defect rows (RM Tray)
    section = Column(Text, nullable=False, default="attribute")  # attribute | defect
    lot_role = Column(Text, nullable=True)           # lot_qty | qty_per_pallet
    auto_source = Column(Text, nullable=True)


class InwardQcAttributeValue(Base):
    __tablename__ = "inward_qc_attribute_values"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inward_qc_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_records.id", ondelete="CASCADE"), nullable=False)
    attribute_definition_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_attribute_definitions.id"), nullable=False)
    value = Column(Text, nullable=True)

    inward_qc = relationship("InwardQcRecord", back_populates="attribute_values")
    attribute_definition = relationship("InwardQcAttributeDefinition")

    __table_args__ = (UniqueConstraint("inward_qc_id", "attribute_definition_id"),)


class InwardQcSamplingPlanTier(Base):
    __tablename__ = "inward_qc_sampling_plan_tiers"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    category = Column(Text, nullable=False)
    qty_label = Column(Text, nullable=False)
    min_qty = Column(Numeric, nullable=False, default=0)
    max_qty = Column(Numeric, nullable=True)
    sample_size = Column(Integer, nullable=False)
    upper_limit = Column(Integer, nullable=True)
    note = Column(Text, nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)


class InwardQcLineItemSnapshot(Base):
    __tablename__ = "inward_qc_line_item_snapshots"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inward_qc_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_records.id", ondelete="CASCADE"), nullable=False)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    quantity = Column(Numeric, nullable=False, default=0)
    sort_order = Column(Integer, nullable=False, default=0)

    inward_qc = relationship("InwardQcRecord", back_populates="line_item_snapshots")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")


class ProductionRun(ProductScoped, Base):
    """
    Minimal Production Run entity — added strictly to give FG QR Generation a
    real upstream source relationship, mirroring the prototype's PROD_RECORDS
    shape. The full Production/IPQC/Material Allocation modules were not
    requested and are intentionally not built here.
    """
    __tablename__ = "production_runs"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    run_number = Column(Text, nullable=False, unique=True)
    shipment_number = Column(Text, nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    category = Column(Text, nullable=False, default="fgtray")
    total_fg_pallets = Column(Integer, nullable=False, default=0)
    shift = Column(Text, nullable=True)
    # Added for Material Consumption: a run is found-or-created by
    # (production_date, shift) -- NOT machine -- so multiple Material
    # Consumption records on different machines for the same date/shift
    # attach to the one run (see ProductionRunMachine below).
    production_date = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="approved")
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    # Rejection Classification (migration 0013) -- editable Production-
    # specific data, matches prodCollectRecord's rc.* / PROD_RECORDS'
    # rejectionClassification exactly. Saved atomically together with
    # total_fg_pallets and the wastage list by production.py's save route.
    rejection_damage = Column(Numeric, nullable=False, default=0)
    rejection_misplaced_glue = Column(Numeric, nullable=False, default=0)
    rejection_misplaced_pad = Column(Numeric, nullable=False, default=0)
    rejection_glue_on_pad = Column(Numeric, nullable=False, default=0)
    rejection_pad_placement_direction = Column(Numeric, nullable=False, default=0)
    rejection_adhesion_issue = Column(Numeric, nullable=False, default=0)
    # Who actually filled in and saved the editable fields above (migration
    # 0014) -- distinct from created_by, which is whoever's Material
    # Consumption save auto-created this run. A run can sit Pending for a
    # while before a (possibly different) user opens and completes it.
    completed_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    completed_at = Column(DateTime(timezone=True), nullable=True)
    # Falcon Daily Quality Checks (migration 0089) -- Vision Inspection 1/2
    # counts; NULL = not entered. Totals / Rejection % are derived in the app.
    vi1_pass = Column(Integer, nullable=True)
    vi1_reject = Column(Integer, nullable=True)
    vi1_recheck_pass = Column(Integer, nullable=True)
    vi1_recheck_reject = Column(Integer, nullable=True)
    vi2_pass = Column(Integer, nullable=True)
    vi2_reject = Column(Integer, nullable=True)
    vi2_recheck_pass = Column(Integer, nullable=True)
    vi2_recheck_reject = Column(Integer, nullable=True)

    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    machines = relationship("ProductionRunMachine", back_populates="production_run", cascade="all, delete-orphan")
    material_consumptions = relationship("MaterialConsumption", back_populates="production_run")
    ipqc_record = relationship("IpqcRecord", back_populates="production_run", uselist=False)
    # 2026-09-17: no longer uselist=False -- a Production Run can now have
    # MANY RqcRecords (one per activity, see RqcRecord's class docstring),
    # not just one. Kept ordered oldest-first for the handful of legacy
    # call sites (api/fg_qr.py's manual "from Production Run" escape hatch,
    # qr_generation_service's pre-migration-0039 whole-run path) that read
    # a single "the" RQC record off a run -- those now take the most
    # recent (`rqc_records[-1]`) as their best-effort "current" record.
    rqc_records = relationship("RqcRecord", back_populates="production_run", order_by="RqcRecord.created_at")
    wastage_entries = relationship(
        "ProductionWastageEntry", back_populates="production_run",
        cascade="all, delete-orphan", order_by="ProductionWastageEntry.sort_order",
    )
    completed_by_user = relationship("AppUser", foreign_keys=[completed_by])


class ProductionRunMachine(Base):
    """Join table: a Production Run can span multiple machines (each
    contributed by a different Material Consumption record on the same
    date+shift); a machine can appear on many runs over time."""
    __tablename__ = "production_run_machines"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id", ondelete="CASCADE"), nullable=False)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=False)

    production_run = relationship("ProductionRun", back_populates="machines")
    machine = relationship("Machine")

    __table_args__ = (UniqueConstraint("production_run_id", "machine_id"),)


class ProductionWastageEntry(Base):
    """Repeatable Wastage entry (Trays, Machine, Reason) tied to one
    Production Run, matching the prototype's prodWastageEntries list.
    Writes go exclusively through FastAPI's production save endpoint;
    reads go direct-to-Supabase (migration 0013)."""
    __tablename__ = "production_wastage_entries"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id", ondelete="CASCADE"), nullable=False)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=True)
    trays = Column(Numeric, nullable=True)
    reason = Column(Text, nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    production_run = relationship("ProductionRun", back_populates="wastage_entries")
    machine = relationship("Machine")


class IpqcRecord(ProductScoped, Base):
    """
    IPQC (In-Process Quality Control) -- auto-created (never duplicated) the
    moment its Production Run's first Material Consumption record is
    finalized (see material_consumption_service.find_or_create_ipqc),
    exactly mirroring the prototype's maFindOrCreateIpqc / linkId dedup.

    One IPQC record per Production Run used to be enforced by a DB-level
    unique constraint on production_run_id; as of migration 0029 that
    constraint is gone, because IPQC can now ALSO be created manually (see
    "+ New Record" / ipqc_service.create_ipqc), which may leave
    production_run_id null (no matching Shipment Number yet) or, rarely,
    non-unique. The AUTO-creation path's own "one record per run" invariant
    is unchanged and still enforced in application code, by
    material_consumption_service.find_or_create_ipqc's find-before-create
    query -- exactly the same pattern Production Run itself already uses to
    dedup by (date, shift) without a DB constraint.

    Fields below split the same way as Production's editable-fields work:
    shipment_number/batch_code/manufacturer/pad_color/weight/dimensions/
    absorption_rate are autopopulated at creation from the source Material
    Consumption + SKU Version and never re-entered (locked in the
    prototype's IPQC_LOCKABLE_IDS) when auto-created; a manually created
    record instead seeds shipment_number from user input (see
    ipqc_service.create_ipqc, mirroring rqc_service.create_rqc). shift_incharge
    and the check blocks (ipqc_check_blocks) are genuinely user-entered
    either way, saved atomically via FastAPI's PUT /api/v1/ipqc-records/{id}.
    """
    __tablename__ = "ipqc_records"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id", ondelete="SET NULL"), nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    shift = Column(Text, nullable=True)
    production_date = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="pending")
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    # Autopopulated from Material Consumption / SKU Version at creation --
    # locked/read-only in the UI, matching IPQC_LOCKABLE_IDS in the prototype.
    shipment_number = Column(Text, nullable=True)
    batch_code = Column(Text, nullable=True)
    manufacturer = Column(Text, nullable=True)
    pad_color = Column(Text, nullable=True)
    weight = Column(Text, nullable=True)
    dimensions = Column(Text, nullable=True)
    absorption_rate = Column(Text, nullable=True)
    # User-entered, editable regardless of source (not in IPQC_LOCKABLE_IDS).
    shift_incharge = Column(Text, nullable=True)

    production_run = relationship("ProductionRun", back_populates="ipqc_record")
    check_blocks = relationship(
        "IpqcCheckBlock", back_populates="ipqc_record",
        cascade="all, delete-orphan", order_by="IpqcCheckBlock.sort_order",
    )


class IpqcCheckBlock(Base):
    """One IPQC inspection block ("Check Time: HH:MM" card in the
    prototype) -- a record can have several, added via '+ Add Another
    Record'. check_time is stamped once at creation (server time), never
    user-edited afterward, matching the prototype (no oninput handler on
    block.time). overall_result is a free-text field the user types,
    exactly like the prototype's #ipqc-*-overall input -- never computed."""
    __tablename__ = "ipqc_check_blocks"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    ipqc_record_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_records.id", ondelete="CASCADE"), nullable=False)
    check_time = Column(Text, nullable=True)
    overall_result = Column(Text, nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    ipqc_record = relationship("IpqcRecord", back_populates="check_blocks")
    defects = relationship(
        "IpqcBlockDefect", back_populates="block",
        cascade="all, delete-orphan", order_by="IpqcBlockDefect.defect_sr",
    )


class IpqcBlockDefect(Base):
    """One defect row's Failure count + Reason within one check block.
    defect_sr matches the prototype's fixed IPQC_DEFECTS list (sr 1, 2, 3,
    6, 7, 8, 9, 10 -- the type/classification/method text is static
    reference data, not stored per record, same as Production's Rejection
    Classification labels). Result (OK / NOT OK) is never stored -- it's
    computed from failure (0 = OK, >=1 = NOT OK), matching
    ipqcRecalcResult exactly."""
    __tablename__ = "ipqc_block_defects"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    block_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_check_blocks.id", ondelete="CASCADE"), nullable=False)
    defect_sr = Column(Integer, nullable=False)
    failure = Column(Numeric, nullable=True)
    reason = Column(Text, nullable=True)

    block = relationship("IpqcCheckBlock", back_populates="defects")

    __table_args__ = (UniqueConstraint("block_id", "defect_sr"),)


class RqcRecord(ProductScoped, Base):
    """
    RQC (Final Quality Control) -- created MANUALLY only, via "+ New Record"
    (see app/api/rqc.py's POST route / rqc_service.create_rqc). Shipment
    Number is the user-entered business key (unique at the DB level --
    rqc_records_shipment_number_key below) that links this record to
    Production and IPQC: at creation, rqc_service.create_rqc looks up the
    IPQC record already carrying this same shipment_number (IPQC's own
    shipment_number is itself a locked-in snapshot from Material
    Consumption) and, when one exists, reuses its real UUID relationships
    (production_run_id, ipqc_record_id) and SKU snapshot -- never creating a
    duplicate Production/IPQC record, and never required to find a match
    (a shipment number entered before its IPQC record exists is still a
    valid, linkable-later RQC record).

    production_run_id is therefore nullable, and (as of 2026-09-17) neither
    it nor shipment_number is unique any more: RQC moved from "one record
    per Shipment Number" (with many approval-activity child rows
    underneath) to "one record per ACTIVITY" -- a fresh batch of pallets
    tested and (partially) approved on a given date/machine/shift. The same
    Shipment Number legitimately gets a brand-new RqcRecord every time more
    pallets are generated and tested, rather than a new RqcApprovalEntry
    row under one shared record (see RqcApprovalEntry's own docstring --
    that ledger now only serves records created before this change).

    The quality gate between IPQC and FG QR Generation: only once *this*
    record's own status is 'approved' -- via its own save route, after its
    own inspection requirements are completed -- does an FG QR Generation
    batch get created for THIS record's own approved pallets
    (qr_generation_service.get_or_create_fg_qr_for_rqc_record).

    sku_code/version are autopopulated at creation from the matched IPQC
    record when one exists, and never re-entered. Manufacturer has no
    upstream source in this app and is always the fixed
    RQC_MANUFACTURER_PLACEHOLDER value ("Cirkla INC") -- no longer
    user-entered (was, until 2026-09-17).

    machine_id/shift/pallets_tested (2026-09-17, "Page 2"/"Page 3" of the
    RQC wizard): this activity's own Machine (scoped in the UI to the
    linked Production Run's actual machines), Shift, and Number of Pallets
    TESTED -- distinct from fg_pallets_generated below, which is how many
    of those tested pallets were actually APPROVED (e.g. 4 tested, 3
    approved). machine_id/shift default-suggest from the linked Production
    Run in the UI but are stored explicitly per record, since different
    activities on the same shipment can span different shifts/machines.

    fg_pallets_generated (migration 0030) is "Number of FG Pallets
    Generated", entered at the top of THIS form -- it replaced
    production_runs.total_fg_pallets as the source of truth for FG QR
    Generation's quantity (Production no longer collects this input at
    all). It is genuinely user-editable, seeded at creation with whatever
    the linked Production Run's total_fg_pallets already held (a
    best-effort default only, for continuity with any pre-existing data --
    once set here, this column is what every downstream reader uses).
    """
    __tablename__ = "rqc_records"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id", ondelete="SET NULL"), nullable=True)
    ipqc_record_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_records.id"), nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    # No longer unique as of 2026-09-17 -- see class docstring. Indexed
    # (idx_rqc_records_shipment_number, migration 0041) since it's still
    # the lookup key for the IPQC/Production Run fallback and for COA.
    shipment_number = Column(Text, nullable=False)
    manufacturer = Column(Text, nullable=True)
    # 2026-09-17 -- this activity's own machine/shift/date (see class
    # docstring). activity_date follows the same "text, ISO YYYY-MM-DD"
    # convention as production_date/entry_date elsewhere in this app.
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=True)
    shift = Column(Text, nullable=True)
    activity_date = Column(Text, nullable=True)
    pallets_tested = Column(Integer, nullable=True)
    # Free-text summary field, genuinely user-entered -- never computed,
    # matching the prototype's #rqc-f-overall-result exactly (separate from
    # `status`, which IS computed from the defect grid below).
    overall_result = Column(Text, nullable=True)
    fg_pallets_generated = Column(Integer, nullable=True)
    # Section 11 -- brand-new field, manually entered on this form (never
    # derived from the logged-in user or anywhere else). The T<value>
    # segment of the FG Storage Batch Code.
    table_person_number = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="pending")
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    production_run = relationship("ProductionRun", back_populates="rqc_records")
    ipqc_record = relationship("IpqcRecord")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    machine = relationship("Machine")
    defect_results = relationship(
        "RqcDefectResult", back_populates="rqc_record",
        cascade="all, delete-orphan", order_by="RqcDefectResult.defect_sr",
    )
    coa_observations = relationship(
        "RqcCoaObservation", back_populates="rqc_record",
        cascade="all, delete-orphan",
    )
    machine_allocations = relationship(
        "RqcMachineAllocation", back_populates="rqc_record", cascade="all, delete-orphan",
    )
    # Migration 0039 -- RQC's incremental-approval redesign. RqcRecord stays
    # ONE row per Shipment Number (created manually, never recreated per MC/
    # Production run -- see the class docstring above); this is now the
    # ledger of every separate approval activity recorded against it. See
    # RqcApprovalEntry's own docstring for why this exists as a real child
    # table instead of just editing fg_pallets_generated in place.
    approval_entries = relationship(
        "RqcApprovalEntry", back_populates="rqc_record", cascade="all, delete-orphan",
        order_by="RqcApprovalEntry.entry_date",
    )


class RqcApprovalEntry(Base):
    """
    Migration 0039 -- one row per incremental RQC approval activity for a
    Shipment Number. Per the task's explicit example: the same shipment can
    have RQC activity on multiple dates by different operators (today
    Operator A approves 4 pallets, tomorrow Operator B approves 3 more, the
    day after Operator C approves 5 more) -- each is its own fact, never
    collapsed into or overwriting one cumulative total. RqcRecord.
    fg_pallets_generated is kept in sync as a denormalized SUM of every
    entry's approved_pallets (see rqc_service.create_approval_entry) purely
    for cheap display/backward compatibility -- entries here are the real
    source of truth.

    Each entry independently drives its own FG QR Generation batch (see
    qr_generation_service.get_or_create_fg_qr_for_rqc_approval_entry),
    keyed for idempotency on THIS entry's id (QrGenerationRecord.
    source_rqc_approval_entry_id, partial-unique) -- never on the Shipment
    Number or the whole RqcRecord, so a later entry for the same shipment
    creates its OWN additional batch/pallets instead of colliding with or
    regenerating an earlier entry's already-issued pallets. Entries are
    immutable once created (no edit route) -- exactly matching "do not
    overwrite the previous approved quantity."

    operator_user_id is the person who saved this entry (auto-stamped from
    the authenticated user, same convention as ProductionRun.completed_by/
    IpqcRecord equivalents elsewhere) -- never a free-text name field.
    table_person_number defaults to the parent RqcRecord's own value (kept
    there as a convenience "last used" default for the next entry's form)
    but each entry keeps its own copy, since the FG Storage Batch Code
    needs whichever value was actually in effect for the specific pallets
    THIS entry releases -- never recomputed later even if the record-level
    default subsequently changes.
    """
    __tablename__ = "rqc_approval_entries"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    rqc_record_id = Column(UUID(as_uuid=True), ForeignKey("rqc_records.id", ondelete="CASCADE"), nullable=False)
    entry_date = Column(Text, nullable=False)
    operator_user_id = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    approved_pallets = Column(Integer, nullable=False)
    table_person_number = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    rqc_record = relationship("RqcRecord", back_populates="approval_entries")
    operator = relationship("AppUser")
    machine_allocations = relationship(
        "RqcMachineAllocation", back_populates="approval_entry", cascade="all, delete-orphan",
    )
    fg_qr_batch = relationship("QrGenerationRecord", back_populates="source_rqc_approval_entry", uselist=False)


class RqcMachineAllocation(Base):
    """
    Section 11, extended by migration 0039 -- how many pallets came off each
    machine. Exists because a Production Run can span multiple machines
    (see ProductionRunMachine), but the FG Storage Batch Code's Machine
    segment names the ONE specific machine that produced each pallet -- a
    level of detail this app has never tracked before pallet generation.

    As of migration 0039 this is scoped per RqcApprovalEntry (one entry's
    own approved_pallets split across machines), not per whole RqcRecord --
    each incremental approval can legitimately have come off a different
    machine mix than an earlier or later one. rqc_record_id is kept
    (denormalized from the owning entry) purely so a row can still be
    queried/joined by RqcRecord directly without going through the entry;
    rqc_approval_entry_id is the real scope for the uniqueness and
    sum-must-match-approved_pallets checks (batch_code_service.
    resolve_machine_allocations_for_entry). For a single-machine run there
    is exactly one row per entry (the whole count); for a multi-machine run
    the operator splits that entry's total across machines when recording
    it. The sum matching is enforced in application code, not a DB
    constraint, so it can be corrected before Generate QR is clicked.
    """
    __tablename__ = "rqc_machine_allocations"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    rqc_record_id = Column(UUID(as_uuid=True), ForeignKey("rqc_records.id", ondelete="CASCADE"), nullable=False)
    rqc_approval_entry_id = Column(UUID(as_uuid=True), ForeignKey("rqc_approval_entries.id", ondelete="CASCADE"), nullable=True)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=False)
    fg_pallets_count = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    rqc_record = relationship("RqcRecord", back_populates="machine_allocations")
    approval_entry = relationship("RqcApprovalEntry", back_populates="machine_allocations")
    machine = relationship("Machine")

    # No table-level unique constraint declared here anymore (migration
    # 0039 replaces the old unique(rqc_record_id, machine_id) with a
    # partial index scoped to rqc_approval_entry_id -- see the migration --
    # since the same (record, machine) pair now legitimately recurs across
    # multiple entries).


class RqcDefectResult(Base):
    """One defect row's Defects Found + Remarks. defect_sr matches RQC's
    own fixed 15-item defect list (RQC_DEFECT_GROUPS in rqc_service.py /
    frontend types.ts) -- 4 classification groups (Unacceptable/Critical/
    Major/Minor), each with its own AQL accept/reject numbers. The
    type/classification/sample-size/accept/reject text is static reference
    data, not stored per record, same as IPQC_DEFECTS. Result (OK / NOT OK)
    is never stored -- it's computed from found vs. the defect's group
    reject threshold, matching rqcRecalcResult exactly."""
    __tablename__ = "rqc_defect_results"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    rqc_record_id = Column(UUID(as_uuid=True), ForeignKey("rqc_records.id", ondelete="CASCADE"), nullable=False)
    defect_sr = Column(Integer, nullable=False)
    found = Column(Numeric, nullable=True)
    remarks = Column(Text, nullable=True)

    rqc_record = relationship("RqcRecord", back_populates="defect_results")

    __table_args__ = (UniqueConstraint("rqc_record_id", "defect_sr"),)


class RqcCoaEntry(ProductScoped, Base):
    """
    2026-09-17 -- COA moved out of the main RQC form into its own flow, one
    COA record per SHIPMENT (never per RQC activity record, and never more
    than one per shipment -- confirmed explicitly: "COA remains same for
    one full shipment, we need not have multiple entries for it"). This is
    what decouples COA from the now-multiplying RqcRecord rows (see
    RqcRecord's class docstring): a shipment can have many RQC activity
    records over time, but exactly one COA entry.
    """
    __tablename__ = "rqc_coa_entries"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    # Unique per unit (product, shipment_number) -- migration 0055.
    shipment_number = Column(Text, nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    observations = relationship(
        "RqcCoaObservation", back_populates="coa_entry", cascade="all, delete-orphan",
    )


class RqcCoaObservation(Base):
    """One Observation value for one COA parameter row, within one of the
    four fixed COA tables (coa_group: 'base' | 'functional' | 'packing' |
    'printing' -- RQC_COA_BASE/FUNCTIONAL/PACKING/PRINTING in
    rqc_service.py / frontend types.ts). Parameter/Specification text is
    static reference data, not stored per record, same as the defect
    grid's type/classification text.

    2026-09-17 -- COA moved to its own per-shipment flow (RqcCoaEntry,
    above). rqc_record_id is now nullable/legacy: existing rows created
    before this change keep it and are still readable off their original
    RqcRecord exactly as before; every NEW row uses rqc_coa_entry_id
    instead and is never linked to a specific RqcRecord at all."""
    __tablename__ = "rqc_coa_observations"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    rqc_record_id = Column(UUID(as_uuid=True), ForeignKey("rqc_records.id", ondelete="CASCADE"), nullable=True)
    rqc_coa_entry_id = Column(UUID(as_uuid=True), ForeignKey("rqc_coa_entries.id", ondelete="CASCADE"), nullable=True)
    coa_group = Column(Text, nullable=False)
    sr = Column(Integer, nullable=False)
    observation = Column(Text, nullable=True)

    rqc_record = relationship("RqcRecord", back_populates="coa_observations")
    coa_entry = relationship("RqcCoaEntry", back_populates="observations")

    __table_args__ = (
        UniqueConstraint("rqc_record_id", "coa_group", "sr", name="rqc_coa_observations_rqc_record_id_coa_group_sr_key"),
        UniqueConstraint("rqc_coa_entry_id", "coa_group", "sr", name="rqc_coa_observations_coa_entry_group_sr_key"),
    )


class Location(ProductScoped, Base):
    __tablename__ = "locations"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    display_id = Column(Text, nullable=False, unique=True)
    zone = Column(Text, nullable=False)
    qr_storage_path = Column(Text, nullable=True)
    qr_public_url = Column(Text, nullable=True)
    qr_payload = Column(Text, nullable=True)
    is_active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)


class QrGenerationRecord(ProductScoped, Base):
    __tablename__ = "qr_generation_records"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    batch_display_id = Column(Text, nullable=False, unique=True)
    qr_type = Column(Text, nullable=False)  # 'rm' | 'fg'
    category = Column(Text, nullable=True)
    source_inward_qc_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_records.id"), nullable=True)
    source_production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id"), nullable=True)
    # Migration 0039 -- set only for a batch created from ONE RQC Approval
    # Entry (the new incremental-approval flow); null for a batch created
    # via the older whole-run path (the dev/test-only manual "from
    # Production Run" endpoint, or Hold & Release's Release action). This,
    # not source_production_run_id, is what a batch's idempotency is keyed
    # on going forward -- see the partial unique index in migration 0039
    # and get_or_create_fg_qr_for_rqc_approval_entry -- so a Production Run
    # can legitimately have MANY FG batches (one per approval entry) even
    # though it can still have at most one legacy whole-run batch.
    source_rqc_approval_entry_id = Column(UUID(as_uuid=True), ForeignKey("rqc_approval_entries.id", ondelete="SET NULL"), nullable=True)
    # 2026-09-17 -- the current flow: set for a batch created from ONE
    # per-activity RqcRecord (see get_or_create_fg_qr_for_rqc_record). Null
    # for a batch created via the older approval-entry ledger above, or the
    # legacy whole-run path -- both still exist, serving only
    # already-existing historical records. Idempotency backstop: a partial
    # unique index on this column (migration 0042) blocks more than one
    # batch per RqcRecord.
    source_rqc_record_id = Column(UUID(as_uuid=True), ForeignKey("rqc_records.id", ondelete="SET NULL"), nullable=True)
    # Factory Module 1 (migration 0045) -- set only for an RM batch created
    # from ONE inwarded Goods Receipt entry (container x SKU). Partial
    # unique index uq_qr_source_goods_receipt_entry: at most one batch per
    # entry, the same idempotency shape as source_inward_qc_id.
    source_goods_receipt_entry_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipt_entries.id"), nullable=True)
    shipment_number = Column(Text, nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    # Snapshotted at batch-creation time (see qr_generation_service), same
    # reasoning as sku_code_snapshot: the country that determines this
    # batch's pallet-number prefix must never drift if the vendor's own
    # country is edited later. Always "US" for FG batches -- finished goods
    # are packed at this US factory regardless of any RM vendor upstream.
    country_code = Column(Text, nullable=True)
    quantity = Column(Integer, nullable=False, default=0)
    status = Column(Text, nullable=False, default="pending")  # 'pending' | 'generated'
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    generated_at = Column(DateTime(timezone=True), nullable=True)
    # Section 11 -- FG batches only. Frozen at generate_pallets() time; every
    # pallet in this batch shares this same Combo Number (01-44, wraps).
    combo_number = Column(Integer, nullable=True)

    source_inward_qc = relationship("InwardQcRecord")
    source_production_run = relationship("ProductionRun")
    source_rqc_approval_entry = relationship("RqcApprovalEntry", back_populates="fg_qr_batch")
    source_rqc_record = relationship("RqcRecord")
    source_goods_receipt_entry = relationship("GoodsReceiptEntry", back_populates="qr_batch")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    pallets = relationship("Pallet", back_populates="source_qr_generation", order_by="Pallet.created_at")


class Pallet(ProductScoped, Base):
    __tablename__ = "pallets"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    display_id = Column(Text, nullable=False, unique=True)
    pallet_type = Column(Text, nullable=False)  # 'rm' | 'fg'
    category = Column(Text, nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    shipment_number = Column(Text, nullable=True)
    source_qr_generation_id = Column(UUID(as_uuid=True), ForeignKey("qr_generation_records.id"), nullable=False)
    source_inward_qc_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_records.id"), nullable=True)
    source_production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id"), nullable=True)
    # Factory Module 1 (migration 0045) -- the Goods Receipt entry (PO ->
    # container -> SKU) an RM pallet was received on. Null for every pallet
    # not generated through Goods Receipt.
    source_goods_receipt_entry_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipt_entries.id"), nullable=True)
    # Section 11 -- FG pallets only. Which specific machine (within a
    # possibly multi-machine Production Run) produced this pallet, and the
    # frozen Batch Code string computed from it at generation time. Both
    # null for RM pallets and for FG pallets generated before this existed.
    source_machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=True)
    batch_code = Column(Text, nullable=True)
    lifecycle_status = Column(Text, nullable=False, default="generated")
    current_location_id = Column(UUID(as_uuid=True), ForeignKey("locations.id"), nullable=True)
    qr_storage_path = Column(Text, nullable=True)
    qr_public_url = Column(Text, nullable=True)
    qr_payload = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    source_qr_generation = relationship("QrGenerationRecord", back_populates="pallets")
    source_inward_qc = relationship("InwardQcRecord")
    source_production_run = relationship("ProductionRun")
    source_goods_receipt_entry = relationship("GoodsReceiptEntry")
    source_machine = relationship("Machine")
    current_location = relationship("Location")
    lifecycle_events = relationship(
        "PalletLifecycleEvent", back_populates="pallet",
        cascade="all, delete-orphan", order_by="PalletLifecycleEvent.occurred_at",
    )
    storage_record = relationship("StorageRecord", back_populates="pallet", uselist=False)


class PalletLifecycleEvent(Base):
    __tablename__ = "pallet_lifecycle_events"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    pallet_id = Column(UUID(as_uuid=True), ForeignKey("pallets.id", ondelete="CASCADE"), nullable=False)
    stage = Column(Text, nullable=False)
    event_metadata = Column("metadata", JSONB, nullable=True)
    actor_user_id = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    occurred_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    pallet = relationship("Pallet", back_populates="lifecycle_events")


class StorageRecord(ProductScoped, Base):
    __tablename__ = "storage_records"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    storage_type = Column(Text, nullable=False)  # 'rm' | 'fg'
    pallet_id = Column(UUID(as_uuid=True), ForeignKey("pallets.id"), nullable=False, unique=True)
    location_id = Column(UUID(as_uuid=True), ForeignKey("locations.id"), nullable=False)
    source_qr_generation_id = Column(UUID(as_uuid=True), ForeignKey("qr_generation_records.id"), nullable=False)
    source_inward_qc_id = Column(UUID(as_uuid=True), ForeignKey("inward_qc_records.id"), nullable=True)
    source_production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id"), nullable=True)
    source_goods_receipt_entry_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipt_entries.id"), nullable=True)
    stored_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    stored_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    pallet = relationship("Pallet", back_populates="storage_record")
    location = relationship("Location")
    source_qr_generation = relationship("QrGenerationRecord")
    source_inward_qc = relationship("InwardQcRecord")
    source_production_run = relationship("ProductionRun")
    stored_by_user = relationship("AppUser")


class MaterialConsumption(ProductScoped, Base):
    """
    One record = one Shift, spanning one or more MACHINES -- each machine
    tracked as its own MaterialConsumptionMachineEntry (own pallet set, own
    Category/SKU/SKU Version, own start_time/end_time). Before the
    multi-machine redesign a record was pinned to exactly one machine with
    these same fields living directly on this row; those columns are left
    in place (see migration 0008) purely as a non-destructive backfill
    target for pre-existing rows -- application code no longer reads or
    writes them, machine_entries is the source of truth going forward.
    """
    __tablename__ = "material_consumptions"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    consumption_date = Column(Text, nullable=False)
    # --- Legacy pre-multi-machine columns (see class docstring) ---
    category = Column(Text, nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=True)
    start_time = Column(Text, nullable=True)
    end_time = Column(Text, nullable=True)
    # --- Still-active columns ---
    shift = Column(Text, nullable=True)
    # Migration 0044 -- operator-entered up front on Page 1, alongside Shift,
    # rather than only ever derived from a scanned primary pallet's own
    # shipment_number (the old _derive_shipment_number behavior, kept below
    # as a fallback for older/blank records so IPQC/Production never regress).
    shipment_number = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="draft")  # 'draft' | 'saved'
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id"), nullable=True)
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    updated_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    production_run = relationship("ProductionRun", back_populates="material_consumptions")
    machine_entries = relationship(
        "MaterialConsumptionMachineEntry", back_populates="material_consumption",
        cascade="all, delete-orphan", order_by="MaterialConsumptionMachineEntry.sort_order",
    )
    # Operator (Section: "recorded on its own based on the user logged in")
    # -- read-only, surfaced from whoever's session created this record.
    # Never settable by the client; create_draft() stamps it from the
    # authenticated user, same as created_by itself.
    created_by_user = relationship("AppUser", foreign_keys=[created_by])


class MaterialConsumptionMachineEntry(Base):
    """
    One machine's slice of a Material Consumption record: its own pallet
    set (primary + secondary materials, via MaterialConsumptionPallet.
    machine_entry_id), its own Category/SKU/SKU Version (established by
    this entry's first scanned primary pallet, same snapshot pattern as
    Pallet.sku_code_snapshot elsewhere), and its own start_time/end_time.
    A record with 2 machines has 2 of these rows; Shift lives one level up
    on MaterialConsumption since it's shared across every machine entry.
    """
    __tablename__ = "material_consumption_machine_entries"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    material_consumption_id = Column(UUID(as_uuid=True), ForeignKey("material_consumptions.id", ondelete="CASCADE"), nullable=False)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=True)
    category = Column(Text, nullable=True)  # 'tray' | 'fgtray' -- set by this entry's first primary pallet scan
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    start_time = Column(Text, nullable=True)
    end_time = Column(Text, nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    # Section 12 -- Production's per-machine attribute overrides. Null =
    # use the SKU Version's own prod_* reference value (unchanged default
    # behaviour); non-null = the operator's correction for THIS run only,
    # never written back to the shared SkuVersion row. See migration 0034.
    override_weight = Column(Text, nullable=True)
    override_pcs_per_sleeve = Column(Text, nullable=True)
    override_sleeve_per_case = Column(Text, nullable=True)
    override_total_pcs_per_pallet = Column(Text, nullable=True)
    override_pad_type = Column(Text, nullable=True)
    override_pad_color = Column(Text, nullable=True)
    override_case_type = Column(Text, nullable=True)
    # Genuinely new fields, no upstream source.
    machine_no = Column(Text, nullable=True)
    auto_padding = Column(Text, nullable=True)
    container_order_no = Column(Text, nullable=True)
    # Rejection Classification, per machine entry (migration 0038) -- was a
    # single flat value shared by the whole Production Run; now each
    # machine gets its own independently-editable count per field, matching
    # Production Details' one-column-per-machine pattern.
    rejection_damage = Column(Numeric, nullable=False, default=0)
    rejection_misplaced_glue = Column(Numeric, nullable=False, default=0)
    rejection_misplaced_pad = Column(Numeric, nullable=False, default=0)
    rejection_glue_on_pad = Column(Numeric, nullable=False, default=0)
    rejection_pad_placement_direction = Column(Numeric, nullable=False, default=0)
    rejection_adhesion_issue = Column(Numeric, nullable=False, default=0)
    # Migration 0065 -- Factory's OWN 5-field Rejection Classification
    # (Foreign material / Glue strings / Direction of the pad / Placement
    # of the pad / Stickiness of the pad), replacing the 6 fields above for
    # Factory only -- Falcon keeps using the 6 fields above unchanged.
    # Both sets coexist on this one row; whichever product a run belongs to
    # determines which set actually gets written (see product_scope.py --
    # this table isn't itself ProductScoped, it's reached through its
    # parent material_consumption -> production_run.product).
    rejection_foreign_material = Column(Numeric, nullable=False, default=0)
    rejection_glue_strings = Column(Numeric, nullable=False, default=0)
    rejection_pad_direction = Column(Numeric, nullable=False, default=0)
    rejection_pad_placement = Column(Numeric, nullable=False, default=0)
    rejection_stickiness = Column(Numeric, nullable=False, default=0)
    # Migration 0039 -- FG pallets actually produced on THIS machine, for
    # THIS Material Consumption record's shift (MaterialConsumption.shift
    # is the shift, shared by every machine entry on that record). This is
    # the real per-shift-per-machine production count the Production
    # section now shows (one column per machine, same as Rejection
    # Classification/Production Details) -- it replaces
    # ProductionRun.total_fg_pallets as Production's own "how many did we
    # make" figure. It is deliberately NOT what drives FG QR Generation
    # quantity -- that is RQC's own approved_pallets per approval entry
    # (RqcApprovalEntry) -- Production records what was made, RQC records
    # what QC actually approved for release, and the two are intentionally
    # allowed to differ.
    pallets_produced = Column(Integer, nullable=False, default=0)
    # Migration 0093 -- Factory enters trays produced; pallets_produced above is
    # then worked out from it (full pallets). Null = not entered (older records, Falcon).
    trays_produced = Column(Integer, nullable=True)
    # Migration 0086 -- Actual No. of Shots entered on the Production record
    # (nullable = not entered yet).
    actual_shots = Column(Integer, nullable=True)

    material_consumption = relationship("MaterialConsumption", back_populates="machine_entries")
    machine = relationship("Machine")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    pallets = relationship(
        "MaterialConsumptionPallet", back_populates="machine_entry",
        cascade="all, delete-orphan", order_by="MaterialConsumptionPallet.sort_order",
    )


class MaterialConsumptionPallet(Base):
    """
    Every pallet attached to a Material Consumption record -- both the
    primary RM pallets being consumed (role='primary') AND the secondary
    materials (role='cfb'/'pad'/'glue'/'polybag') -- in ONE table so a
    single unique constraint on pallet_id enforces, at the database level,
    that a pallet can never be attached to more than one *active*
    (draft-or-saved) Material Consumption record at a time, in any role.
    Scoped to one MACHINE ENTRY (machine_entry_id) within a record, since
    each machine has its own pallet set; material_consumption_id is kept
    alongside it (denormalized) purely so cross-record lookups don't need
    an extra join. Deleting the owning machine entry (only ever allowed
    while the record is still a draft, see the delete-dependency check in
    the API) frees the pallet immediately via cascade.

    Structured, not a comma-separated string -- see MaterialConsumption's
    module docstring and the task's explicit "do not store the pallet
    relationship only as a comma-separated display string" instruction.

    pallet_id is deliberately NOT unique as of migration 0032: a pallet
    that was only partially consumed (fully_consumed=False) stays
    Pallet.lifecycle_status == 'stored' and can be attached to a LATER
    Material Consumption record too, so the same pallet can legitimately
    appear in more than one row across its history. What must never
    happen -- the same pallet claimed by two still-open (draft) records at
    once -- is enforced in material_consumption_service._assert_not_already_allocated
    instead of at the DB layer.
    """
    __tablename__ = "material_consumption_pallets"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    material_consumption_id = Column(UUID(as_uuid=True), ForeignKey("material_consumptions.id", ondelete="CASCADE"), nullable=False)
    machine_entry_id = Column(UUID(as_uuid=True), ForeignKey("material_consumption_machine_entries.id", ondelete="CASCADE"), nullable=False)
    role = Column(Text, nullable=False)  # 'primary' | 'cfb' | 'pad' | 'glue' | 'polybag'
    pallet_id = Column(UUID(as_uuid=True), ForeignKey("pallets.id"), nullable=False, index=True)
    quantity = Column(Numeric, nullable=False, default=1)
    unit = Column(Text, nullable=False, default="Pallets")
    fully_consumed = Column(Boolean, nullable=False, default=True)
    sort_order = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    # 2026-09-24 -- this pallet's RM Storage location, remembered at the
    # moment it was scanned into this row (see material_consumption_
    # service's _release_storage_location), so that if the operator removes
    # this row again before finalizing (a mistaken scan), the pallet's
    # StorageRecord can be recreated at the exact same location instead of
    # the pallet silently vanishing from RM Storage's inventory. Mirrors
    # ShipmentPickingPick.location_id's own remembered-location convention.
    released_location_id = Column(UUID(as_uuid=True), ForeignKey("locations.id"), nullable=True)

    machine_entry = relationship("MaterialConsumptionMachineEntry", back_populates="pallets")
    pallet = relationship("Pallet")


class CustomerShipment(ProductScoped, Base):
    """
    Customer Shipment -- the downstream workflow after FG Storage:
      FG Storage -> Customer Shipment -> Shipment Picking

    A manual, Admin-only record (create-once, no edit, no status workflow
    of its own -- see migration 0020's header notes). Creating one is the
    completion event; it atomically fans out exactly one
    ShipmentPickingRequest per line item (see
    customer_shipment_service.create_customer_shipment). Does NOT touch RQC
    -- RQC is fully upstream (Material Consumption -> Production -> IPQC ->
    RQC -> FG QR Generation -> FG Storage) and must never be re-triggered
    here.
    """
    __tablename__ = "customer_shipments"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    shipment_number = Column(Text, nullable=False, unique=True)
    container_number = Column(Text, nullable=False, unique=True)
    customer = Column(Text, nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    # 2026-09-25 -- Packing List fields (migration 0058). Genuinely new,
    # shipment-specific facts with no earlier home in this schema; entered
    # via the "Create Packing List" step on Goods Outward's detail panel,
    # not at Customer Shipment creation time. ship_to_address defaults to
    # the selected Customer's own `address` when the packing list form is
    # first opened, but is independently editable/overridable per shipment.
    po_number = Column(Text, nullable=True)
    po_date = Column(Date, nullable=True)
    pi_number = Column(Text, nullable=True)
    ship_to_address = Column(Text, nullable=True)
    # 2026-12-08 (migration 0123) -- Trailer / Truck No. printed on the packing list; and, for a Fieldale Zoho Sales Order
    # that created this record: the customer's PO (Reference#), the SO number, its Zoho id and the trays ordered (a reference).
    trailer_number = Column(Text, nullable=True)
    customer_po = Column(Text, nullable=True)
    sales_order_number = Column(Text, nullable=True)
    zoho_salesorder_id = Column(Text, nullable=True)
    po_trays = Column(Integer, nullable=True)
    # 2026-12-15 (migration 0130) -- Goods Outward status. 'pending' / 'pickup_in_process' / 'pickup_complete' follow the pallet scans
    # automatically (a database trigger); 'out_for_delivery' / 'delivered' are set by hand (customer_shipment_service.set_manual_status).
    status = Column(Text, nullable=False, default="pending", server_default="pending")

    line_items = relationship(
        "CustomerShipmentLineItem", back_populates="customer_shipment",
        cascade="all, delete-orphan",
    )
    picking_requests = relationship("ShipmentPickingRequest", back_populates="customer_shipment")


class CustomerShipmentLineItem(Base):
    __tablename__ = "customer_shipment_line_items"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    customer_shipment_id = Column(UUID(as_uuid=True), ForeignKey("customer_shipments.id", ondelete="CASCADE"), nullable=False)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    pallets_required = Column(Integer, nullable=False, default=0)
    # Section 13 -- genuinely new fields, operator-entered, not derived from
    # SkuVersion's own (Production-facing) prod_pcs_per_sleeve reference.
    pcs = Column(Integer, nullable=True)
    pcs_per_sleeve = Column(Text, nullable=True)
    # 2026-09-25 -- Packing List fields (migration 0058). Per-line-item,
    # operator-entered at "Create Packing List" time -- Total Combo is the
    # actual quantity of combo units going out on THIS shipment (not a
    # fixed SKU constant), same "genuinely new, not derived from SkuVersion"
    # convention as pcs/pcs_per_sleeve above (Section 13).
    uom = Column(Text, nullable=True)
    # trays ordered on the Zoho Sales Order for this line (migration 0123) -- a reference only
    po_trays = Column(Integer, nullable=True)
    total_combo = Column(Numeric, nullable=True)
    # migration 0141 -- which Sales Order this line fulfils, and how many trays of it ship on this record
    sales_order_id = Column(UUID(as_uuid=True), ForeignKey("sales_orders.id", ondelete="SET NULL"), nullable=True)
    ship_trays = Column(Integer, nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    customer_shipment = relationship("CustomerShipment", back_populates="line_items")
    sales_order = relationship("SalesOrder")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    production_run_links = relationship(
        "CustomerShipmentLineItemProductionRun", back_populates="line_item",
        cascade="all, delete-orphan",
    )


class SalesOrder(ProductScoped, Base):
    """A customer Sales Order (from Zoho or entered by hand). One Goods Outward record can carry several, and one
    Sales Order can be spread over several records -- the link is CustomerShipmentLineItem.sales_order_id (migration 0141)."""
    __tablename__ = "sales_orders"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    sales_order_number = Column(Text, nullable=False)
    customer = Column(Text, nullable=False)
    customer_po = Column(Text, nullable=True)
    po_date = Column(Date, nullable=True)
    zoho_salesorder_id = Column(Text, nullable=True)
    shipment_created = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    lines = relationship("SalesOrderLine", back_populates="sales_order", cascade="all, delete-orphan")


class SalesOrderLine(Base):
    __tablename__ = "sales_order_lines"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    sales_order_id = Column(UUID(as_uuid=True), ForeignKey("sales_orders.id", ondelete="CASCADE"), nullable=False)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=False)
    sku_code_snapshot = Column(Text, nullable=True)
    ordered_trays = Column(Integer, nullable=False, default=0)

    sales_order = relationship("SalesOrder", back_populates="lines")


class CustomerShipmentLineItemProductionRun(Base):
    """Which Production Run(s) actually made the trays going out on a
    Customer Shipment / Goods Outward line item -- migration 0064.
    Many-to-many (not a single FK) since more than one run can contribute
    pallets to the same shipment line item. `pcs` (Trays) is derived from
    the sum of these runs' total_fg_pallets x the line item's
    pcs_per_sleeve, computed in customer_shipment_service.py -- this table
    only records the link, not the computed number."""
    __tablename__ = "customer_shipment_line_item_production_runs"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    line_item_id = Column(UUID(as_uuid=True), ForeignKey("customer_shipment_line_items.id", ondelete="CASCADE"), nullable=False)
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id", ondelete="CASCADE"), nullable=False)

    line_item = relationship("CustomerShipmentLineItem", back_populates="production_run_links")
    production_run = relationship("ProductionRun")


class ShipmentPickingRequest(ProductScoped, Base):
    """
    One per CustomerShipmentLineItem (unique constraint on
    customer_shipment_line_item_id backstops this -- never one generic
    request per whole shipment). Every field needed to drive picking
    (Shipment Number, Customer, SKU Code, SKU Version, required pallet
    quantity) is snapshotted here at fan-out time, matching the
    snapshot-at-creation convention used by qr_generation_records / pallets
    / rqc_records elsewhere in this app.
    """
    __tablename__ = "shipment_picking_requests"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    customer_shipment_id = Column(UUID(as_uuid=True), ForeignKey("customer_shipments.id"), nullable=False)
    customer_shipment_line_item_id = Column(UUID(as_uuid=True), ForeignKey("customer_shipment_line_items.id"), nullable=False, unique=True)
    shipment_number = Column(Text, nullable=True)
    container_number = Column(Text, nullable=True)
    customer = Column(Text, nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    pallets_required = Column(Integer, nullable=False, default=0)
    status = Column(Text, nullable=False, default="pending")  # 'pending' | 'partial' | 'complete'
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    customer_shipment = relationship("CustomerShipment", back_populates="picking_requests")
    line_item = relationship("CustomerShipmentLineItem")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    picks = relationship(
        "ShipmentPickingPick", back_populates="request",
        cascade="all, delete-orphan", order_by="ShipmentPickingPick.picked_at",
    )


class ShipmentPickingPick(Base):
    """
    The one genuinely new piece of information nothing existing tracks:
    which specific pallet was picked against which request, and from which
    location (so an undo/remove-pick can restore a StorageRecord there).
    Picking itself reuses Pallet.lifecycle_status ('picked') +
    PalletLifecycleEvent + deleting the pallet's StorageRecord -- no
    duplicate pallet or storage source of truth is created here.
    """
    __tablename__ = "shipment_picking_picks"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    shipment_picking_request_id = Column(UUID(as_uuid=True), ForeignKey("shipment_picking_requests.id", ondelete="CASCADE"), nullable=False)
    pallet_id = Column(UUID(as_uuid=True), ForeignKey("pallets.id"), nullable=False)
    location_id = Column(UUID(as_uuid=True), ForeignKey("locations.id"), nullable=True)
    picked_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    picked_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    request = relationship("ShipmentPickingRequest", back_populates="picks")
    pallet = relationship("Pallet")
    location = relationship("Location")


class OutwardVehicleInspection(ProductScoped, Base):
    """
    Auto-created (never manually) the instant a Customer Shipment is
    recorded -- one per Customer Shipment (unique constraint on
    customer_shipment_id backstops idempotency). NOT linked to RQC --
    per explicit clarification, the real chain here is Customer Shipment
    -> Shipment Picking -> Outward Vehicle Inspection, not RQC. Starts
    'pending'; only its own save route (api/outward_vehicle_inspection.py)
    moves it to draft/hold/approved.

    2026-09-28 -- made ProductScoped (migration 0067): Factory's own
    Customer Shipment/Goods Outward flow now routes into this same table
    once pallet picking finishes, and CustomerShipment (the parent this
    table is auto-created from) is already ProductScoped -- without this,
    a Factory-created OVI record would have been readable/writable by
    every unit, the same gap migration 0066 closed for Inward Vehicle
    Inspection.
    """
    __tablename__ = "outward_vehicle_inspections"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    customer_shipment_id = Column(UUID(as_uuid=True), ForeignKey("customer_shipments.id"), nullable=False, unique=True)
    shipment_number = Column(Text, nullable=True)
    customer_name = Column(Text, nullable=True)
    quantity = Column(Text, nullable=True)
    # "Pallets" | "Kgs" | "Units" -- migration 0031.
    quantity_unit = Column(Text, nullable=False, default="Pallets")
    truck_number = Column(Text, nullable=True)
    invoice_number = Column(Text, nullable=True)
    transporter_name = Column(Text, nullable=True)
    seal_number = Column(Text, nullable=True)
    remarks = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="pending")  # 'pending' | 'draft' | 'approved' | 'hold'
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    updated_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    customer_shipment = relationship("CustomerShipment")
    answers = relationship(
        "OutwardVehicleInspectionAnswer", back_populates="inspection",
        cascade="all, delete-orphan",
    )
    images = relationship(
        "OutwardVehicleInspectionImage", back_populates="inspection",
        cascade="all, delete-orphan", order_by="OutwardVehicleInspectionImage.sort_order",
    )


class OutwardVehicleInspectionAnswer(Base):
    """
    Per-record answers to the 7 fixed vehicle-condition checks
    (OVI_QUESTIONS in ovi_service.py) -- keyed by plain integer question_sr,
    same shape as rqc_defect_results.defect_sr, not a checklist_item_id FK
    (see migration 0021's header notes on why inward_vehicle_inspection_
    checklist_items wasn't reused: different, unrelated question content).
    """
    __tablename__ = "outward_vehicle_inspection_answers"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inspection_id = Column(UUID(as_uuid=True), ForeignKey("outward_vehicle_inspections.id", ondelete="CASCADE"), nullable=False)
    question_sr = Column(Integer, nullable=False)
    answer = Column(Text, nullable=True)  # 'ok' | 'not_ok' | null

    inspection = relationship("OutwardVehicleInspection", back_populates="answers")

    __table_args__ = (UniqueConstraint("inspection_id", "question_sr"),)


class OutwardVehicleInspectionImage(Base):
    """
    Loading-process photos for an Outward Vehicle Inspection record -- one
    named slot per row/photo type from the "Loading Container Process"
    template (License Plate, Container Number, Before Loading, First Row
    .. Eleventh Row, Seal Half/Entire, Lead Seal, Weighbridge Record; see
    OVI_IMAGE_TYPES in ovi_service.py for the fixed list). Same shape and
    same FastAPI upload/replace/delete routes as inward_vehicle_inspection_
    images (storage adapter, no OCR here -- these are loading-progress
    photos, not identifier images to extract text from).
    """
    __tablename__ = "outward_vehicle_inspection_images"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inspection_id = Column(UUID(as_uuid=True), ForeignKey("outward_vehicle_inspections.id", ondelete="CASCADE"), nullable=False)
    image_type = Column(Text, nullable=False)
    storage_path = Column(Text, nullable=False)
    public_url = Column(Text, nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    inspection = relationship("OutwardVehicleInspection", back_populates="images")


class MachineDowntimeRecord(Base):
    """
    Fully independent of the shipment workflow (Customer Shipment/Shipment
    Picking/RQC/OVI) -- written directly by the browser via Supabase (RLS-
    gated, see migration 0021), same convention as sku_codes/vendors/
    machines. duration_minutes is computed and stored at save time (handles
    the overnight-wrap case, e.g. 23:30 -> 00:15 = 45m) so list/search/sort
    never have to recompute it from start/end on every read.
    """
    __tablename__ = "machine_downtime_records"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=True)
    machine_snapshot = Column(Text, nullable=True)
    shift = Column(Text, nullable=True)
    start_time = Column(Text, nullable=True)
    end_time = Column(Text, nullable=True)
    duration_minutes = Column(Integer, nullable=True)
    reason = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="draft")  # 'draft' | 'saved'
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    machine = relationship("Machine")


class HoldReleaseRecord(Base):
    """
    Hold & Release -- one row per (module, record_id), created (find-or-
    create, idempotent via the unique constraint) the moment a user opens a
    'hold'-status record in one of the five gated modules (Inward Vehicle
    Inspection, Inward QC, IPQC, RQC, Outward Vehicle Inspection). Written
    directly by the browser via Supabase (RLS-gated, see migration 0024),
    same convention as Machine Downtime / sku_codes / vendors / machines --
    there is no FastAPI router for this table, it's a plain form with no
    privileged/transactional logic.

    record_id is NOT a real foreign key (see migration 0024's comment) --
    it points into whichever of the five modules' own tables `module`
    names. This table only ever adds to a Hold record; it never overwrites
    or duplicates the original inspection's own data.
    """
    __tablename__ = "hold_release_records"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    module = Column(Text, nullable=False)
    record_id = Column(UUID(as_uuid=True), nullable=False)
    date_of_hold = Column(Text, nullable=True)
    product_name = Column(Text, nullable=True)
    batch_code = Column(Text, nullable=True)
    point_of_detection = Column(Text, nullable=True)
    qty_of_hold = Column(Text, nullable=True)
    reason_for_hold = Column(Text, nullable=True)
    record_filled_by = Column(Text, nullable=True)
    date_of_decision = Column(Text, nullable=True)
    disposition = Column(Text, nullable=True)
    reason_of_disposition = Column(Text, nullable=True)
    qty_decided = Column(Text, nullable=True)
    done_by = Column(Text, nullable=True)
    approved_by = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="draft")  # 'draft' | 'completed'
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)


class GoodsReceipt(ProductScoped, Base):
    """Factory OS Module 1 -- one Goods Receipt per PO (migrations 0045/0046).
    Every write is a Supabase RPC (goods_receipt_save / _inward / _delete /
    _generate_pallets); `status` is maintained there: draft | pending |
    partial | received."""
    __tablename__ = "goods_receipts"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    po_number = Column(Text, nullable=False)
    category = Column(Text, nullable=True)  # migration 0046
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="SET NULL"), nullable=True)
    vendor_name = Column(Text, nullable=False)
    status = Column(Text, nullable=False, default="draft")
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    vendor = relationship("Vendor")
    entries = relationship(
        "GoodsReceiptEntry", back_populates="goods_receipt",
        cascade="all, delete-orphan", order_by="GoodsReceiptEntry.sort_order",
    )


class GoodsReceiptEntry(Base):
    """One independently-receivable container x SKU line on a PO. Its own
    status, received quantity/unit and pallet count; once inwarded it gets
    exactly one RM QR batch (QrGenerationRecord.source_goods_receipt_entry_id)."""
    __tablename__ = "goods_receipt_entries"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    goods_receipt_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipts.id", ondelete="CASCADE"), nullable=False)
    # The PO line's own identifier (A1, V6, ...) -- this IS the shipment
    # number used downstream (migration 0046 renamed it from container_name).
    shipment_number = Column(Text, nullable=False)
    # Added by migration 0050 (multi-category PO) -- was missing from this
    # model entirely until 2026-09-28 (found via a production AttributeError:
    # 'GoodsReceiptEntry' object has no attribute 'category', the first time
    # any FastAPI/ORM code -- create_draft in inward_vehicle_inspections.py --
    # ever read this column; every other reader had always gone straight
    # through Supabase, bypassing the ORM). Null for a tray row synced from
    # Zoho with no stage chosen yet (see needsStage in GoodsReceiptDetailPanel.tsx).
    category = Column(Text, nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=False)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    po_quantity = Column(Numeric, nullable=False)
    received_quantity = Column(Numeric, nullable=True)
    unit = Column(Text, nullable=False, default="Units")
    pallet_count = Column(Integer, nullable=True)
    # 2026-09-30 (migration 0080) -- see GoodsReceiptEntry in frontend/src/lib/types.ts.
    qr_quantity = Column(Integer, nullable=True)
    # Migration 0095: pieces per pallet from the Zoho PO (trays); pre-fills the RM Tray Inward QC.
    qty_per_pallet = Column(Numeric, nullable=True)
    # Migration 0097: Trays/40HQ from the Zoho PO (trays per container).
    trays_per_container = Column(Numeric, nullable=True)
    coa_storage_path = Column(Text, nullable=True)
    coa_filename = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="pending")
    inwarded_at = Column(DateTime(timezone=True), nullable=True)
    inwarded_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    sort_order = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    goods_receipt = relationship("GoodsReceipt", back_populates="entries")
    sku_code = relationship("SkuCode")
    sku_version = relationship("SkuVersion")
    qr_batch = relationship("QrGenerationRecord", back_populates="source_goods_receipt_entry", uselist=False)


class GoodsReceiptPalletBatch(ProductScoped, Base):
    """One Batch Number per received pallet of an RM / LNP Tray Goods Receipt
    entry (migration 0082). Written only by the goods_receipt_save_batch_numbers
    RPC; read here to stamp each generated RM pallet's `batch_code` in
    pallet order (pallet_index 1 -> the first pallet generated, and so on)."""
    __tablename__ = "goods_receipt_pallet_batches"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    goods_receipt_entry_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipt_entries.id", ondelete="CASCADE"), nullable=False)
    inspection_id = Column(UUID(as_uuid=True), ForeignKey("inward_vehicle_inspections.id", ondelete="SET NULL"), nullable=True)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    shipment_number = Column(Text, nullable=True)
    pallet_index = Column(Integer, nullable=False)
    batch_number = Column(Text, nullable=False)
    created_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)

    __table_args__ = (UniqueConstraint("goods_receipt_entry_id", "pallet_index"),)


class InventoryItem(ProductScoped, Base):
    """Inventory (2026-09-28, migration 0059) -- SKU-centric raw-material
    stock, one row per SKU per product. The dashboard shows exactly this
    table (SKU / SKU Code / UOM / clubbed Quantity); the same SKU received
    from multiple suppliers is still ONE row here, never a second one just
    because the vendor differs. Quantity itself is derived (summed from
    `sources`, see inventory_service.py), not stored redundantly -- kept in
    sync automatically since inventory_apply_receipt() (migration 0059,
    called from goods_receipt_inward/_inward_remaining) and manual
    additions both just add another InventorySource row under this item."""
    __tablename__ = "inventory_items"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id", ondelete="CASCADE"), nullable=False)
    uom = Column(Text, nullable=False, default="Kgs")
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    sku_code = relationship("SkuCode", foreign_keys=[sku_code_id])
    sources = relationship(
        "InventorySource", back_populates="inventory_item",
        cascade="all, delete-orphan", order_by="InventorySource.created_at.desc()",
    )
    # The tray SKU(s) this material is compatible with/packed into (last
    # column of the reference inventory sheet) -- migration 0061:
    # many-to-many, since one material can pair with more than one tray
    # (the sheet lists e.g. "3P & 3D" for one Polybag SKU).
    compatible_trays = relationship(
        "InventoryCompatibleTray", back_populates="inventory_item", cascade="all, delete-orphan",
    )

    __table_args__ = (UniqueConstraint("product", "sku_code_id"),)


class InventorySource(Base):
    """One source line behind an InventoryItem's clubbed quantity -- either
    a Goods Receipt container (source_goods_receipt_entry_id set; one row
    per container -- inventory_apply_receipt grows this same row rather
    than inserting a second one on a later "inward remaining" delivery) or
    a manual entry (is_manual, no PO behind it -- entered directly on the
    Inventory screen). This is what keeps supplier/country/PO traceability
    available for QR generation even though the dashboard clubs quantity
    by SKU."""
    __tablename__ = "inventory_sources"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inventory_item_id = Column(UUID(as_uuid=True), ForeignKey("inventory_items.id", ondelete="CASCADE"), nullable=False)
    source_goods_receipt_entry_id = Column(UUID(as_uuid=True), ForeignKey("goods_receipt_entries.id", ondelete="SET NULL"), nullable=True)
    vendor_id = Column(UUID(as_uuid=True), ForeignKey("vendors.id", ondelete="SET NULL"), nullable=True)
    vendor_name = Column(Text, nullable=True)
    # Snapshot -- same "vendor.country, default US" rule QR generation uses.
    country_code = Column(Text, nullable=True)
    quantity = Column(Numeric, nullable=False, default=0)
    unit = Column(Text, nullable=False, default="Kgs")
    # Migration 0098 -- tray SKUs only: trays per pallet at receipt and the resulting tray count
    # (pallets x trays per pallet). Null for every other material.
    trays_per_pallet = Column(Numeric, nullable=True)
    trays = Column(Numeric, nullable=True)
    # Migration 0102 -- glue only: pallets received, boxes per pallet, boxes received and kg per box.
    # Boxes on the floor = quantity (kg) / kg_per_box.
    pallets_in = Column(Integer, nullable=True)
    boxes_per_pallet = Column(Integer, nullable=True)
    boxes_in = Column(Integer, nullable=True)
    kg_per_box = Column(Numeric, nullable=True)
    is_manual = Column(Boolean, nullable=False, default=False)
    note = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), default=datetime.utcnow)
    updated_at = Column(DateTime(timezone=True), default=datetime.utcnow, onupdate=datetime.utcnow)

    inventory_item = relationship("InventoryItem", back_populates="sources")
    vendor = relationship("Vendor")
    source_goods_receipt_entry = relationship("GoodsReceiptEntry")

    __table_args__ = (UniqueConstraint("source_goods_receipt_entry_id"),)


class InventoryCompatibleTray(Base):
    """Which tray SKU(s) an Inventory item's material is compatible
    with/packed into -- migration 0061. Many-to-many (not a single FK on
    InventoryItem) since the reference sheet lists more than one tray for
    some materials (e.g. "3P & 3D")."""
    __tablename__ = "inventory_compatible_trays"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    inventory_item_id = Column(UUID(as_uuid=True), ForeignKey("inventory_items.id", ondelete="CASCADE"), nullable=False)
    tray_sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id", ondelete="CASCADE"), nullable=False)

    inventory_item = relationship("InventoryItem", back_populates="compatible_trays")
    tray_sku_code = relationship("SkuCode")

    __table_args__ = (UniqueConstraint("inventory_item_id", "tray_sku_code_id"),)


# ---------------------------------------------------------------------------
# Falcon IPQC -- Burst Test, Pinhole Test, attachments (migration 0090)
# ---------------------------------------------------------------------------

class IpqcBurstTest(ProductScoped, Base):
    """One Burst Test (sheet: "Burst Test Container wise Record Sheet") for one
    Production Run on one lamination machine (LM1-LM7). Tied to the RUN, never
    to a SKU alone; SKU / Version / Shift / Run Number are snapshots taken at
    creation. status is always computed by the API from the readings (never
    sent by the client); fail_count / undetermined_count back the database
    rule "a test with a failed or undetermined reading is never 'passed'"."""
    __tablename__ = "ipqc_burst_tests"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    client_request_id = Column(UUID(as_uuid=True), nullable=False)
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id", ondelete="RESTRICT"), nullable=False)
    run_number_snapshot = Column(Text, nullable=True)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=False)
    machine_code = Column(Text, nullable=False)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    shift = Column(Text, nullable=True)
    production_date = Column(Text, nullable=True)
    test_number = Column(Integer, nullable=False)
    container_number = Column(Text, nullable=True)
    remarks = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="draft")
    fail_count = Column(Integer, nullable=False, default=0)
    undetermined_count = Column(Integer, nullable=False, default=0)
    # Testing time = the database clock at creation; recorded_by = the signed-in user.
    tested_at = Column(DateTime(timezone=True), nullable=False, server_default=text("now()"))
    recorded_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    updated_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=text("now()"))
    updated_at = Column(DateTime(timezone=True), server_default=text("now()"), onupdate=datetime.utcnow)

    readings = relationship(
        "IpqcBurstTestReading", back_populates="test", cascade="all, delete-orphan",
        order_by="IpqcBurstTestReading.sr",
    )
    attachments = relationship("IpqcAttachment", back_populates="burst_test", cascade="all, delete-orphan")
    events = relationship("IpqcTestEvent", back_populates="burst_test", cascade="all, delete-orphan")


class IpqcBurstTestReading(Base):
    __tablename__ = "ipqc_burst_test_readings"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    test_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_burst_tests.id", ondelete="CASCADE"), nullable=False)
    sr = Column(Integer, nullable=False)
    sealing_temp_c = Column(Numeric, nullable=True)
    sealing_time_s = Column(Numeric, nullable=True)
    burst_inhg = Column(Numeric, nullable=True)
    result = Column(Text, nullable=True)  # 'pass' | 'fail' | 'undetermined' (exactly 16 inHg)

    test = relationship("IpqcBurstTest", back_populates="readings")


class IpqcPinholeTest(ProductScoped, Base):
    """One Pinhole Test -- same linkage / audit / status rules as IpqcBurstTest."""
    __tablename__ = "ipqc_pinhole_tests"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    client_request_id = Column(UUID(as_uuid=True), nullable=False)
    production_run_id = Column(UUID(as_uuid=True), ForeignKey("production_runs.id", ondelete="RESTRICT"), nullable=False)
    run_number_snapshot = Column(Text, nullable=True)
    machine_id = Column(UUID(as_uuid=True), ForeignKey("machines.id"), nullable=False)
    machine_code = Column(Text, nullable=False)
    sku_code_id = Column(UUID(as_uuid=True), ForeignKey("sku_codes.id"), nullable=True)
    sku_version_id = Column(UUID(as_uuid=True), ForeignKey("sku_versions.id"), nullable=True)
    sku_code_snapshot = Column(Text, nullable=True)
    sku_version_snapshot = Column(Text, nullable=True)
    sku_weight_snapshot = Column(Text, nullable=True)
    shift = Column(Text, nullable=True)
    production_date = Column(Text, nullable=True)
    test_number = Column(Integer, nullable=False)
    container_number = Column(Text, nullable=True)
    remarks = Column(Text, nullable=True)
    status = Column(Text, nullable=False, default="draft")
    fail_count = Column(Integer, nullable=False, default=0)
    tested_at = Column(DateTime(timezone=True), nullable=False, server_default=text("now()"))
    recorded_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    updated_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=text("now()"))
    updated_at = Column(DateTime(timezone=True), server_default=text("now()"), onupdate=datetime.utcnow)

    readings = relationship(
        "IpqcPinholeTestReading", back_populates="test", cascade="all, delete-orphan",
        order_by="IpqcPinholeTestReading.sr",
    )
    attachments = relationship("IpqcAttachment", back_populates="pinhole_test", cascade="all, delete-orphan")
    events = relationship("IpqcTestEvent", back_populates="pinhole_test", cascade="all, delete-orphan")


class IpqcPinholeTestReading(Base):
    __tablename__ = "ipqc_pinhole_test_readings"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    test_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_pinhole_tests.id", ondelete="CASCADE"), nullable=False)
    sr = Column(Integer, nullable=False)
    shot_number = Column(Text, nullable=True)
    avg_weight_g = Column(Numeric, nullable=True)
    trays_failed = Column(Integer, nullable=True)
    remarks = Column(Text, nullable=True)
    result = Column(Text, nullable=True)  # 'pass' | 'fail' (trays_failed > 0)

    test = relationship("IpqcPinholeTest", back_populates="readings")


class IpqcAttachment(Base):
    """A file (image / PDF / DOCX) attached to an IPQC record, a Burst Test or a
    Pinhole Test -- exactly one owner (enforced in the database)."""
    __tablename__ = "ipqc_attachments"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    ipqc_record_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_records.id", ondelete="CASCADE"), nullable=True)
    burst_test_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_burst_tests.id", ondelete="CASCADE"), nullable=True)
    pinhole_test_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_pinhole_tests.id", ondelete="CASCADE"), nullable=True)
    filename = Column(Text, nullable=False)
    content_type = Column(Text, nullable=True)
    size_bytes = Column(Integer, nullable=True)
    content_sha256 = Column(Text, nullable=True)
    storage_path = Column(Text, nullable=False)
    public_url = Column(Text, nullable=True)
    uploaded_by = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=text("now()"))

    burst_test = relationship("IpqcBurstTest", back_populates="attachments")
    pinhole_test = relationship("IpqcPinholeTest", back_populates="attachments")


class IpqcTestEvent(Base):
    """Audit trail of a Burst / Pinhole test: created, saved, attachment added/removed."""
    __tablename__ = "ipqc_test_events"
    id = Column(UUID(as_uuid=True), primary_key=True, default=gen_uuid)
    burst_test_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_burst_tests.id", ondelete="CASCADE"), nullable=True)
    pinhole_test_id = Column(UUID(as_uuid=True), ForeignKey("ipqc_pinhole_tests.id", ondelete="CASCADE"), nullable=True)
    action = Column(Text, nullable=False)
    status_after = Column(Text, nullable=True)
    detail = Column(Text, nullable=True)
    user_id = Column(UUID(as_uuid=True), ForeignKey("app_users.id"), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=text("now()"))

    burst_test = relationship("IpqcBurstTest", back_populates="events")
    pinhole_test = relationship("IpqcPinholeTest", back_populates="events")
