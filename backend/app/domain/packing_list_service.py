"""
Goods Outward -- "Print Packing List" (2026-09-25; redesigned 2026-12-10).

The document is drawn by packing_list_pdf.py (a pure renderer, measured from the approved reference
Packing_List_CIPI-261204001.pdf: Inter / Fraunces / JetBrains Mono, green bars, yellow total, two-column pallet
appendix). This module only gathers the shipment's values from the database and hands them over.

Two entry points, called in sequence by api/customer_shipment.py:
  1. save_packing_list_fields -- persists the operator-entered fields (PO
     No./PO Date/PI No./Ship To + each line item's UOM/Total Combo) onto
     the Customer Shipment / its line items, so a later reprint needs no
     re-entry.
  2. generate_packing_list_pdf -- pure read-and-render off whatever is
     currently saved, computing the two derived columns (Trays/Combo,
     Total Trays) at render time rather than storing them again.

Everything on the goods-details table (SKU No., Description, case size, trays/sleeve, sleeves/combo) is read straight
from the SKU Version / SKU Code reference data an operator already filled in once via the SKU Names admin screen
(migration 0058) -- never re-entered here. The reference layout has six columns, so case size, trays per sleeve and
sleeves per combo are shown on the small grey line under each description.
"""
import io
import os
import re
import uuid
from datetime import datetime
from zoneinfo import ZoneInfo
from decimal import Decimal, InvalidOperation

from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session, joinedload

from app.db import models
from app.domain import packing_list_pdf

COMPANY_NAME = "Cirkla Inc."
COMPANY_ADDRESS = "1950 Fulenwider Rd, Gainesville, GA 30507"

# 2026-12-08 -- fixed per FG SKU on the packing list (keyed by SKU Name): the SKU No. the customer (Fieldale) uses, and the
# shipping case size in mm. They override whatever is stored on the SKU / SKU Version; any other SKU falls back to its own
# SKU Code and stored Case Size. HS Code and PI No. are no longer on the packing list.
PACKING_LIST_SKU_NO = {"3D": "96.25.0660", "3P": "96.25.0665", "7S": "96.25.0670", "8P": "96.25.0675"}
PACKING_LIST_CASE_SIZE_MM = {
    "3P": "1110 x 1062 x 1115 mm", "3D": "1110 x 1062 x 1115 mm",
    "7S": "1124 x 1064 x 1140 mm", "8P": "1124 x 1064 x 1140 mm",
}


def _sku_key(sc, snapshot) -> str:
    """The FG SKU Name (3D / 3P / 7S / 8P) of a line, from the SKU or the name saved on the line."""
    return ((sc.code if sc and sc.code else None) or snapshot or "").strip().upper()


def _num(v) -> Decimal | None:
    if v is None:
        return None
    if isinstance(v, Decimal):
        return v
    try:
        return Decimal(str(v).strip())
    except (InvalidOperation, ValueError):
        return None


def save_packing_list_fields(
    db: Session,
    shipment: models.CustomerShipment,
    *,
    po_number: str | None,
    po_date,
    pi_number: str | None,
    ship_to_address: str | None,
    line_items: list[dict],
    trailer_number: str | None = None,
) -> models.CustomerShipment:
    """Persists the operator-entered packing-list fields. Caller commits,
    same convention as every other *_service.py save function here."""
    shipment.po_number = (po_number or "").strip() or None
    shipment.po_date = po_date
    shipment.pi_number = (pi_number or "").strip() or None
    shipment.ship_to_address = (ship_to_address or "").strip() or None
    shipment.trailer_number = (trailer_number or "").strip() or None

    by_id = {str(li.id): li for li in shipment.line_items}
    for entry in line_items:
        li = by_id.get(str(entry.get("id")))
        if not li:
            continue
        uom = entry.get("uom")
        li.uom = (uom or "").strip() or None
        li.total_combo = _num(entry.get("total_combo"))

        # 2026-09-28 -- HS Code / Case Size / Trays-Sleeve / Sleeves-Combo
        # are still SKU-Version-level reference data (same "once per SKU
        # Version" home as the SKU Names admin screen), NOT a per-shipment
        # override -- so a value typed in here is written back onto the
        # line item's own SKU Version, not just this line item, and shows
        # up on the SKU Names admin screen and every other shipment of that
        # SKU Version from now on. Blank/omitted stays untouched (never
        # clobbers an existing value with blank), and there's simply
        # nowhere to save it if this line item has no SKU Version linked.
        sv = li.sku_version
        if sv is not None:
            hs_code = entry.get("hs_code")
            if hs_code is not None and str(hs_code).strip():
                sv.hs_code = str(hs_code).strip()
            case_size = entry.get("case_size")
            if case_size is not None and str(case_size).strip():
                sv.case_size = str(case_size).strip()
            trays_per_sleeve = entry.get("trays_per_sleeve")
            if trays_per_sleeve is not None and str(trays_per_sleeve).strip():
                sv.prod_pcs_per_sleeve = str(trays_per_sleeve).strip()
            sleeves_per_combo = entry.get("sleeves_per_combo")
            if sleeves_per_combo is not None and str(sleeves_per_combo).strip():
                sv.prod_sleeve_per_case = str(sleeves_per_combo).strip()

    db.flush()
    return shipment


