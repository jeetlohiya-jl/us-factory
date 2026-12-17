"""
Packing List PDF renderer -- 2026-12-10 redesign.

Pure drawing: takes a PackingListData (plain values, no database access) and returns the PDF bytes. All geometry, colors
and font sizes are measured from the approved reference document (Packing_List_CIPI-261204001.pdf), so a document built
from the same values renders identically to it. A4 portrait, ReportLab canvas, 15 mm margins.

Page 1  Packing List: logo + company block, title, SHIPMENT DETAILS panel, GOODS DETAILS table, sign-off.
Page 2+ Appendix "Pallets": every picked pallet as (No., Batch Number, Pallet Number) in two columns, with a TOTAL box.

Layout is flow-aware: the shipment panel grows with long addresses, goods rows grow with long descriptions and move to
continuation pages when they do not fit, and the pallet appendix paginates at 52 pallets per page. Page numbers
("PAGE 1 OF 3") are filled in after the page count is known.
"""
import io
import math
import os
from dataclasses import dataclass, field
from decimal import Decimal

from reportlab.lib.colors import Color
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.lib.utils import simpleSplit
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

ASSETS_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "assets")
FONTS_DIR = os.path.join(ASSETS_DIR, "fonts")
LOGO_PATH = os.path.join(ASSETS_DIR, "cirkla_logo.png")

# ---- fonts -----------------------------------------------------------------------------------------------------------
# role -> (TrueType file, built-in fallback if the file is missing)
_FONT_FILES = {
    "reg": ("Inter-Regular", "Helvetica"),
    "med": ("Inter-Medium", "Helvetica"),
    "semi": ("Inter-SemiBold", "Helvetica-Bold"),
    "bold": ("Inter-Bold", "Helvetica-Bold"),
    "serif": ("Fraunces-Bold", "Times-Bold"),
    # 2026-12-17 -- one text family on the whole document: the former monospace roles (labels, numbers, SKU / batch / pallet
    # numbers, footer) now use Inter too. Only the two display headings ("Packing List", "Pallets") stay in Fraunces.
    "mono": ("Inter-Regular", "Helvetica"),
    "mono_med": ("Inter-Medium", "Helvetica"),
}
_FONT: dict[str, str] = {}


def _fonts() -> dict[str, str]:
    """Registers the bundled TrueType fonts once; any missing file falls back to a built-in PDF font."""
    if _FONT:
        return _FONT
    for role, (name, fallback) in _FONT_FILES.items():
        path = os.path.join(FONTS_DIR, f"{name}.ttf")
        try:
            if name not in pdfmetrics.getRegisteredFontNames():
                pdfmetrics.registerFont(TTFont(name, path))
            _FONT[role] = name
        except Exception:  # missing / unreadable file -- still produce a PDF
            _FONT[role] = fallback
    return _FONT


# ---- colors (sampled from the reference) ------------------------------------------------------------------------------
GREEN = Color(0.122, 0.239, 0.165)
YELLOW = Color(0.925, 0.875, 0.659)
PANEL = Color(0.98, 0.973, 0.949)
MUTED = Color(0.435, 0.478, 0.439)
INK = Color(0.169, 0.169, 0.157)
LINE = Color(0.847, 0.863, 0.839)
WHITE = Color(1, 1, 1)

PW, PH = A4
L, R = 15 * mm, PW - 15 * mm        # content edges
W = R - L

GOODS_COLS = [L, 99.33, 352.81, 392.15, 429.29, 494.85, R]   # SKU | Description | UOM | Qty | Trays/Combo | Total Trays
GOODS_HEADERS = ["SKU No.", "Description of Goods", "UOM", "Qty", "Trays / Combo", "Total Trays"]
# When the packing list covers several sales orders, each row also says which PO it belongs to (a "PO No." column after SKU No.).
_COLS_SINGLE = list(GOODS_COLS)
_COLS_MULTI = [L, 90.0, 146.0, 332.0, 370.0, 410.0, 478.0, R]
_HDRS_MULTI = ["SKU No.", "PO No.", "Description of Goods", "UOM", "Qty", "Trays / Combo", "Total Trays"]
_D = 1            # index of the description column
ROW_H, TOTAL_H, COL_HDR_H, BAR_H = 31.6, 24.0, 17.6, 17.57
DESC_W = GOODS_COLS[2] - GOODS_COLS[1] - 8.0
_MULTI = False


