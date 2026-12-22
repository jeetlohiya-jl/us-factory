"""
Customer Shipment -- the manual, Admin-only record downstream of FG Storage:
  FG Storage -> Customer Shipment -> Shipment Picking

Customer Shipment has no separate status workflow of its own (per spec
point 20 -- creation IS the completion event for Goods Outward as a whole).
Saving is one atomic business transaction (spec point 14/16): allocate
Shipment Number + Container Number, create the shipment + its line items,
and fan out exactly one ShipmentPickingRequest per line item -- all inside
the one FastAPI request/SQLAlchemy transaction that api/customer_shipment.py's
create route opens, mirroring the same "single FastAPI endpoint wraps one
transaction" pattern every other multi-table atomic write in this app
already uses (Material Consumption's finalize(), IPQC/RQC/Production saves,
Storage's confirm_storage) -- not a new Postgres RPC/PL-pgSQL function, per
the spec's own point-16 escape clause: introducing an untested RPC here
would be strictly riskier and inconsistent with the rest of the codebase.

2026-09-24 -- Customer Shipment / Goods Outward was originally create-once
by design (no edit flow at all); update_customer_shipment below adds one,
narrowly: a line item that already has real picks against it can't have
its SKU/Version/Quantity changed or be removed (blocked_line_item_edit_
reason), but everything else -- Customer, Shipment Number, un-picked line
items, and adding brand-new ones -- is editable after creation.

Numbering uses the same `%y%m`-based convention (see pallet_service /
inward_qc_service / vehicle_inspection_service's own next_*_number
functions) rather than the prototype's illustrative 4-digit-year example --
the existing app numbering logic is the actual source of truth (spec point
8). New counter key "cs_container" (see id_counters.py's namespacing
convention). Shipment Number is user-entered (see create_customer_shipment
below), so it has no counter of its own.

Explicitly does NOT create, touch, or reference RQC in any way -- RQC is
fully upstream (Material Consumption -> Production -> IPQC -> RQC -> FG QR
Generation -> FG Storage) and this module must never regress that.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone

from sqlalchemy import func, text
from sqlalchemy.orm import Session

from app.db import models
from app.domain.id_counters import next_seq
from app.domain import ovi_service
from app.domain.pallet_service import record_lifecycle_event

# Exact prototype wording (spec point 21) -- must match verbatim.
BLOCKED_DELETE_MESSAGE = (
    "This Customer Shipment record has linked Shipment Picking requests and cannot be deleted."
)


class FgAvailabilityError(ValueError):
    """Goods Outward asked for more FG pallets of a SKU than are available."""


def check_fg_availability(db: Session, line_items: list[dict], exclude_shipment_id=None) -> None:
    """Factory only: refuse a Goods Outward record that asks for more FG pallets of a SKU than are in stock.

    Available = FG pallets in storage minus the pallets other open Goods Outward records still need
    (factory_fg_available(), migration 0113). When editing, this record's own earlier request is left out
    of "other", and its pallets already picked are no longer in storage, so they are not counted again.
    """
    from sqlalchemy import text
    from app.core.product import current_unit
    if current_unit() != "factory":
        return
    wanted: dict[str, int] = {}
    for li in line_items:
        if li.get("sku_code_id"):
            wanted[str(li["sku_code_id"])] = wanted.get(str(li["sku_code_id"]), 0) + int(li.get("pallets_required") or 0)
    if not wanted:
        return
    rows = db.execute(
        text("select sku_code_id, available from factory_fg_available(cast(:ex as uuid))"),
        {"ex": str(exclude_shipment_id) if exclude_shipment_id else None},
    ).all()
    available = {str(r[0]): int(r[1]) for r in rows}
    picked_by_sku: dict[str, int] = {}
    if exclude_shipment_id:
        for sku_id, n in db.execute(
            text("select r.sku_code_id, count(*) from shipment_picking_picks k join shipment_picking_requests r on r.id = k.shipment_picking_request_id "
                 "where r.customer_shipment_id = :ex group by r.sku_code_id"), {"ex": str(exclude_shipment_id)}
        ).all():
            picked_by_sku[str(sku_id)] = int(n)
    names = {str(s.id): s.code for s in db.query(models.SkuCode).filter(models.SkuCode.id.in_(list(wanted)))}
    for sku_id, qty in wanted.items():
        still_needed = qty - picked_by_sku.get(sku_id, 0)
        have = available.get(sku_id, 0)
        if still_needed > have:
            raise FgAvailabilityError(
                f"{names.get(sku_id, 'This SKU')}: {still_needed} pallet{'s' if still_needed != 1 else ''} requested, "
                f"but only {have} FG pallet{'s' if have != 1 else ''} available."
            )


def next_container_number(db: Session) -> str:
    yymm = datetime.now(timezone.utc).strftime("%y%m")
    seq = next_seq(db, "cs_container")
    return f"US-CTN-{yymm}-{str(seq).zfill(4)}"


def _parse_int(text: str | None) -> int | None:
    """pcs_per_sleeve is free-text (Text column, entered on the SKU Names
    admin screen) -- pulls the first run of digits out of it ("43" or
    "43 pcs"), or None if it isn't a plain number."""
    if not text:
        return None
    m = re.search(r"\d+", text)
    return int(m.group()) if m else None


