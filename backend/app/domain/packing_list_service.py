"""
Goods Outward -- "Print Packing List" (2026-09-25).

Replicates Cirkla's own "Last Mile Packing List" document exactly (same
layout, colors, fonts, placement -- built from a real sample the business
supplied), using reportlab, the same PDF library already used for the
Traceability export (traceability_service.py) -- no new dependency.

Two entry points, called in sequence by api/customer_shipment.py:
  1. save_packing_list_fields -- persists the operator-entered fields (PO
     No./PO Date/PI No./Ship To + each line item's UOM/Total Combo) onto
     the Customer Shipment / its line items, so a later reprint needs no
     re-entry.
  2. generate_packing_list_pdf -- pure read-and-render off whatever is
     currently saved, computing the two derived columns (Trays/Combo,
     Total Quantity (Trays)) at render time rather than storing them again.

Everything else on the goods-details table (SKU No., Description, HS Code,
Case Size, Trays/Sleeve, Sleeves/Combo) is read straight from the SKU
Version / SKU Code reference data an operator already filled in once via
the SKU Names admin screen (migration 0058) -- never re-entered here.
"""
import io
import os
import re
import uuid
from decimal import Decimal, InvalidOperation

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT, TA_RIGHT
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import Image, KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session, joinedload

from app.db import models

ASSETS_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "assets")
LOGO_PATH = os.path.join(ASSETS_DIR, "cirkla_logo.png")
# 2026-09-25 -- no seal/signature asset here by design: the corporate stamp
# and signature are filled in by hand on the printed copy, never replicated
# into the generated PDF. See generate_packing_list_pdf's footer.

# Colors sampled directly from the supplied sample document.
NAVY = colors.HexColor("#1F3864")
SECTION_BG = colors.HexColor("#D9E2F3")
BLACK = colors.black

COMPANY_NAME = "Cirkla Inc."
COMPANY_ADDRESS_LINES = ["1950 Fulenwider Rd, Gainesville, GA 30507"]

GOODS_COL_WIDTHS_PCT = [0.10, 0.19, 0.07, 0.08, 0.16, 0.08, 0.08, 0.09, 0.15]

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


def _sized_image(path: str, width: float) -> Image:
    """An Image flowable scaled to `width` with its native aspect ratio
    preserved (avoids distorting the logo/seal)."""
    from PIL import Image as PILImage
    with PILImage.open(path) as im:
        ratio = im.height / im.width
    return Image(path, width=width, height=width * ratio)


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


def _kv_row_style():
    # 2026-09-28 -- padding/leading re-tuned against a real reference copy
    # ("Last mile packing list D61.pdf"), measured row-by-row with
    # pdfplumber: a single-line row (Consignee/PO No./PO Date/PI No.) there
    # is consistently ~19pt tall and a 3-line one (Address/Ship To) ~36pt.
    # Row height here is (line count x leading) + top/bottom padding, and
    # the label column's leading (12, reportlab's un-overridden default)
    # is what a single-line row's height is actually driven by -- solving
    # both measurements together gives ~3.5/3.5 padding plus a tightened
    # 9.5 leading on the (multi-line) value cells, see _addr_paragraph.
    return TableStyle([
        ("FONTNAME", (0, 0), (0, -1), "Times-Bold"),
        ("FONTNAME", (1, 0), (1, -1), "Times-Roman"),
        ("FONTSIZE", (0, 0), (-1, -1), 10),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("GRID", (0, 0), (-1, -1), 0.75, BLACK),
        ("LEFTPADDING", (0, 0), (-1, -1), 6),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6),
        ("TOPPADDING", (0, 0), (-1, -1), 3.5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3.5),
    ])


def _section_bar(title: str, width: float):
    # 2026-09-28 -- same re-tuning pass: the reference's "SHIPMENT DETAILS"/
    # "GOODS DETAILS" bars measure ~22.5pt tall, not this function's
    # original 19pt (13pt leading + 3+3 padding) -- bumped to 4.5/4.5.
    style = ParagraphStyle("section", fontName="Helvetica-Bold", fontSize=11, textColor=NAVY, leading=13)
    t = Table([[Paragraph(title, style)]], colWidths=[width])
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), SECTION_BG),
        ("GRID", (0, 0), (-1, -1), 0.75, BLACK),
        ("LEFTPADDING", (0, 0), (-1, -1), 6),
        ("TOPPADDING", (0, 0), (-1, -1), 4.5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4.5),
    ]))
    return t