def _set_layout(multi: bool) -> None:
    global GOODS_COLS, GOODS_HEADERS, DESC_W, _D, _MULTI
    _MULTI = multi
    GOODS_COLS = list(_COLS_MULTI if multi else _COLS_SINGLE)
    GOODS_HEADERS = list(_HDRS_MULTI if multi else ["SKU No.", "Description of Goods", "UOM", "Qty", "Trays / Combo", "Total Trays"])
    _D = 2 if multi else 1
    DESC_W = GOODS_COLS[_D + 1] - GOODS_COLS[_D] - 8.0
GOODS_BOTTOM_FINAL = 696.0         # the Total row must end above the sign-off block
GOODS_BOTTOM_MID = 764.0           # rows on a page that is followed by another goods page
PALLETS_PER_COL, PALLETS_PER_PAGE = 26, 52


# ---- data ------------------------------------------------------------------------------------------------------------
@dataclass
class PackingListRow:
    sku_no: str
    description: str
    detail: str = ""                        # small grey line under the description (case size / trays per sleeve ...)
    uom: str | None = None
    po_ref: str = ""                        # the customer PO of the sales order this line belongs to (shown when several POs)
    qty: Decimal | None = None              # Total Combo
    trays_per_combo: Decimal | None = None

    @property
    def total_trays(self) -> Decimal | None:
        if self.qty is None or self.trays_per_combo is None:
            return None
        return self.qty * self.trays_per_combo


@dataclass
class PackingListData:
    reference: str                          # the Packing List No. (shipment number)
    consignee: str = ""
    address_lines: list[str] = field(default_factory=list)
    ship_to_lines: list[str] = field(default_factory=list)   # a line starting with "ATTN" is set in the small grey style
    po_number: str = ""
    po_date: str = ""                       # already formatted, e.g. "4 Dec 2026"
    ship_date: str = ""                     # the date the packing list is generated (Ship Date), formatted like po_date
    trailer: str = ""
    rows: list[PackingListRow] = field(default_factory=list)
    pallets: list[tuple[str, str]] = field(default_factory=list)   # (batch number, pallet number) in pick order
    company_name: str = "Cirkla Inc."
    company_address: str = "1950 Fulenwider Rd, Gainesville, GA 30507"


def _fmt(v: Decimal | None) -> str:
    if v is None:
        return "—"
    if v == v.to_integral_value():
        v = v.quantize(Decimal(1))
    return f"{v:,}"


def _fmt_total(v: Decimal) -> str:
    return f"{v:,.0f}" if v else "—"


# ---- primitives ------------------------------------------------------------------------------------------------------
def _txt(c, x, base, s, font, size, color, align="l"):
    c.setFont(font, size)
    c.setFillColor(color)
    {"l": c.drawString, "r": c.drawRightString, "c": c.drawCentredString}[align](x, PH - base, s)


def _rect(c, x, top, w, h, fill=None, stroke=None, lw=0.5):
    c.setLineWidth(lw)
    if fill is not None:
        c.setFillColor(fill)
    if stroke is not None:
        c.setStrokeColor(stroke)
    c.rect(x, PH - top - h, w, h, fill=1 if fill is not None else 0, stroke=1 if stroke is not None else 0)


def _line(c, x0, x1, top0, top1, color, lw):
    c.setStrokeColor(color)
    c.setLineWidth(lw)
    c.line(x0, PH - top0, x1, PH - top1)