def compute_pcs_from_production_runs(
    db: Session, production_run_ids: list, pcs_per_sleeve: str | None
) -> int | None:
    """2026-09-28 -- Trays (pcs), when one or more Production Runs are
    linked to this line item, is derived rather than hand-typed: SUM of
    those runs' Total FG Pallets Generated x Trays per Sleeve. Returns
    None (leave pcs as whatever was already there / hand-typed) when no
    runs are linked, or when Trays per Sleeve isn't a plain number yet --
    never silently drops to 0 for a real, already-entered value."""
    if not production_run_ids:
        return None
    trays_per_sleeve = _parse_int(pcs_per_sleeve)
    if trays_per_sleeve is None:
        return None
    total_pallets = (
        db.query(func.coalesce(func.sum(models.ProductionRun.total_fg_pallets), 0))
        .filter(models.ProductionRun.id.in_(production_run_ids))
        .scalar()
    ) or 0
    return int(total_pallets) * trays_per_sleeve


def _sync_production_run_links(db: Session, line_item: models.CustomerShipmentLineItem, production_run_ids: list) -> None:
    """Replace this line item's linked-runs list wholesale -- same
    delete-then-reinsert convention as InventoryItem's compatible_trays
    (inventory_service.py)."""
    db.query(models.CustomerShipmentLineItemProductionRun).filter(
        models.CustomerShipmentLineItemProductionRun.line_item_id == line_item.id
    ).delete(synchronize_session=False)
    for run_id in production_run_ids:
        db.add(models.CustomerShipmentLineItemProductionRun(line_item_id=line_item.id, production_run_id=run_id))