def _picked_pallet_rows(db: Session, shipment: models.CustomerShipment) -> list[tuple[str, str]]:
    """Every pallet picked against this shipment, as (batch line, pallet number), in pick order.

    The batch line is the one printed under each FG QR: SKU - date (MMDDYYYY) - shift letter - machine, e.g. 3P-11032026-A-P1,
    built from the Shift Record that produced the pallet. A pallet with no Shift Record falls back to its stored batch code."""
    picks = (
        db.query(models.ShipmentPickingPick)
        .join(models.ShipmentPickingRequest, models.ShipmentPickingRequest.id == models.ShipmentPickingPick.shipment_picking_request_id)
        .options(joinedload(models.ShipmentPickingPick.pallet))
        .filter(models.ShipmentPickingRequest.customer_shipment_id == shipment.id)
        .order_by(models.ShipmentPickingPick.picked_at, models.ShipmentPickingPick.id)
        .all()
    )
    pallets = [pk.pallet for pk in picks if pk.pallet is not None]
    if not pallets:
        return []
    src = db.execute(
        text(
            "select p.id as pallet_id, sr.record_date, sr.shift, mc.code as machine "
            "from pallets p "
            "left join shift_records sr on sr.qr_generation_id = p.source_qr_generation_id "
            "left join machines mc on mc.id = sr.machine_id "
            "where p.id in :ids"
        ).bindparams(bindparam("ids", expanding=True)),
        {"ids": [pl.id for pl in pallets]},
    ).all()
    by_pallet = {}
    for r in src:
        by_pallet.setdefault(r.pallet_id, r)
    rows: list[tuple[str, str]] = []
    for pl in pallets:
        r = by_pallet.get(pl.id)
        batch = "—"
        if r is not None and r.record_date is not None and r.shift:
            shift = re.sub(r"^shift\s*", "", str(r.shift), flags=re.I).strip()
            batch = "-".join(
                x for x in [pl.sku_code_snapshot, r.record_date.strftime("%m%d%Y"), shift, r.machine] if x
            )
        elif pl.batch_code:
            batch = pl.batch_code
        rows.append((batch, pl.display_id))
    return rows


_KEEP_UPPER = {"LLC", "INC", "LP", "LLP", "USA", "US", "PO", "NW", "NE", "SW", "SE", "II", "III", "IV", "HWY"}
_CITY_STATE_ZIP = re.compile(r"^(.*?[A-Za-z.])[ ,]+([A-Za-z]{2})[ ,]+(\d{5}(?:-\d{4})?)$")


def _tidy_word(w: str) -> str:
    core = w.strip(".,")
    if core.upper() in _KEEP_UPPER:
        return w.upper() if core.upper() != "HWY" else w.title()
    return w[:1].upper() + w[1:].lower() if w.isupper() or w.islower() else w


def _tidy_line(ln: str) -> str:
    """One address line, made uniform: single spaces, no stray trailing comma, ALL-CAPS / all-lower text turned into Title
    Case (LLC / INC / PO / USA ... kept upper), and "City, ST 12345" always written with the comma and the state upper."""
    ln = re.sub(r"\s+", " ", ln).strip().strip(",").strip()
    ln = re.sub(r"(?i)\b(P\.?\s?O\.?\s+BOX\s+\d+)\s+(?=[A-Za-z])", r"\1, ", ln)       # "PO Box 558 Baldwin" -> "PO Box 558, Baldwin"
    if not ln or ln.upper().startswith("ATTN"):
        return ln
    m = _CITY_STATE_ZIP.match(ln)
    if m:
        city, state, zip_ = m.groups()
        city = city.rstrip(", ")
        if city.isupper() or city.islower():
            city = " ".join(_tidy_word(w) for w in city.split(" "))
        return f"{city}, {state.upper()} {zip_}"
    if ln.isupper() or ln.islower():
        ln = " ".join(_tidy_word(w) for w in ln.split(" "))
    return ln


def _lines(text_value: str | None) -> list[str]:
    """A stored multi-line address as its non-empty lines, tidied so every address on the packing list reads the same way
    (spacing, capitalisation, commas -- see _tidy_line)."""
    if not text_value:
        return []
    # an address typed on one line ("NAME PO BOX 558 CITY, GA 30511"): start the PO Box on its own line
    raw = re.sub(r"(?<=\S)\s+(P\.?\s?O\.?\s+BOX\b)", r"\n\1", text_value, flags=re.I)
    return [_tidy_line(ln) for ln in raw.replace("\r\n", "\n").split("\n") if ln.strip()]