def _chrome(c, data: PackingListData, page_no: int, total_pages: int):
    """Logo, company block, green rule with the yellow accent, and the footer -- identical on every page."""
    f = _fonts()
    if os.path.exists(LOGO_PATH):
        c.drawImage(LOGO_PATH, L, PH - 31.26 - 25.44, width=85.04, height=25.44, mask="auto")
    else:
        _txt(c, L, 52, "CIRKLA", f["serif"], 16, GREEN)
    _txt(c, R, 41.10, data.company_name, f["reg"], 7.0, MUTED, "r")
    _txt(c, R, 51.02, data.company_address, f["reg"], 6.6, MUTED, "r")
    _line(c, L, R, 66.6142, 66.6142, GREEN, 1.1)
    _line(c, L, 150.2362, 68.8819, 68.8819, YELLOW, 2.2)
    _line(c, L, R, 779.53, 779.53, LINE, 0.5)
    _txt(c, L, 790.87, f"PACKING LIST  {data.reference}", f["mono"], 6.2, MUTED)
    _txt(c, PW / 2, 790.87, data.company_name.upper(), f["mono"], 6.2, MUTED, "c")
    _txt(c, R, 790.87, f"PAGE {page_no} OF {total_pages}", f["mono"], 6.2, MUTED, "r")


def _wrap(s: str, font: str, size: float, width: float) -> list[str]:
    return simpleSplit(s, font, size, width) or [""]


def _wrap_detail(s: str, font: str, size: float, width: float) -> list[str]:
    """Wraps the small grey line without collapsing its double spaces: a line that fits is kept exactly as given, a longer
    one breaks only at the "  ·  " separators (a single part wider than the column is word-wrapped)."""
    if pdfmetrics.stringWidth(s, font, size) <= width:
        return [s]
    sep = "  ·  "
    out: list[str] = []
    cur = ""
    for part in s.split(sep):
        cand = part if not cur else cur + sep + part
        if cur and pdfmetrics.stringWidth(cand, font, size) > width:
            out.append(cur)
            cur = part
        else:
            cur = cand
    if cur:
        out.append(cur)
    final: list[str] = []
    for ln in out:
        final.extend([ln] if pdfmetrics.stringWidth(ln, font, size) <= width else _wrap(ln, font, size, width))
    return final


# ---- shipment panel --------------------------------------------------------------------------------------------------
def _is_attn(s: str) -> bool:
    return s.strip().upper().startswith("ATTN")


def _panel_lines(data: PackingListData):
    """The wrapped left-column blocks and the height (pt) the panel needs. Also used to shift the goods table down."""
    f = _fonts()
    max_w = 314.65 - (L + 6) - 8
    blocks = [("CONSIGNEE", [(data.consignee or "—", False)])]
    for title, lines in (("ADDRESS", data.address_lines), ("SHIP TO", data.ship_to_lines)):
        out: list[tuple[str, bool]] = []
        for ln in (lines or ["—"]):
            attn = _is_attn(ln)
            size = 7.5 if attn else 8.5
            for part in _wrap(ln, f["med"], size, max_w):
                out.append((part, attn))
        blocks.append((title, out))
    y = 157.62 - 146.62                       # first label baseline, measured from the panel's top
    for i, (_, vals) in enumerate(blocks):
        y += 11.5 * len(vals)
        if i < len(blocks) - 1:
            y += 15.0
    left_need = y + 10.0
    right_need = (273.62 - 146.62) + 10.0     # five fixed fields
    return blocks, max(left_need, right_need, 143.0 if left_need >= 143.0 else 0.0)