def create_customer_shipment(
    db: Session,
    *,
    customer: str,
    shipment_number: str,
    line_items: list[dict],
    actor_user_id=None,
    customer_po: str | None = None,
) -> models.CustomerShipment:
    """
    One atomic transaction: allocates the Container Number, creates the
    shipment, its line items (only ones with sku_code_id set and
    pallets_required > 0 -- matching the prototype's own csSave()
    validation), and exactly one ShipmentPickingRequest per valid line
    item, snapshotting every field Shipment Picking needs (spec point 18)
    so it never has to re-join back through Customer Shipment / SKU master
    on every read.

    Shipment Number is user-entered, not system-generated (corrected per
    explicit user feedback: the prototype's auto-numbered Shipment Number
    was wrong for the real workflow -- the Shipment Number is a real-world
    identifier the customer/forwarder supplies, unlike Container Number,
    which stays a genuine internal auto-allocation). The unique constraint
    on customer_shipments.shipment_number (migration 0020) is the backstop
    against duplicates -- see the 23505 handling in api/customer_shipment.py.

    Caller (api/customer_shipment.py) is responsible for the actual
    db.commit() -- this function only adds/flushes within the caller's
    existing transaction, matching every other *_service.py save function
    in this codebase.
    """
    container_number = next_container_number(db)
    shipment_number = (shipment_number or "").strip() or container_number   # blank: the Container Number doubles as the number

    shipment = models.CustomerShipment(
        customer_po=customer_po, po_number=customer_po,
        shipment_number=shipment_number,
        container_number=container_number,
        customer=customer,
        created_by=actor_user_id,
    )
    db.add(shipment)
    db.flush()

    # Batch the snapshot lookups up front (one query per table, not one per
    # line item -- this used to be up to 2 queries per line item inside the
    # loop, i.e. an N+1 on every Customer Shipment create/save).
    valid_line_items = [
        li for li in line_items
        if li.get("sku_code_id") and int(li.get("pallets_required") or 0) > 0
    ]
    sku_code_ids = {li["sku_code_id"] for li in valid_line_items}
    sku_version_ids = {li["sku_version_id"] for li in valid_line_items if li.get("sku_version_id")}
    sku_codes_by_id = {
        s.id: s for s in db.query(models.SkuCode).filter(models.SkuCode.id.in_(sku_code_ids))
    } if sku_code_ids else {}
    sku_versions_by_id = {
        v.id: v for v in db.query(models.SkuVersion).filter(models.SkuVersion.id.in_(sku_version_ids))
    } if sku_version_ids else {}

    for li in valid_line_items:
        sku_code_id = li.get("sku_code_id")
        pallets_required = int(li.get("pallets_required") or 0)
        sku_version_id = li.get("sku_version_id")

        sku_code = sku_codes_by_id.get(sku_code_id)
        sku_version = sku_versions_by_id.get(sku_version_id) if sku_version_id else None

        production_run_ids = li.get("production_run_ids") or []
        computed_pcs = compute_pcs_from_production_runs(db, production_run_ids, li.get("pcs_per_sleeve"))
        line_item = models.CustomerShipmentLineItem(
            customer_shipment_id=shipment.id,
            sku_code_id=sku_code_id,
            sku_version_id=sku_version_id,
            sku_code_snapshot=sku_code.code if sku_code else None,
            sku_version_snapshot=sku_version.version if sku_version else None,
            pallets_required=pallets_required,
            pcs=computed_pcs if computed_pcs is not None else li.get("pcs"),
            pcs_per_sleeve=li.get("pcs_per_sleeve"),
        )
        db.add(line_item)
        db.flush()
        if production_run_ids:
            _sync_production_run_links(db, line_item, production_run_ids)

        db.add(models.ShipmentPickingRequest(
            customer_shipment_id=shipment.id,
            customer_shipment_line_item_id=line_item.id,
            shipment_number=shipment_number,
            container_number=container_number,
            customer=customer,
            sku_code_id=sku_code_id,
            sku_version_id=sku_version_id,
            sku_code_snapshot=line_item.sku_code_snapshot,
            sku_version_snapshot=line_item.sku_version_snapshot,
            pallets_required=pallets_required,
            status="pending",
        ))

    db.flush()

    # Auto-create the linked Outward Vehicle Inspection record, Pending,
    # in the SAME transaction -- per explicit clarification this is keyed
    # off Customer Shipment (not RQC): the instant a Customer Shipment is
    # recorded, its Outward Vehicle Inspection should already be Pending.
    # Idempotent structurally (CS itself is create-once) and backstopped by
    # the unique constraint on outward_vehicle_inspections.customer_shipment_id.
    ovi_service.create_pending_for_shipment(db, shipment)

    db.flush()
    return shipment


BLOCKED_LINE_ITEM_EDIT_MESSAGE = (
    "This line item already has picked FG pallets against it and can't have its "
    "SKU, Version, or Quantity changed, or be removed. Remove the existing picks first."
)


def blocked_line_item_edit_reason(db: Session, line_item: models.CustomerShipmentLineItem) -> str | None:
    """Whether editing (SKU/Version/Quantity change) or removing this
    existing line item is safe. Real picks (ShipmentPickingPick rows)
    against its 1:1 ShipmentPickingRequest are the actual physical
    fact -- an FG pallet has already been pulled from Storage and matched
    to this line item's SKU/Version -- so changing what SKU/Version/
    Quantity this line item represents, or deleting it outright, out from
    under those picks would silently strand or misattribute them. A line
    item with no picks yet (request still fully 'pending') is free to
    change or remove, same as before anything was ever picked against it."""
    request = (
        db.query(models.ShipmentPickingRequest)
        .filter(models.ShipmentPickingRequest.customer_shipment_line_item_id == line_item.id)
        .first()
    )
    if not request:
        return None
    has_picks = (
        db.query(models.ShipmentPickingPick.id)
        .filter(models.ShipmentPickingPick.shipment_picking_request_id == request.id)
        .first()
    )
    if has_picks:
        return BLOCKED_LINE_ITEM_EDIT_MESSAGE
    return None