def _fmt_int(v: Decimal | None) -> str:
    if v is None:
        return ""
    return f"{v.quantize(Decimal(1)) if v == v.to_integral_value() else v:,}"


def generate_packing_list_pdf(db: Session, shipment: models.CustomerShipment) -> bytes:
    # Re-load with everything needed in one shot.
    shipment = (
        db.query(models.CustomerShipment)
        .options(
            joinedload(models.CustomerShipment.line_items).joinedload(models.CustomerShipmentLineItem.sku_code),
            joinedload(models.CustomerShipment.line_items).joinedload(models.CustomerShipmentLineItem.sku_version),
            joinedload(models.CustomerShipment.line_items).joinedload(models.CustomerShipmentLineItem.sales_order),
        )
        .filter(models.CustomerShipment.id == shipment.id)
        .one()
    )
    customer = db.query(models.Customer).filter(models.Customer.name == shipment.customer).first()
    consignee_address = customer.address if customer else None
    ship_to = shipment.ship_to_address or consignee_address

    rows: list[packing_list_pdf.PackingListRow] = []
    # Sales orders on this record (migration 0141): with several, each row names its PO and the header lists them all.
    orders = {}
    for li in shipment.line_items:
        if li.sales_order is not None:
            orders[li.sales_order.id] = li.sales_order
    multi_so = len(orders) > 1

    def _po_ref(li) -> str:
        so = li.sales_order
        return (so.customer_po or so.sales_order_number) if so is not None else (shipment.po_number or "")

    for li in sorted(shipment.line_items, key=lambda x: (_po_ref(x) if multi_so else "", x.sku_code_snapshot or "")):
        sc, sv = li.sku_code, li.sku_version
        key = _sku_key(sc, li.sku_code_snapshot)
        sku_no = PACKING_LIST_SKU_NO.get(key) or (sc.sku_code if sc and sc.sku_code else None) or li.sku_code_snapshot or "—"
        description = (sc.description if sc else None) or li.sku_code_snapshot or "—"
        case_size = PACKING_LIST_CASE_SIZE_MM.get(key) or (sv.case_size if sv else None)
        trays_per_sleeve = _num(sv.prod_pcs_per_sleeve) if sv else None
        sleeves_per_combo = _num(sv.prod_sleeve_per_case) if sv else None
        trays_per_combo = (
            trays_per_sleeve * sleeves_per_combo
            if trays_per_sleeve is not None and sleeves_per_combo is not None
            else None
        )
        parts = []
        if case_size:
            parts.append(f"Case size {str(case_size).replace(' x ', ' × ')}")
        if trays_per_sleeve is not None:
            parts.append(f"{_fmt_int(trays_per_sleeve)} trays/sleeve")
        if sleeves_per_combo is not None:
            parts.append(f"{_fmt_int(sleeves_per_combo)} sleeves/combo")
        rows.append(packing_list_pdf.PackingListRow(
            sku_no=sku_no,
            description=description,
            detail="  ·  ".join(parts),
            uom=li.uom,
            po_ref=_po_ref(li) if multi_so else "",
            qty=li.total_combo,
            trays_per_combo=trays_per_combo,
        ))

    po_date = f"{shipment.po_date.day} {shipment.po_date:%b %Y}" if shipment.po_date else ""
    po_number = shipment.po_number or shipment.customer_po or ""
    if multi_so:
        so_list = sorted(orders.values(), key=lambda o: o.sales_order_number)
        po_number = ", ".join(dict.fromkeys((o.customer_po or o.sales_order_number) for o in so_list))
        dates = list(dict.fromkeys(f"{o.po_date.day} {o.po_date:%b %Y}" for o in so_list if o.po_date))
        po_date = ", ".join(dates)
    today = datetime.now(ZoneInfo("America/New_York")).date()     # Ship Date = the day the packing list is generated
    ship_date = f"{today.day} {today:%b %Y}"
    data = packing_list_pdf.PackingListData(
        reference=shipment.shipment_number,
        consignee=_tidy_line(shipment.customer or ""),
        address_lines=_lines(consignee_address),
        ship_to_lines=_lines(ship_to),
        po_number=po_number,
        po_date=po_date,
        ship_date=ship_date,
        trailer=shipment.trailer_number or "",
        rows=rows,
        pallets=_picked_pallet_rows(db, shipment),
        company_name=COMPANY_NAME,
        company_address=COMPANY_ADDRESS,
    )
    return packing_list_pdf.render_packing_list(data)
