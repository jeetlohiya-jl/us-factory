"""Sales orders and Goods Outward records (migration 0141).

A Goods Outward record (customer_shipments) is the physical shipment: one pick, one truck, one packing list. Each of its
lines can belong to a sales order (customer_shipment_line_items.sales_order_id, with ship_trays = trays of that sales order
on this record). So a record can carry several sales orders, and one sales order can be spread over several records.

Rules kept here:
  * only sales orders of the SAME customer can share a record;
  * a line that already has picked pallets never moves or disappears (its record keeps it);
  * trays "remaining" on a sales order = ordered - the trays on lines pointing at it.
Callers commit.
"""
from __future__ import annotations

import math
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.db import models
from app.domain import customer_shipment_service as css


class SalesOrderError(ValueError):
    pass


def _same(a: str | None, b: str | None) -> bool:
    return (a or "").strip().lower() == (b or "").strip().lower()


def _version_and_pallets(db: Session, sku_code_id, trays: int):
    ver = (
        db.query(models.SkuVersion)
        .filter(models.SkuVersion.sku_code_id == sku_code_id, models.SkuVersion.is_active.is_(True))
        .order_by(models.SkuVersion.prod_total_pcs_per_pallet.is_(None), models.SkuVersion.version.desc())
        .first()
    )
    tpp = ver.prod_total_pcs_per_pallet if ver else None
    pallets = max(1, math.ceil(trays / tpp)) if tpp and tpp > 0 else 1
    return ver, pallets


def _line_has_picks(db: Session, li: models.CustomerShipmentLineItem) -> bool:
    return css.blocked_line_item_edit_reason(db, li) is not None


def remaining_by_sku(db: Session, so: models.SalesOrder) -> list[dict]:
    """[{sku_code_id, sku_code, ordered, allocated, remaining}] for one sales order."""
    out = []
    for ln in so.lines:
        allocated = (
            db.query(models.CustomerShipmentLineItem)
            .filter(models.CustomerShipmentLineItem.sales_order_id == so.id, models.CustomerShipmentLineItem.sku_code_id == ln.sku_code_id)
            .all()
        )
        used = sum(int(x.ship_trays or 0) for x in allocated)
        out.append({
            "sku_code_id": ln.sku_code_id, "sku_code": ln.sku_code_snapshot,
            "ordered": int(ln.ordered_trays or 0), "allocated": used,
            "remaining": max(0, int(ln.ordered_trays or 0) - used),
        })
    return out


def _add_line(db: Session, shipment: models.CustomerShipment, so: models.SalesOrder, sku_code_id, sku_code: str | None,
              trays: int, ordered: int) -> models.CustomerShipmentLineItem:
    ver, pallets = _version_and_pallets(db, sku_code_id, trays)
    li = models.CustomerShipmentLineItem(
        customer_shipment_id=shipment.id, sku_code_id=sku_code_id,
        sku_version_id=ver.id if ver else None, sku_code_snapshot=sku_code,
        sku_version_snapshot=ver.version if ver else None,
        pallets_required=pallets, po_trays=ordered, sales_order_id=so.id, ship_trays=trays,
    )
    db.add(li)
    db.flush()
    db.add(models.ShipmentPickingRequest(
        customer_shipment_id=shipment.id, customer_shipment_line_item_id=li.id,
        shipment_number=shipment.shipment_number, container_number=shipment.container_number, customer=shipment.customer,
        sku_code_id=sku_code_id, sku_version_id=li.sku_version_id, sku_code_snapshot=li.sku_code_snapshot,
        sku_version_snapshot=li.sku_version_snapshot, pallets_required=pallets, status="pending",
    ))
    return li


def _refresh(db: Session, shipment: models.CustomerShipment) -> None:
    """Totals on the record after its sales orders changed."""
    db.flush()
    db.refresh(shipment)
    lines = shipment.line_items
    total = sum(int(li.po_trays or 0) for li in lines if li.sales_order_id)
    shipment.po_trays = total or shipment.po_trays
    ovi = db.query(models.OutwardVehicleInspection).filter(
        models.OutwardVehicleInspection.customer_shipment_id == shipment.id, models.OutwardVehicleInspection.status == "pending").first()
    if ovi:
        pal = sum(int(li.pallets_required or 0) for li in lines)
        ovi.quantity = str(pal) if pal else None
    db.flush()
    db.execute(text("select goods_outward_recompute_status(:id)"), {"id": str(shipment.id)})


def create_sales_order(db: Session, *, customer: str, number: str, customer_po: str | None, po_date, lines: list[dict]) -> models.SalesOrder:
    customer, number = (customer or "").strip(), (number or "").strip()
    if not customer or not number:
        raise SalesOrderError("Customer and Sales Order number are required.")
    good = [l for l in lines if l.get("sku_code_id") and int(l.get("ordered_trays") or 0) > 0]
    if not good:
        raise SalesOrderError("Add at least one SKU with a tray quantity.")
    dup = db.query(models.SalesOrder).filter(
        text("upper(sales_order_number) = upper(:n) and upper(customer) = upper(:c)").bindparams(n=number, c=customer)).first()
    if dup:
        raise SalesOrderError(f"Sales order {number} already exists for {customer}.")
    codes = {s.id: s.code for s in db.query(models.SkuCode).filter(models.SkuCode.id.in_([l["sku_code_id"] for l in good]))}
    so = models.SalesOrder(sales_order_number=number, customer=customer, customer_po=(customer_po or None), po_date=po_date)
    db.add(so)
    db.flush()
    merged: dict = {}
    for l in good:
        merged[l["sku_code_id"]] = merged.get(l["sku_code_id"], 0) + int(l["ordered_trays"])
    for sku_id, qty in merged.items():
        db.add(models.SalesOrderLine(sales_order_id=so.id, sku_code_id=sku_id, sku_code_snapshot=codes.get(sku_id), ordered_trays=qty))
    db.flush()
    db.refresh(so)
    return so