def update_customer_shipment(
    db: Session,
    shipment: models.CustomerShipment,
    *,
    customer: str,
    shipment_number: str,
    line_items: list[dict],
    customer_po: str | None = None,
) -> models.CustomerShipment:
    """
    The one atomic edit transaction for an already-created Customer
    Shipment / Goods Outward record (2026-09-24 -- Goods Outward previously
    had no edit at all, by original create-once design; this adds one,
    scoped narrowly enough not to disturb anything already picked).

    Diffs `line_items` by id against the shipment's existing line items
    (same "id present = keep/update, id absent = brand-new" convention as
    CustomerShipmentLineItemUpdateIn's own docstring):
      - Existing line items NOT present in the payload are deleted --
        blocked (blocked_line_item_edit_reason) if any pallet has already
        been picked against them.
      - Existing line items present but with a changed SKU Code, SKU
        Version, or Quantity (pallets_required) are likewise blocked if
        already picked; otherwise updated in place, including a re-sync of
        their 1:1 ShipmentPickingRequest's own snapshot columns (sku_code_
        snapshot/sku_version_snapshot/pallets_required) and Requested-
        pallets-lowered-below-picked-count is impossible here anyway, since
        any picks at all already block the whole change.
      - New line items (no id) are created exactly like create_customer_
        shipment's own loop -- including fanning out their own brand-new
        ShipmentPickingRequest, 'pending'.

    Customer and Shipment Number are free to change (re-synced onto every
    surviving/new ShipmentPickingRequest row, since those snapshot columns
    exist purely so Shipment Picking never has to re-join back to Customer
    Shipment). Container Number is never editable -- it's a genuine
    internal auto-allocation from creation time, not a business fact
    anyone corrects after the fact.

    Caller (api/customer_shipment.py) commits, same convention as every
    other *_service.py save function here.

    Raises CustomerShipmentEditBlocked (a plain ValueError subclass) with
    the friendly message the instant a blocked change is found -- checked
    BEFORE any row is touched, so a blocked edit never leaves a partial
    write for the caller to roll back from.
    """
    existing_by_id = {str(li.id): li for li in shipment.line_items}
    payload_ids = {str(li["id"]) for li in line_items if li.get("id")}

    # Pass 1 -- validate every change against blocked_line_item_edit_reason
    # BEFORE mutating anything, so a blocked payload fails atomically with
    # nothing already applied.
    for existing_id, existing in existing_by_id.items():
        if existing_id not in payload_ids:
            reason = blocked_line_item_edit_reason(db, existing)
            if reason:
                raise CustomerShipmentEditBlocked(reason)
    for li in line_items:
        li_id = li.get("id")
        if not li_id:
            continue
        existing = existing_by_id.get(str(li_id))
        if not existing:
            continue
        changed = (
            str(existing.sku_code_id) != str(li.get("sku_code_id"))
            or str(existing.sku_version_id) != str(li.get("sku_version_id"))
            or int(existing.pallets_required) != int(li.get("pallets_required") or 0)
        )
        if changed:
            reason = blocked_line_item_edit_reason(db, existing)
            if reason:
                raise CustomerShipmentEditBlocked(reason)

    # Pass 2 -- apply. Shipment-level fields + re-sync onto every surviving
    # ShipmentPickingRequest (new ones get these values at creation below).
    shipment.customer = customer
    shipment.shipment_number = shipment_number
    if customer_po:                                  # typed by hand; blank leaves what is there
        shipment.customer_po = customer_po
        shipment.po_number = customer_po

    sku_code_ids = {li["sku_code_id"] for li in line_items if li.get("sku_code_id")}
    sku_version_ids = {li["sku_version_id"] for li in line_items if li.get("sku_version_id")}
    sku_codes_by_id = {
        s.id: s for s in db.query(models.SkuCode).filter(models.SkuCode.id.in_(sku_code_ids))
    } if sku_code_ids else {}
    sku_versions_by_id = {
        v.id: v for v in db.query(models.SkuVersion).filter(models.SkuVersion.id.in_(sku_version_ids))
    } if sku_version_ids else {}

    # Removals -- anything existing not present in the payload (already
    # confirmed unblocked above). ShipmentPickingRequest cascades via its
    # own FK? No -- deleting the line item cascades via
    # CustomerShipmentLineItem's own relationship isn't declared cascade,
    # so remove the (pick-less, already-verified) request explicitly first.
    for existing_id, existing in existing_by_id.items():
        if existing_id not in payload_ids:
            request = (
                db.query(models.ShipmentPickingRequest)
                .filter(models.ShipmentPickingRequest.customer_shipment_line_item_id == existing.id)
                .first()
            )
            if request:
                db.delete(request)
            db.delete(existing)
    db.flush()

    for li in line_items:
        li_id = li.get("id")
        sku_code_id = li.get("sku_code_id")
        sku_version_id = li.get("sku_version_id")
        pallets_required = int(li.get("pallets_required") or 0)
        sku_code = sku_codes_by_id.get(sku_code_id)
        sku_version = sku_versions_by_id.get(sku_version_id) if sku_version_id else None

        production_run_ids = li.get("production_run_ids") or []
        computed_pcs = compute_pcs_from_production_runs(db, production_run_ids, li.get("pcs_per_sleeve"))

        if li_id and str(li_id) in existing_by_id:
            existing = existing_by_id[str(li_id)]
            existing.sku_code_id = sku_code_id
            existing.sku_version_id = sku_version_id
            existing.sku_code_snapshot = sku_code.code if sku_code else None
            existing.sku_version_snapshot = sku_version.version if sku_version else None
            existing.pallets_required = pallets_required
            existing.pcs = computed_pcs if computed_pcs is not None else li.get("pcs")
            existing.pcs_per_sleeve = li.get("pcs_per_sleeve")
            _sync_production_run_links(db, existing, production_run_ids)

            request = (
                db.query(models.ShipmentPickingRequest)
                .filter(models.ShipmentPickingRequest.customer_shipment_line_item_id == existing.id)
                .first()
            )
            if request:
                request.shipment_number = shipment_number
                request.container_number = shipment.container_number
                request.customer = customer
                request.sku_code_id = sku_code_id
                request.sku_version_id = sku_version_id
                request.sku_code_snapshot = existing.sku_code_snapshot
                request.sku_version_snapshot = existing.sku_version_snapshot
                request.pallets_required = pallets_required
        else:
            new_item = models.CustomerShipmentLineItem(
                customer_shipment_id=shipment.id,
                sku_code_id=sku_code_id,
                sku_version_id=sku_version_id,
                sku_code_snapshot=sku_code.code if sku_code else None,
                sku_version_snapshot=sku_version.version if sku_version else None,
                pallets_required=pallets_required,
                pcs=computed_pcs if computed_pcs is not None else li.get("pcs"),
                pcs_per_sleeve=li.get("pcs_per_sleeve"),
            )
            db.add(new_item)
            db.flush()
            if production_run_ids:
                _sync_production_run_links(db, new_item, production_run_ids)
            db.add(models.ShipmentPickingRequest(
                customer_shipment_id=shipment.id,
                customer_shipment_line_item_id=new_item.id,
                shipment_number=shipment_number,
                container_number=shipment.container_number,
                customer=customer,
                sku_code_id=sku_code_id,
                sku_version_id=sku_version_id,
                sku_code_snapshot=new_item.sku_code_snapshot,
                sku_version_snapshot=new_item.sku_version_snapshot,
                pallets_required=pallets_required,
                status="pending",
            ))

    db.flush()
    return shipment