def _draw_panel(c, data: PackingListData, blocks, panel_h: float):
    f = _fonts()
    _rect(c, L, 129.05, W, 17.57, fill=GREEN)
    _txt(c, L + 6, 140.53, "SHIPMENT DETAILS", f["semi"], 7.2, WHITE)
    _rect(c, L, 146.62, W, panel_h, fill=PANEL)
    _line(c, 314.65, 314.65, 146.62, 146.62 + panel_h, LINE, 0.5)
    _line(c, L, R, 146.62 + panel_h, 146.62 + panel_h, LINE, 0.6)
    x1, x2 = L + 6, 324.65

    def label(x, base, s): _txt(c, x, base, s, f["mono_med"], 6.0, MUTED)
    def value(x, base, s, mono=False):
        font, size, room = (f["mono_med"] if mono else f["med"]), 8.5, R - 6 - x
        while size > 6.3 and pdfmetrics.stringWidth(s, font, size) > room:      # a list of several POs: shrink a little, then cut
            size -= 0.3
        while len(s) > 4 and pdfmetrics.stringWidth(s, font, size) > room:
            s = s[:-2].rstrip(", ") + "…"
        _txt(c, x, base, s, font, size, INK)

    y = 157.62
    for i, (title, vals) in enumerate(blocks):
        label(x1, y, title)
        for k, (s, attn) in enumerate(vals, start=1):
            if attn:
                _txt(c, x1, y + 11.5 * k, s, f["med"], 7.5, MUTED)
            else:
                value(x1, y + 11.5 * k, s)
        y += 11.5 * len(vals) + 15.0
    label(x2, 157.62, "PACKING LIST NO.");   value(x2, 169.12, data.reference, True)
    label(x2, 183.62, "SHIP DATE");          value(x2, 195.12, data.ship_date or "—")
    label(x2, 209.62, "PO NUMBER");          value(x2, 221.12, data.po_number or "—", True)
    label(x2, 236.12, "PO DATE");            value(x2, 247.62, data.po_date or "—")
    label(x2, 262.12, "TRAILER / TRUCK NO."); value(x2, 273.62, data.trailer or "—")


# ---- goods table -----------------------------------------------------------------------------------------------------
def _row_layout(row: PackingListRow):
    f = _fonts()
    desc = _wrap(row.description or "—", f["reg"], 7.4, DESC_W)
    detail = _wrap_detail(row.detail, f["reg"], 6.8, DESC_W) if row.detail else []
    extra = 8.6 * (len(desc) - 1) + (8.0 * (len(detail) - 1) if detail else 0.0)
    if not detail:
        extra -= 6.0                          # no small line: a slightly shorter row
        extra = max(extra, -6.0)
    return desc, detail, ROW_H + extra


def _draw_goods_header(c, bar_top: float, continued: bool):
    f = _fonts()
    _rect(c, L, bar_top, W, BAR_H, fill=GREEN)
    _txt(c, L + 6, bar_top + 11.49, "GOODS DETAILS" + ("  (CONTINUED)" if continued else ""), f["semi"], 7.2, WHITE)
    hdr_top = bar_top + BAR_H
    _rect(c, L, hdr_top, W, COL_HDR_H, fill=GREEN)
    ctr = [(GOODS_COLS[i] + GOODS_COLS[i + 1]) / 2 for i in range(len(GOODS_COLS) - 1)]
    for cx, h in zip(ctr, GOODS_HEADERS):
        _txt(c, cx, hdr_top + 11.40, h, f["semi"], 6.4, WHITE, "c")
    return hdr_top, hdr_top + COL_HDR_H


def _draw_row(c, row: PackingListRow, desc, detail, rt, rh):
    f = _fonts()
    ctr = [(GOODS_COLS[i] + GOODS_COLS[i + 1]) / 2 for i in range(len(GOODS_COLS) - 1)]
    mid = (rh - ROW_H) / 2
    _txt(c, ctr[0], rt + 18.50 + mid, row.sku_no or "—", f["mono_med"], 7.2, INK, "c")
    if _MULTI:
        po_lines = _wrap(row.po_ref or "—", f["reg"], 6.8, GOODS_COLS[2] - GOODS_COLS[1] - 6.0)[:3]
        for i, s in enumerate(po_lines):
            _txt(c, ctr[1], rt + 13.40 + 8.0 * i, s, f["med"], 6.8, INK, "c")
    for i, s in enumerate(desc):
        _txt(c, GOODS_COLS[_D] + 4.0, rt + 13.40 + 8.6 * i, s, f["reg"], 7.4, INK)
    for i, s in enumerate(detail):
        _txt(c, GOODS_COLS[_D] + 4.0, rt + 13.40 + 8.6 * (len(desc) - 1) + 10.6 + 8.0 * i, s, f["reg"], 6.8, MUTED)
    cells = [row.uom or "—", _fmt(row.qty), _fmt(row.trays_per_combo), _fmt(row.total_trays)]
    for cx, s in zip(ctr[_D + 1:], cells):
        _txt(c, cx, rt + 18.85 + mid, s, f["med"], 7.8, INK, "c")
    _line(c, L, R, rt + rh, rt + rh, LINE, 0.4)
    for vx in GOODS_COLS[1:-1]:
        _line(c, vx, vx, rt, rt + rh, LINE, 0.4)


