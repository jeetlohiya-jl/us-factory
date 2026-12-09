"""
Shipment Picking -- receives its requirements exclusively from Customer
Shipment (one ShipmentPickingRequest per Customer Shipment line item, see
customer_shipment_service.create_customer_shipment). This module never
creates its own requests and never triggers RQC.

Picking is genuine QR-scan-driven, one scan per pallet -- deliberately NOT
the prototype's own spScanForRequest(), which auto-picks the first
available FG pallet by SKU with no real scan at all. That is exactly the
kind of "obvious implementation limitation" the spec (point 27) says not to
copy: this app already has a hard, explicit rule against FIFO/auto-
assignment (see material_consumption_service.py's own docstring --
"Explicit scan-driven selection only: NEVER FIFO, NEVER auto-assignment"),
and Shipment Picking must follow it too.

Reuses existing entities rather than duplicating them:
  - Pallet.lifecycle_status ("stored" -> "picked") + PalletLifecycleEvent,
    exactly like every other stage transition in this app
    (pallet_service.record_lifecycle_event).
  - StorageRecord IS "currently in FG Storage" -- picking a pallet deletes
    its StorageRecord (freeing the location), undoing a pick recreates one
    at the remembered prior location.
  - ShipmentPickingPick is the one genuinely new piece of information
    nothing existing tracks: which specific pallet was picked against
    which request, from which location (needed for undo).
"""
from __future__ import annotations

import re
from datetime import date

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.db import models
from app.domain.pallet_service import record_lifecycle_event, resolve_pallet_from_scan


class PickError(Exception):
    """Raised for any pick validation failure; api/shipment_picking.py maps
    this to a 400 with the message as-is."""


# The label's printed batch line: SKU - date (MMDDYYYY) - shift - machine, e.g. 3P-11032026-B-P1 (machine optional).
_BATCH_LINE_RE = re.compile(r"^\s*(?P<sku>.+?)-(?P<d>\d{8})-(?P<shift>[A-Za-z0-9]+)(?:-(?P<machine>[A-Za-z0-9]+))?\s*$")


def parse_batch_line(raw_scan: str):
    """('3P', date(2026, 11, 3), 'B', 'P1') for "3P-11032026-B-P1"; None when the text is not a batch line."""
    m = _BATCH_LINE_RE.match(raw_scan or "")
    if not m:
        return None
    d = m.group("d")
    try:
        when = date(int(d[4:]), int(d[:2]), int(d[2:4]))
    except ValueError:
        return None
    return m.group("sku"), when, m.group("shift"), m.group("machine")


def _resolve_pallet_by_batch_line(db: Session, request: models.ShipmentPickingRequest, raw_scan: str):
    """Typing the batch line under the QR picks ONE stored FG pallet of that batch (same SKU as the request): the
    lowest pallet number first, so entering it N times picks N pallets. Returns (batch_parsed, pallet or None)."""
    parsed = parse_batch_line(raw_scan)
    if parsed is None:
        return None, None
    sku, when, shift, machine = parsed
    pid = db.execute(
        text(
            """
            select p.id from pallets p
              join shift_records s on s.qr_generation_id = p.source_qr_generation_id and s.product = p.product
              join sku_codes k on k.id = s.fg_sku_code_id
              left join machines mc on mc.id = s.machine_id
             where p.product = :product and p.pallet_type = 'fg' and p.lifecycle_status = 'stored'
               and p.sku_code_id = :sku_id and s.record_date = :d
               and upper(regexp_replace(s.shift, '^\\s*shift\\s*', '', 'i')) = upper(:shift)
               and upper(k.code) = upper(:sku)
               and (cast(:machine as text) is null or upper(mc.code) = upper(:machine))
             order by p.display_id limit 1
            """
        ),
        {"product": request.product, "sku_id": request.sku_code_id, "d": when, "shift": shift, "sku": sku, "machine": machine},
    ).scalar()
    return parsed, (db.get(models.Pallet, pid) if pid else None)


def _recompute_status(request: models.ShipmentPickingRequest, picked_count: int) -> None:
    if picked_count <= 0:
        request.status = "pending"
    elif picked_count >= request.pallets_required:
        request.status = "complete"
    else:
        request.status = "partial"