class CustomerShipmentEditBlocked(ValueError):
    """Raised by update_customer_shipment the moment a blocked line-item
    change is found -- api/customer_shipment.py's PUT route catches this
    and turns it into the same friendly 409 shape as blocked_delete_reason
    already gets for DELETE."""


def blocked_delete_reason(db: Session, shipment: models.CustomerShipment) -> str | None:
    """A shipment can be deleted until work has started on it.

    Every shipment gets one Shipment Picking request per line item the moment
    it is created (create_customer_shipment), so "has a picking request" is
    true of EVERY shipment and cannot be the rule -- it made every Goods
    Outward record undeletable. What must block deletion is real work: a
    pallet already picked, or an Outward Vehicle Inspection that has been
    filled in (anything past Pending)."""
    picked = (
        db.query(models.ShipmentPickingPick.id)
        .join(models.ShipmentPickingRequest, models.ShipmentPickingRequest.id == models.ShipmentPickingPick.shipment_picking_request_id)
        .filter(models.ShipmentPickingRequest.customer_shipment_id == shipment.id)
        .first()
    )
    if picked:
        return "Pallets have already been picked for this shipment, so it can't be deleted."
    inspected = (
        db.query(models.OutwardVehicleInspection.id)
        .filter(models.OutwardVehicleInspection.customer_shipment_id == shipment.id, models.OutwardVehicleInspection.status != "pending")
        .first()
    )
    if inspected:
        return "Its Outward Vehicle Inspection has already been filled in, so this shipment can't be deleted."
    return None