def add_sales_order_to_shipment(db: Session, shipment: models.CustomerShipment, so: models.SalesOrder) -> dict:
    """Put a sales order on this record: its trays that are not yet picked anywhere are moved here (an empty Pending record
    they leave is deleted), and any trays not on any record yet get new lines."""
    if not _same(shipment.customer, so.customer):
        raise SalesOrderError(f"Sales order {so.sales_order_number} is for {so.customer}, but this record is for {shipment.customer}.")
    if any(li.sales_order_id == so.id for li in shipment.line_items):
        raise SalesOrderError(f"Sales order {so.sales_order_number} is already on this record.")
    moved = created = 0
    sources: set = set()
    others = (
        db.query(models.CustomerShipmentLineItem)
        .filter(models.CustomerShipmentLineItem.sales_order_id == so.id, models.CustomerShipmentLineItem.customer_shipment_id != shipment.id)
        .all()
    )
    for li in others:
        if _line_has_picks(db, li):
            continue  # picked pallets stay where they are
        src = li.customer_shipment_id
        li.customer_shipment_id = shipment.id
        req = db.query(models.ShipmentPickingRequest).filter(models.ShipmentPickingRequest.customer_shipment_line_item_id == li.id).first()
        if req:
            req.customer_shipment_id = shipment.id
            req.shipment_number, req.container_number, req.customer = shipment.shipment_number, shipment.container_number, shipment.customer
        sources.add(src)
        moved += 1
    db.flush()
    for ln in remaining_by_sku(db, so):
        if ln["remaining"] > 0:
            _add_line(db, shipment, so, ln["sku_code_id"], ln["sku_code"], ln["remaining"], ln["ordered"])
            created += 1
    so.shipment_created = True
    db.flush()
    emptied = 0
    for sid in sources:
        src = db.query(models.CustomerShipment).filter(models.CustomerShipment.id == sid).first()
        if not src:
            continue
        db.refresh(src)
        if not src.line_items and css.blocked_delete_reason(db, src) is None:
            css.delete_customer_shipment(db, src)
            emptied += 1
        else:
            _refresh(db, src)
    if not shipment.customer_po and so.customer_po:
        shipment.customer_po = so.customer_po
    if not shipment.po_date and so.po_date:
        shipment.po_date = so.po_date
    if not shipment.sales_order_number:
        shipment.sales_order_number = so.sales_order_number
    _refresh(db, shipment)
    return {"moved_lines": moved, "new_lines": created, "records_removed": emptied}


def remove_sales_order_from_shipment(db: Session, shipment: models.CustomerShipment, so: models.SalesOrder) -> int:
    mine = [li for li in shipment.line_items if li.sales_order_id == so.id]
    if not mine:
        raise SalesOrderError("That sales order is not on this record.")
    for li in mine:
        if _line_has_picks(db, li):
            raise SalesOrderError("Pallets have already been picked for this sales order on this record, so it can't be removed. Remove the picks first.")
    for li in mine:
        db.query(models.ShipmentPickingRequest).filter(models.ShipmentPickingRequest.customer_shipment_line_item_id == li.id).delete(synchronize_session=False)
        db.delete(li)
    db.flush()
    _refresh(db, shipment)
    return len(mine)


def create_shipment_for_remaining(db: Session, so: models.SalesOrder, *, shipment_number: str | None, actor_user_id=None) -> models.CustomerShipment:
    """A new Goods Outward record for the trays of this sales order that are on no record yet."""
    rem = [r for r in remaining_by_sku(db, so) if r["remaining"] > 0]
    if not rem:
        raise SalesOrderError(f"Sales order {so.sales_order_number} has nothing left to ship: every tray is already on a record.")
    number = (shipment_number or "").strip()
    if not number:
        n = db.query(models.CustomerShipmentLineItem.customer_shipment_id).filter(models.CustomerShipmentLineItem.sales_order_id == so.id).distinct().count() + 1
        number = f"{so.sales_order_number}-{n}"
        while db.query(models.CustomerShipment.id).filter(models.CustomerShipment.shipment_number == number).first():
            n += 1
            number = f"{so.sales_order_number}-{n}"
    elif db.query(models.CustomerShipment.id).filter(models.CustomerShipment.shipment_number == number).first():
        raise SalesOrderError(f"Shipment number {number} is already used.")
    items = []
    for r in rem:
        ver, pallets = _version_and_pallets(db, r["sku_code_id"], r["remaining"])
        items.append({"sku_code_id": r["sku_code_id"], "sku_version_id": ver.id if ver else None, "pallets_required": pallets})
    shipment = css.create_customer_shipment(db, customer=so.customer, shipment_number=number, line_items=items, actor_user_id=actor_user_id)
    db.refresh(shipment)
    by_sku = {r["sku_code_id"]: r for r in rem}
    for li in shipment.line_items:
        r = by_sku[li.sku_code_id]
        li.sales_order_id, li.ship_trays, li.po_trays = so.id, r["remaining"], r["ordered"]
    shipment.customer_po, shipment.po_date, shipment.sales_order_number = so.customer_po, so.po_date, so.sales_order_number
    so.shipment_created = True
    _refresh(db, shipment)
    return shipment