def pick_pallet_for_request(
    db: Session,
    request: models.ShipmentPickingRequest,
    raw_scan: str,
    actor_user_id=None,
) -> models.ShipmentPickingPick:
    """Validates the scanned pallet against this request, then atomically:
    records the pick, frees its StorageRecord, and records the 'picked'
    lifecycle event. Never allows picking past pallets_required (spec point
    18's "cannot scan/pick more pallets than this quantity")."""
    if request.status == "complete":
        raise PickError("This shipment picking request is already complete.")

    pallet = resolve_pallet_from_scan(db, raw_scan, "fg")
    if pallet is None:
        # not a pallet number: the batch line printed under the QR (e.g. 3P-11032026-B-P1) picks one stored pallet of that batch
        batch, pallet = _resolve_pallet_by_batch_line(db, request, raw_scan)
        if batch is not None and pallet is None:
            raise PickError(
                f"No pallet of batch {raw_scan.strip()} is in FG Storage for this request's SKU "
                "(already picked, never put away, or the batch line does not match)."
            )
    if pallet is None:
        raise PickError("Pallet not found for this scan.")

    if pallet.lifecycle_status != "stored":
        raise PickError(f"Pallet {pallet.display_id} is not currently in FG Storage.")

    if pallet.sku_code_id != request.sku_code_id or pallet.sku_version_id != request.sku_version_id:
        raise PickError(
            f"Pallet {pallet.display_id} does not match this request's SKU / Version."
        )

    already = (
        db.query(models.ShipmentPickingPick)
        .filter(models.ShipmentPickingPick.shipment_picking_request_id == request.id)
        .filter(models.ShipmentPickingPick.pallet_id == pallet.id)
        .first()
    )
    if already:
        raise PickError(f"Pallet {pallet.display_id} has already been picked for this request.")

    picked_count = (
        db.query(models.ShipmentPickingPick.id)
        .filter(models.ShipmentPickingPick.shipment_picking_request_id == request.id)
        .count()
    )
    if picked_count >= request.pallets_required:
        raise PickError("This request already has its required number of pallets picked.")

    storage_record = (
        db.query(models.StorageRecord).filter(models.StorageRecord.pallet_id == pallet.id).first()
    )
    location_id = storage_record.location_id if storage_record else None
    if storage_record:
        db.delete(storage_record)

    pick = models.ShipmentPickingPick(
        shipment_picking_request_id=request.id,
        pallet_id=pallet.id,
        location_id=location_id,
        picked_by=actor_user_id,
    )
    db.add(pick)

    record_lifecycle_event(db, pallet, "picked", actor_user_id=actor_user_id, shipment_picking_request_id=str(request.id))

    _recompute_status(request, picked_count + 1)
    db.flush()
    return pick


def remove_pick(db: Session, pick: models.ShipmentPickingPick, actor_user_id=None) -> None:
    """Undo: recreates a StorageRecord at the pallet's remembered prior
    location and records a 'stored' lifecycle event again, matching the
    exact reverse of pick_pallet_for_request. Blocked once the request is
    already 'complete' -- matches the prototype's own hidden-remove-link
    behavior, but enforced server-side rather than just hidden in the UI."""
    request = pick.request
    if request.status == "complete":
        raise PickError("Cannot remove a pick from an already-complete request.")

    pallet = pick.pallet
    if pick.location_id:
        db.add(models.StorageRecord(
            storage_type="fg",
            pallet_id=pallet.id,
            location_id=pick.location_id,
            source_qr_generation_id=pallet.source_qr_generation_id,
            source_production_run_id=pallet.source_production_run_id,
            stored_by=actor_user_id,
        ))
    record_lifecycle_event(db, pallet, "stored", actor_user_id=actor_user_id)

    remaining = (
        db.query(models.ShipmentPickingPick.id)
        .filter(models.ShipmentPickingPick.shipment_picking_request_id == request.id)
        .filter(models.ShipmentPickingPick.id != pick.id)
        .count()
    )
    db.delete(pick)
    _recompute_status(request, remaining)
    db.flush()