def _draw_total(c, tot_top, qty_sum: Decimal, trays_sum: Decimal):
    f = _fonts()
    ctr = [(GOODS_COLS[i] + GOODS_COLS[i + 1]) / 2 for i in range(len(GOODS_COLS) - 1)]
    q = _D + 2
    _rect(c, L, tot_top, W, TOTAL_H, fill=YELLOW)
    for vx in GOODS_COLS[q:-1]:
        _line(c, vx, vx, tot_top, tot_top + TOTAL_H, LINE, 0.4)
    _line(c, L, R, tot_top, tot_top, GREEN, 0.8)
    base = tot_top + 15.05
    _txt(c, GOODS_COLS[q] - 4.0, base, "Total", f["bold"], 7.8, GREEN, "r")
    _txt(c, ctr[q], base, _fmt_total(qty_sum), f["bold"], 7.8, GREEN, "c")
    _txt(c, ctr[q + 2], base, _fmt_total(trays_sum), f["bold"], 7.8, GREEN, "c")


def _draw_signoff(c):
    f = _fonts()
    bold_w = pdfmetrics.stringWidth("Cirkla Inc.", f["bold"], 8.5)
    reg_w = pdfmetrics.stringWidth("For ", f["reg"], 8.5)
    _txt(c, R, 717.33, "Cirkla Inc.", f["bold"], 8.5, INK, "r")
    _txt(c, R - bold_w - reg_w, 717.33, "For ", f["reg"], 8.5, INK)
    _line(c, 338.46, R, 751.18, 751.18, INK, 0.6)
    _txt(c, R, 760.18, "Authorised Signatory", f["mono"], 6.0, MUTED, "r")


def _plan_goods(rows: list[PackingListRow], first_top: float):
    """Splits the goods rows across pages. Returns a list of page chunks: [(rows_with_layout, is_last)]."""
    items = [(r,) + _row_layout(r) for r in rows]
    pages: list[list] = []
    y, cur, limit_mid = first_top, [], GOODS_BOTTOM_MID
    cont_top = 92.0 + BAR_H + COL_HDR_H
    i = 0
    while True:
        # greedily take rows that fit on this page
        while i < len(items) and y + items[i][3] <= limit_mid:
            cur.append(items[i]); y += items[i][3]; i += 1
        if i >= len(items):
            # all rows placed -- the Total row and the sign-off need to fit too; otherwise hand the last row over
            if y + TOTAL_H > GOODS_BOTTOM_FINAL and cur:
                i -= 1; cur.pop()
                pages.append(cur); cur, y = [], cont_top
                continue
            pages.append(cur)
            return pages
        pages.append(cur)
        cur, y = [], cont_top