def delete_customer_shipment(db: Session, shipment: models.CustomerShipment) -> None:
    """Delete a shipment nobody has worked on yet, together with what was
    created automatically for it: its (unpicked) picking requests, its line
    items and its still-Pending Outward Vehicle Inspection."""
    ovi_ids = [o.id for o in db.query(models.OutwardVehicleInspection.id).filter(models.OutwardVehicleInspection.customer_shipment_id == shipment.id)]
    if ovi_ids:
        db.query(models.OutwardVehicleInspectionImage).filter(models.OutwardVehicleInspectionImage.inspection_id.in_(ovi_ids)).delete(synchronize_session=False)
        db.query(models.OutwardVehicleInspection).filter(models.OutwardVehicleInspection.id.in_(ovi_ids)).delete(synchronize_session=False)
    db.query(models.ShipmentPickingRequest).filter(models.ShipmentPickingRequest.customer_shipment_id == shipment.id).delete(synchronize_session=False)
    db.query(models.CustomerShipmentLineItem).filter(models.CustomerShipmentLineItem.customer_shipment_id == shipment.id).delete(synchronize_session=False)
    db.flush()
    db.delete(shipment)


# ---------------------------------------------------------------------------
# 2026-12-15 -- Goods Outward status (migration 0130)
# ---------------------------------------------------------------------------
STATUS_LABELS = {
    "pending": "Pending",
    "pickup_in_process": "Pickup in Process",
    "pickup_complete": "Container Loaded",
    "out_for_delivery": "Out for Delivery",
    "delivered": "Delivered",
}


class StatusError(Exception):
    """A manual status change that is not allowed from the record's current status."""


def set_manual_status(db: Session, shipment: models.CustomerShipment, new_status: str, actor_user_id=None) -> str:
    """The manual part of the Goods Outward status workflow. The first three statuses are kept by the database as pallets are
    scanned (trigger in migration 0130); this moves a record between Container Loaded (stored as pickup_complete), Out for Delivery and Delivered:

        Container Loaded -> Out for Delivery -> Delivered      (forward)
        Delivered -> Out for Delivery -> Container Loaded      (correction; the screen only offers Delivered -> Out for Delivery)

    Delivered marks every pallet picked for the shipment as 'shipped'; stepping back from Delivered puts them back to 'picked'.
    Stepping back to Container Loaded hands the record back to the automatic rules (recomputed from the scans)."""
    current = shipment.status or "pending"
    forward = {("pickup_complete", "out_for_delivery"), ("out_for_delivery", "delivered")}
    back = {("delivered", "out_for_delivery"), ("out_for_delivery", "pickup_complete")}
    if (current, new_status) not in forward | back:
        raise StatusError(
            f"A record that is {STATUS_LABELS.get(current, current)} cannot be changed to {STATUS_LABELS.get(new_status, new_status)}."
            + (" Finish picking every pallet first." if new_status == "out_for_delivery" and current != "out_for_delivery" else "")
        )

    picked = (
        db.query(models.Pallet)
        .join(models.ShipmentPickingPick, models.ShipmentPickingPick.pallet_id == models.Pallet.id)
        .join(models.ShipmentPickingRequest, models.ShipmentPickingRequest.id == models.ShipmentPickingPick.shipment_picking_request_id)
        .filter(models.ShipmentPickingRequest.customer_shipment_id == shipment.id)
        .all()
    )
    if new_status == "delivered":
        for pallet in picked:
            if pallet.lifecycle_status == "picked":
                record_lifecycle_event(db, pallet, "shipped", actor_user_id=actor_user_id, shipment_number=shipment.shipment_number)
    elif current == "delivered":
        for pallet in picked:
            if pallet.lifecycle_status == "shipped":
                record_lifecycle_event(db, pallet, "picked", actor_user_id=actor_user_id, shipment_number=shipment.shipment_number,
                                       note="Delivered status reverted")

    if new_status == "pickup_complete":
        # back to the automatic statuses: park on 'pending' and let the database recompute it from the scans
        shipment.status = "pending"
        db.flush()
        db.execute(text("select goods_outward_recompute_status(:id)"), {"id": shipment.id})
        db.refresh(shipment)
    else:
        shipment.status = new_status
        db.flush()
    return shipment.status
