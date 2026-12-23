"""Coordinate-overlay fill for flat (scanned) insurer forms.

Some insurers publish no fillable version of their form, and the clinic only
has a phone scan — a photograph of a form, with no AcroForm fields to write
into. For those, the schema carries an explicit box per field and this module
stamps the approved values onto the page at those coordinates.

Design notes:

- **Boxes are measured from the TOP-LEFT of the page, in points.** PDF's own
  origin is bottom-left, which is miserable to calibrate against a rendered
  image; the conversion happens here, once, in `_box_to_pdf_rect`.
- Text is wrapped to the box width and the font shrinks (to a floor) until it
  fits the box height. A value that still doesn't fit is clipped rather than
  allowed to spill across neighbouring boxes — a legible short answer beats
  an illegible overlap, and the doctor reviews the PDF before signing.
- Same guardrail as the AcroForm path: a value still containing a redaction
  [TOKEN] is rejected here, so a raw token can never reach a filled PDF.
"""

from __future__ import annotations

import io
import re
from pathlib import Path

from pydantic import BaseModel, Field
from pypdf import PdfReader, PdfWriter
from reportlab.lib.utils import ImageReader, simpleSplit
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.pdfgen import canvas

from redaction import TOKEN_RE

FONT = "Helvetica"
# Below this the handwriting-sized print stops being legible on a printed scan.
MIN_FONT_SIZE = 6.0
MAX_FONT_SIZE = 11.0
PADDING = 2.0


class OverlayFillError(Exception):
    """Bad box geometry or unsafe value. Never include clinical text or
    patient data in the message — field ids only."""


class FieldBox(BaseModel):
    """Where a field's value goes, in points from the page's top-left corner.

    `page` is 1-indexed to match what a person sees in a PDF viewer while
    calibrating.
    """

    page: int = Field(ge=1)
    x: float = Field(ge=0)
    y: float = Field(ge=0)
    w: float = Field(gt=0)
    h: float = Field(gt=0)
    # Optional per-field override when a box is unusually tight or roomy.
    size: float | None = Field(default=None, gt=0)


def _box_to_pdf_rect(box: FieldBox, page_height: float) -> tuple[float, float]:
    """Top-left origin (calibration) -> bottom-left origin (PDF). Returns the
    baseline start of the FIRST line: left edge plus padding, and the top of
    the box measured up from the page bottom."""
    left = box.x + PADDING
    top = page_height - box.y - PADDING
    return left, top


def _hard_wrap(text: str, size: float, usable_w: float) -> list[str]:
    """Wrap to `usable_w`, breaking mid-word when a single token is wider than
    the box.

    simpleSplit only breaks on spaces, so an unbreakable token — a long
    surgical code, a hyphen-free hospital name — silently overflowed into the
    neighbouring field. On a form where adjacent boxes are different questions
    that puts text under the wrong heading, so it is cut instead.
    """
    lines: list[str] = []
    for line in simpleSplit(text, FONT, size, usable_w):
        while len(line) > 1 and stringWidth(line, FONT, size) > usable_w:
            cut = len(line)
            while cut > 1 and stringWidth(line[:cut], FONT, size) > usable_w:
                cut -= 1
            lines.append(line[:cut])
            line = line[cut:]
        lines.append(line)
    return lines