def _addr_paragraph(text: str | None, bold_first_line: bool = False):
    # leading tightened 12 -> 9.5 (see _kv_row_style's comment) so a 3-line
    # address block doesn't dwarf the reference's own compact one.
    style = ParagraphStyle("addr", fontName="Times-Roman", fontSize=10, leading=9.5)
    if not text:
        return Paragraph("—", style)
    lines = [l.strip() for l in text.replace("\r\n", "\n").split("\n") if l.strip()]
    return Paragraph("<br/>".join(lines) or "—", style)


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


def generate_packing_list_pdf(db: Session, shipment: models.CustomerShipment) -> bytes:
    # Re-load with everything needed in one shot.
    shipment = (
        db.query(models.CustomerShipment)
        .options(
            joinedload(models.CustomerShipment.line_items).joinedload(models.CustomerShipmentLineItem.sku_code),
            joinedload(models.CustomerShipment.line_items).joinedload(models.CustomerShipmentLineItem.sku_version),
        )
        .filter(models.CustomerShipment.id == shipment.id)
        .one()
    )
    customer = db.query(models.Customer).filter(models.Customer.name == shipment.customer).first()

    page_size = landscape(A4)
    usable_width = page_size[0] - 20 * mm

    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf, pagesize=page_size,
        topMargin=10 * mm, bottomMargin=10 * mm, leftMargin=10 * mm, rightMargin=10 * mm,
    )

    # -- Header: logo left, company name/address centered -------------------
    # 2026-09-29 -- previously a 2-column table (logo | company text), which
    # left-shifted the "centered" company paragraph: centered within its own
    # cell (from the logo's right edge to the page edge) is not the same as
    # centered on the page. Fixed with a 3-column layout, logo | company text
    # | blank spacer the same width as the logo column, so the middle
    # column's own center lands on the true page center.
    LOGO_COL_WIDTH = 45 * mm
    company_style = ParagraphStyle("company", fontName="Times-Bold", fontSize=11, leading=14, alignment=TA_CENTER)
    company_html = "<br/>".join([COMPANY_NAME] + COMPANY_ADDRESS_LINES)
    if os.path.exists(LOGO_PATH):
        logo_cell = _sized_image(LOGO_PATH, 34 * mm)
    else:
        logo_cell = Paragraph("CIRKLA", ParagraphStyle("logo", fontName="Helvetica-Bold", fontSize=16))
    header_cells = [logo_cell, Paragraph(company_html, company_style), ""]
    header_table = Table(
        [header_cells],
        colWidths=[LOGO_COL_WIDTH, usable_width - 2 * LOGO_COL_WIDTH, LOGO_COL_WIDTH],
    )
    header_table.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 6),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))

    # -- Title band -----------------------------------------------------------
    # 2026-09-28 -- the reference's title band measures ~57pt tall, noticeably
    # more breathing room than this originally shipped with (9/9 padding).
    # 2026-09-28 -- reportlab's un-set Paragraph leading defaults to a flat 12pt
    # regardless of fontSize (it is NOT auto-scaled to ~1.2x), so a 20pt title
    # left at the default was only ever going to render a 12pt-tall text line
    # no matter how much TOPPADDING/BOTTOMPADDING got added around it. Measured
    # against the reference ("Last mile packing list D61.pdf") with pdfplumber,
    # the title band there is ~57.2pt tall; an explicit leading=24 (the usual
    # ~1.2x for a 20pt font) plus 16.5/16.5 padding lands at 24+16.5+16.5=57,
    # matching that target almost exactly.
    title_style = ParagraphStyle(
        "title", fontName="Helvetica-Bold", fontSize=20, leading=24, textColor=NAVY, alignment=TA_CENTER
    )
    title_table = Table([[Paragraph("PACKING LIST", title_style)]], colWidths=[usable_width])
    title_table.setStyle(TableStyle([
        ("TOPPADDING", (0, 0), (-1, -1), 16.5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 16.5),
    ]))

    # -- Shipment Details -------------------------------------------------
    label_w = usable_width * 0.22
    value_w = usable_width - label_w
    ship_date = shipment.po_date.strftime("%-d-%b-%y") if shipment.po_date else "—"
    consignee_address = customer.address if customer else None
    ship_to = shipment.ship_to_address or consignee_address

    label_style = ParagraphStyle("lbl", fontName="Times-Bold", fontSize=10)
    shipment_rows = [
        [Paragraph("Consignee", label_style), _addr_paragraph(shipment.customer)],
        [Paragraph("Address", label_style), _addr_paragraph(consignee_address)],
        [Paragraph("Ship To", label_style), _addr_paragraph(ship_to)],
        [Paragraph("PO No.", label_style), _addr_paragraph(shipment.po_number)],
        [Paragraph("PO Date", label_style), _addr_paragraph(ship_date if shipment.po_date else None)],
        [Paragraph("Trailer / Truck No.", label_style), _addr_paragraph(shipment.trailer_number)],
    ]
    shipment_table = Table(shipment_rows, colWidths=[label_w, value_w])
    shipment_table.setStyle(_kv_row_style())

    # -- Goods Details ------------------------------------------------------
    goods_widths = [usable_width * p for p in GOODS_COL_WIDTHS_PCT]
    hdr_style = ParagraphStyle("gh", fontName="Times-Bold", fontSize=9.5, alignment=TA_CENTER, leading=12)
    cell_c = ParagraphStyle("gc", fontName="Times-Roman", fontSize=9.5, alignment=TA_CENTER, leading=12)
    cell_l = ParagraphStyle("gl", fontName="Times-Roman", fontSize=9.5, alignment=TA_LEFT, leading=12)
    bold_c = ParagraphStyle("gbc", fontName="Times-Bold", fontSize=9.5, alignment=TA_CENTER, leading=12)

    headers = [
        "SKU No.", "Description Of Goods", "UOM", "Total Combo",
        "Case Size (mm)", "Trays/ Sleeve", "Sleeves/ Combo", "Trays/ Combo", "Total Quantity (Trays)",
    ]
    goods_data = [[Paragraph(h, hdr_style) for h in headers]]

    def fmt(v):
        if v is None:
            return "—"
        v = v.quantize(Decimal(1)) if v == v.to_integral_value() else v
        return f"{v:,}"

    total_combo_sum = Decimal(0)
    total_qty_sum = Decimal(0)
    for li in sorted(shipment.line_items, key=lambda x: x.sku_code_snapshot or ""):
        sc = li.sku_code
        sv = li.sku_version
        key = _sku_key(sc, li.sku_code_snapshot)
        sku_no = PACKING_LIST_SKU_NO.get(key) or (sc.sku_code if sc and sc.sku_code else None) or li.sku_code_snapshot or "—"
        description = (sc.description if sc else None) or li.sku_code_snapshot or "—"
        case_size = PACKING_LIST_CASE_SIZE_MM.get(key) or (sv.case_size if sv else None) or "—"
        trays_per_sleeve = _num(sv.prod_pcs_per_sleeve) if sv else None
        sleeves_per_combo = _num(sv.prod_sleeve_per_case) if sv else None
        trays_per_combo = (
            trays_per_sleeve * sleeves_per_combo
            if trays_per_sleeve is not None and sleeves_per_combo is not None
            else None
        )
        total_combo = li.total_combo
        total_qty = total_combo * trays_per_combo if total_combo is not None and trays_per_combo is not None else None

        if total_combo is not None:
            total_combo_sum += total_combo
        if total_qty is not None:
            total_qty_sum += total_qty

        goods_data.append([
            Paragraph(sku_no, cell_c),
            Paragraph(description, cell_l),
            Paragraph(li.uom or "—", cell_c),
            Paragraph(fmt(total_combo), cell_c),
            Paragraph(case_size, cell_c),
            Paragraph(fmt(trays_per_sleeve), cell_c),
            Paragraph(fmt(sleeves_per_combo), cell_c),
            Paragraph(fmt(trays_per_combo), cell_c),
            Paragraph(fmt(total_qty), cell_c),
        ])

    def fmt_total(v):
        return f"{v:,.0f}" if v else "—"

    goods_data.append([
        Paragraph("Total", bold_c), "", "",
        Paragraph(fmt_total(total_combo_sum), bold_c), "", "", "", "",
        Paragraph(fmt_total(total_qty_sum), bold_c),
    ])
    last_row = len(goods_data) - 1

    # 2026-09-28 -- the reference's own goods-table rows measure noticeably
    # taller than this shipped with (a 2-line data row ~36.65pt vs. this
    # table's original 31pt at 3.5/3.5 padding) -- bumped to 6/6.
    goods_table = Table(goods_data, colWidths=goods_widths, repeatRows=1)
    goods_table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), SECTION_BG),
        ("GRID", (0, 0), (-1, -1), 0.75, BLACK),
        ("SPAN", (0, last_row), (1, last_row)),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 5),
        ("RIGHTPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))

    # -- Footer: signature line -------------------------------------------
    # 2026-09-25 -- the corporate seal/signature are deliberately NOT
    # rendered here: they get filled in by hand on the printed copy, not
    # replicated onto every auto-generated PDF. Leave "For Cirkla Inc." plus
    # blank space for that physical stamp/signature instead.
    footer_style = ParagraphStyle("footer", fontName="Times-Bold", fontSize=11, alignment=TA_RIGHT)
    footer_inner = [Spacer(1, 10 * mm), Paragraph("For Cirkla Inc.", footer_style), Spacer(1, 20 * mm)]
    footer_flowables = [KeepTogether(footer_inner)]

    story = [
        header_table,
        Table([[""]], colWidths=[usable_width], style=TableStyle([("LINEBELOW", (0, 0), (-1, -1), 1.5, NAVY)])),
        title_table,
        _section_bar("SHIPMENT DETAILS", usable_width),
        shipment_table,
        _section_bar("GOODS DETAILS", usable_width),
        # 2026-09-28 -- the reference has a real ~7pt gap here (measured
        # directly, not just visual guesswork) between the bar and the
        # table it labels; this was a placeholder 0 before.
        Spacer(1, 7),
        goods_table,
        *footer_flowables,
    ]

    # -- Page 2: every pallet picked for this shipment (No. / Batch number / Pallet number) --------------------------
    picked_rows = _picked_pallet_rows(db, shipment)
    if picked_rows:
        h_style = ParagraphStyle("pk_h", fontName="Times-Bold", fontSize=10.5, leading=13, alignment=TA_CENTER)
        c_style = ParagraphStyle("pk_c", fontName="Times-Roman", fontSize=10.5, leading=13, alignment=TA_CENTER)
        pk_data = [[Paragraph("No.", h_style), Paragraph("Batch Number", h_style), Paragraph("Pallet Number", h_style)]]
        for n, (batch, pallet_no) in enumerate(picked_rows, start=1):
            pk_data.append([Paragraph(str(n), c_style), Paragraph(batch, c_style), Paragraph(pallet_no, c_style)])
        pk_widths = [usable_width * 0.12, usable_width * 0.44, usable_width * 0.44]
        pk_table = Table(pk_data, colWidths=pk_widths, repeatRows=1)
        pk_table.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), SECTION_BG),
            ("GRID", (0, 0), (-1, -1), 0.75, BLACK),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("TOPPADDING", (0, 0), (-1, -1), 3),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
        ]))
        count_style = ParagraphStyle("pk_n", fontName="Times-Bold", fontSize=10.5, leading=13, alignment=TA_RIGHT)
        story += [
            PageBreak(),
            _section_bar(f"PICKED PALLETS  -  {shipment.shipment_number}", usable_width),
            Spacer(1, 7),
            pk_table,
            Spacer(1, 6),
            Paragraph(f"Total pallets: {len(picked_rows)}", count_style),
        ]

    def _border(canvas, _doc):
        canvas.saveState()
        canvas.setStrokeColor(BLACK)
        canvas.setLineWidth(1.5)
        canvas.rect(
            _doc.leftMargin - 2, _doc.bottomMargin - 2,
            _doc.width + 4, _doc.height + 4,
        )
        canvas.restoreState()

    doc.build(story, onFirstPage=_border, onLaterPages=_border)
    return buf.getvalue()