# ---- pallet appendix -------------------------------------------------------------------------------------------------
def _draw_pallet_page(c, data: PackingListData, chunk, start_no: int, page_index: int, is_last: bool, total_n: int):
    f = _fonts()
    _txt(c, L, 91.54, "APPENDIX" + ("  ·  CONTINUED" if page_index else ""), f["mono_med"], 6.5, MUTED)
    _txt(c, L, 113.44, "Pallets", f["serif"], 17, GREEN)
    _txt(c, L, 126.71, f"{total_n} pallets · packing list {data.reference}", f["reg"], 8.0, MUTED)
    TW = 246.6
    per_col = min(PALLETS_PER_COL, math.ceil(len(chunk) / 2))
    ROWH, HDRH, T0 = 17.2, 20.0, 142.88
    bottoms = []
    for k, x in enumerate((L, R - TW)):
        part = chunk[k * per_col:(k + 1) * per_col]
        if not part:
            continue
        _rect(c, x, T0, TW, HDRH, fill=GREEN)
        _txt(c, x + 7.65, 155.48, "NO.", f["semi"], 6.4, WHITE)
        _txt(c, x + 31.13, 155.48, "BATCH NUMBER", f["semi"], 6.4, WHITE)
        _txt(c, x + 154.43, 155.48, "PALLET NUMBER", f["semi"], 6.4, WHITE)
        for i, (batch, plt) in enumerate(part):
            rt = T0 + HDRH + ROWH * i
            if i % 2 == 1:
                _rect(c, x, rt, TW, ROWH, fill=PANEL)
            if i < len(part) - 1:
                _line(c, x, x + TW, rt + ROWH, rt + ROWH, LINE, 0.3)
            base = rt + 11.2
            _txt(c, x + 13.56, base, str(start_no + k * per_col + i), f["med"], 6.8, MUTED, "c")
            _txt(c, x + 31.13, base, batch or "—", f["mono"], 6.8, INK)
            _txt(c, x + 154.43, base, plt or "—", f["mono_med"], 6.8, GREEN)
        bottom = T0 + HDRH + ROWH * len(part)
        _rect(c, x, T0, TW, bottom - T0, stroke=LINE, lw=0.5)
        bottoms.append(bottom)
    if is_last:
        top = max(bottoms) + 11.34
        _rect(c, L, top, W, 23.0, fill=YELLOW, stroke=GREEN, lw=0.6)
        _txt(c, L + 8, top + 14.35, "TOTAL PALLETS", f["semi"], 7.6, GREEN)
        _txt(c, R - 8, top + 16.0, str(total_n), f["serif"], 11, GREEN, "r")


# ---- entry point -----------------------------------------------------------------------------------------------------
def render_packing_list(data: PackingListData) -> bytes:
    f = _fonts()
    _set_layout(len({r.po_ref for r in data.rows if r.po_ref}) > 1)
    blocks, panel_h = _panel_lines(data)
    delta = panel_h - 143.0                              # the panel grew / shrank vs. the reference
    first_top = 341.80 + delta                           # first goods row on page 1
    goods_pages = _plan_goods(data.rows, first_top)
    pallet_chunks = [data.pallets[i:i + PALLETS_PER_PAGE] for i in range(0, len(data.pallets), PALLETS_PER_PAGE)]
    total_pages = len(goods_pages) + len(pallet_chunks)
    qty_sum = sum((r.qty for r in data.rows if r.qty is not None), Decimal(0))
    trays_sum = sum((r.total_trays for r in data.rows if r.total_trays is not None), Decimal(0))

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    c.setTitle(f"Packing List {data.reference} - {data.company_name}")
    c.setAuthor(data.company_name)
    page_no = 0
    for gi, chunk in enumerate(goods_pages):
        page_no += 1
        _chrome(c, data, page_no, total_pages)
        if gi == 0:
            _txt(c, L, 109.04, "Packing List", f["serif"], 24, GREEN)
            _draw_panel(c, data, blocks, panel_h)
            bar_top = 306.63 + delta
        else:
            bar_top = 92.0
        hdr_top, y = _draw_goods_header(c, bar_top, continued=gi > 0)
        for row, desc, detail, rh in chunk:
            _draw_row(c, row, desc, detail, y, rh)
            y += rh
        is_last = gi == len(goods_pages) - 1
        if is_last:
            _draw_total(c, y, qty_sum, trays_sum)
            y += TOTAL_H
            _draw_signoff(c)
        _rect(c, L, hdr_top, W, y - hdr_top, stroke=GREEN, lw=0.6)
        _line(c, L, R, hdr_top, hdr_top, YELLOW, 1.0)
        c.showPage()
    done = 0
    for pi, chunk in enumerate(pallet_chunks):
        page_no += 1
        _chrome(c, data, page_no, total_pages)
        _draw_pallet_page(c, data, chunk, done + 1, pi, pi == len(pallet_chunks) - 1, len(data.pallets))
        done += len(chunk)
        c.showPage()
    c.save()
    return buf.getvalue()