def _fit_lines(text: str, box: FieldBox) -> tuple[list[str], float]:
    """Largest font size at which `text` fits the box, and the lines at that
    size. Falls back to MIN_FONT_SIZE with the lines clipped to the box."""
    usable_w = box.w - 2 * PADDING
    usable_h = box.h - 2 * PADDING
    ceiling = box.size or MAX_FONT_SIZE

    size = ceiling
    while size >= MIN_FONT_SIZE:
        lines = _hard_wrap(text, size, usable_w)
        if len(lines) * size * 1.15 <= usable_h:
            return lines, size
        size -= 0.5

    # Nothing fits: keep as many lines as the box holds rather than spilling.
    lines = _hard_wrap(text, MIN_FONT_SIZE, usable_w)
    max_lines = max(1, int(usable_h // (MIN_FONT_SIZE * 1.15)))
    return lines[:max_lines], MIN_FONT_SIZE


def _draw_text(c: canvas.Canvas, box: FieldBox, page_height: float, text: str) -> None:
    lines, size = _fit_lines(text, box)
    left, top = _box_to_pdf_rect(box, page_height)
    c.setFont(FONT, size)
    for i, line in enumerate(lines):
        # First baseline sits one line-height below the box top.
        c.drawString(left, top - size * (1.0 + 1.15 * i), line)


def _draw_check(c: canvas.Canvas, box: FieldBox, page_height: float) -> None:
    """A tick box on a scan has no export value to set — draw an X that fills
    the box, sized so it reads clearly at print resolution."""
    size = min(box.w, box.h) * 0.9
    left, top = _box_to_pdf_rect(box, page_height)
    c.setFont(FONT, size)
    c.drawString(left, top - size, "X")


def _comb_chars(text: str, cells: int) -> list[str] | None:
    """One character per printed square, or None if the answer does not fit.

    Spaces and punctuation are dropped first — "J03.9" in four squares is
    J, 0, 3, 9, because the form printed no square for the dot. An answer that
    still has more characters than squares is not squeezed or cut: it is
    printed as ordinary text across the box, so nothing is lost.
    """
    date = DATE_RE.fullmatch(text.strip())
    if date:
        # A date's squares are DD MM YYYY (or DD MM YY in six): pad the day
        # and month, or "1/4/1972" slides a square left of every heading.
        day, month, year = date.groups()
        if cells == 6 and len(year) == 4:
            year = year[2:]
        text = f"{int(day):02d}{int(month):02d}{year}"
    chars = [ch for ch in text if ch.isalnum()]
    return chars if 0 < len(chars) <= cells else None


DATE_RE = re.compile(r"(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4}|\d{2})")


def _draw_comb(c: canvas.Canvas, box: FieldBox, page_height: float, chars: list[str], cells: int) -> None:
    cell_w = box.w / cells
    size = min(box.size or MAX_FONT_SIZE, box.h * 0.7, cell_w * 0.9)
    baseline = page_height - box.y - (box.h + size * 0.7) / 2
    c.setFont(FONT, size)
    for i, ch in enumerate(chars):
        centre = box.x + cell_w * (i + 0.5)
        c.drawString(centre - stringWidth(ch, FONT, size) / 2, baseline, ch)


def overlay_fill(
    pdf: str | Path | bytes,
    boxes: dict[str, FieldBox],
    values: dict[str, str | bool | None],
    combs: dict[str, int] | None = None,
) -> bytes:
    """Stamp `values` onto a flat PDF at the coordinates in `boxes`.

    Keys of both dicts are field ids. A value of None, "", or False draws
    nothing — a blank the doctor completes by hand.

    `combs` names the boxes printed as a row of character squares, and how
    many: those get one character per square instead of a line of text.
    """
    combs = combs or {}
    # Bytes as well as a path: a form derived from an upload lives in the bank
    # rather than on disk, and is filled without ever being written down.
    reader = PdfReader(
        io.BytesIO(bytes(pdf)) if isinstance(pdf, (bytes, bytearray)) else str(pdf)
    )
    page_count = len(reader.pages)

    unknown = sorted(set(values) - set(boxes))
    if unknown:
        raise OverlayFillError(f"no box defined for field ids: {unknown}")

    # Group by page so each page is stamped in a single overlay pass.
    per_page: dict[int, list[tuple[FieldBox, str | bool, int | None]]] = {}
    for field_id, raw in values.items():
        if raw is None or raw == "" or raw is False:
            continue
        if isinstance(raw, str) and TOKEN_RE.search(raw):
            raise OverlayFillError(f"unresolved redaction token in field {field_id!r}")
        box = boxes[field_id]
        if box.page > page_count:
            raise OverlayFillError(
                f"field {field_id!r} targets page {box.page}, PDF has {page_count}"
            )
        per_page.setdefault(box.page, []).append((box, raw, combs.get(field_id)))

    # Stamp the writer's own pages, not the reader's. pypdf 7 refuses to merge
    # onto a page no writer owns (replace_contents raised DeprecationError and
    # broke every scanned-form fill), and clone_from keeps the whole document.
    writer = PdfWriter(clone_from=reader)
    for index, page in enumerate(writer.pages, start=1):
        entries = per_page.get(index)
        if entries:
            width = float(page.mediabox.width)
            height = float(page.mediabox.height)
            buffer = io.BytesIO()
            c = canvas.Canvas(buffer, pagesize=(width, height))
            for box, raw, cells in entries:
                if raw is True:
                    _draw_check(c, box, height)
                    continue
                chars = _comb_chars(str(raw), cells) if cells else None
                if chars:
                    _draw_comb(c, box, height, chars, cells)
                else:
                    _draw_text(c, box, height, str(raw))
            c.save()
            buffer.seek(0)
            page.merge_page(PdfReader(buffer).pages[0])

    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def stamp_signature(pdf: bytes, boxes: list[FieldBox], png: bytes) -> bytes:
    """Draw the doctor's signature into each box they signed, keeping its shape.

    Runs on the FILLED PDF, either kind: a fillable form's signature field
    needs a certificate, so the picture is drawn on the page instead.
    """
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(pdf)))
    image = ImageReader(io.BytesIO(png))
    for index, page in enumerate(writer.pages, start=1):
        here = [b for b in boxes if b.page == index]
        if not here:
            continue
        left, bottom = float(page.mediabox.left), float(page.mediabox.bottom)
        width, height = float(page.mediabox.width), float(page.mediabox.height)
        buffer = io.BytesIO()
        c = canvas.Canvas(buffer, pagesize=(width, height))
        for box in here:
            c.drawImage(
                image, left + box.x, bottom + height - box.y - box.h, box.w, box.h,
                mask="auto", preserveAspectRatio=True, anchor="c",
            )
        c.save()
        buffer.seek(0)
        page.merge_page(PdfReader(buffer).pages[0])
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def text_width(text: str, size: float) -> float:
    """Exposed for the calibration tooling in scripts/."""
    return stringWidth(text, FONT, size)
