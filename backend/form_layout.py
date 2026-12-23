"""The review page's picture of a form: its blank pages, and where every box is.

Step 2 on the website is the form itself — the doctor's answers shaded into the
form's own boxes, beside their notes. That needs two things the mapping call
never had: an image of each blank page, and each field's box on it.

WHAT THIS READS, AND WHAT IT DOES NOT
-------------------------------------

A blank insurer form and its schema. Nothing about a patient: no note, no
name, no answer. It makes no model call. So it runs as its own request, beside
the mapping call rather than inside it, and the response is the same for every
claim on that form.

GEOMETRY HAS ONE CONVENTION
---------------------------

Points, measured from the page's TOP-LEFT — what `overlay_fill` stamps with.
An overlay schema states its boxes that way already. A fillable PDF states its
widgets bottom-up, and they are flipped here, once (`widget_boxes`). The page
images carry each page's size in points, so the browser scales boxes and image
together and the render resolution never leaks into the geometry.
"""

from __future__ import annotations

import base64
import io
import re
from pathlib import Path

from pypdf import PdfReader

from mapping import FormField, FormSchema
from overlay_fill import FieldBox

# Wide enough to stay sharp at the page's largest zoom, and small enough that a
# six-page form stays far under the 4.5 MB a deployed function may return.
LAYOUT_WIDTH_PX = 1400
LAYOUT_JPEG_QUALITY = 70
MAX_LAYOUT_PAGES = 12


def _reader(pdf: str | Path | bytes) -> PdfReader:
    return PdfReader(io.BytesIO(bytes(pdf)) if isinstance(pdf, (bytes, bytearray)) else str(pdf))


def widget_boxes(pdf: str | Path | bytes) -> dict[str, list[FieldBox]]:
    """Every AcroForm field's widgets, as top-left boxes in points, by name.

    A field can have a widget on several pages (a policy number printed at the
    head of each), so each name maps to a list.
    """
    reader = _reader(pdf)
    found: dict[str, list[FieldBox]] = {}
    for number, page in enumerate(reader.pages, start=1):
        annots = page.get("/Annots")
        if not annots:
            continue
        annots = annots.get_object()
        top = float(page.mediabox.top)
        left_edge = float(page.mediabox.left)
        for ref in annots:
            widget = ref.get_object()
            if widget.get("/Subtype") != "/Widget" or "/Rect" not in widget:
                continue
            name = widget.get("/T")
            if name is None and "/Parent" in widget:
                name = widget["/Parent"].get_object().get("/T")
            if name is None:
                continue
            x1, y1, x2, y2 = (float(v) for v in widget["/Rect"])
            x1, x2 = sorted((x1, x2))
            y1, y2 = sorted((y1, y2))
            if x2 - x1 <= 0 or y2 - y1 <= 0:
                continue
            found.setdefault(str(name), []).append(
                FieldBox(page=number, x=max(0.0, x1 - left_edge), y=max(0.0, top - y2), w=x2 - x1, h=y2 - y1)
            )
    return found


def _render(pdf: str | Path | bytes) -> list[dict]:
    import pymupdf

    data = bytes(pdf) if isinstance(pdf, (bytes, bytearray)) else Path(pdf).read_bytes()
    pages: list[dict] = []
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        for number, page in enumerate(doc, start=1):
            if number > MAX_LAYOUT_PAGES:
                break
            width, height = float(page.rect.width), float(page.rect.height)
            zoom = LAYOUT_WIDTH_PX / width
            pixmap = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom))
            jpeg = pixmap.tobytes("jpg", jpg_quality=LAYOUT_JPEG_QUALITY)
            pages.append(
                {
                    "page": number,
                    "width": width,
                    "height": height,
                    "image": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode("ascii"),
                }
            )
    return pages


def _boxes_for(field: FormField, widgets: dict[str, list[FieldBox]]) -> list[FieldBox]:
    if field.box is not None:
        return [field.box]
    return widgets.get(field.pdf_field_name, [])


# An uploaded form's schema was written by a model, which is not asked whose
# box is whose. So a box there counts as the doctor's own only when its label,
# whole, is one of these — each says "your" or "attending" outright. "Name of
# doctor" and "MCR number" are left out on purpose: forms print both beside a
# referring doctor. The page holds these for a click (practitioner_by_label).
_NAME, _MCR, _CLINIC, _ADDRESS, _PHONE = (
    "full_name", "mcr_number", "clinic_name", "clinic_address", "clinic_phone",
)
_OWN_LABELS: dict[str, list[str]] = {
    "your name": [_NAME],
    "your full name": [_NAME],
    "your name attending doctor": [_NAME],
    "name of attending doctor": [_NAME],
    "attending doctor s name": [_NAME],
    "name of attending physician": [_NAME],
    "attending physician s name": [_NAME],
    "your mcr number": [_MCR],
    "your mcr no": [_MCR],
    "attending doctor s mcr number": [_MCR],
    "attending doctor s mcr no": [_MCR],
    "mcr number of attending doctor": [_MCR],
    "mcr no of attending doctor": [_MCR],
    "your clinic": [_CLINIC],
    "name of your clinic": [_CLINIC],
    "your clinic s name": [_CLINIC],
    "address of your clinic": [_ADDRESS],
    "your clinic address": [_ADDRESS],
    "your clinic s address": [_ADDRESS],
    "name and address of your clinic": [_CLINIC, _ADDRESS],
    "your clinic s name and address": [_CLINIC, _ADDRESS],
    "your clinic s phone number": [_PHONE],
    "your clinic s telephone number": [_PHONE],
}


def practitioner_for(field: FormField) -> tuple[list[str], bool]:
    """Which of the doctor's own details a box asks for, and whether that was
    read off its label (True) rather than stated by whoever wrote the schema."""
    if field.practitioner:
        return list(field.practitioner), False
    if field.filled_by != "doctor" or field.signature or field.type != "text" or field.options:
        return [], False
    label = " ".join(re.sub(r"[^a-z0-9]+", " ", field.display_label.lower()).split())
    parts = _OWN_LABELS.get(label)
    return (list(parts), True) if parts else ([], False)


def form_layout(schema: FormSchema, pdf: str | Path | bytes) -> dict:
    """Page images plus, for every field, its boxes and who fills it.

    A field with no box anywhere (an AcroForm name the PDF does not carry) is
    still listed, with no boxes: the page shows it in the margin rather than
    dropping a question the doctor has to answer.
    """
    widgets = widget_boxes(pdf) if schema.fill_mode == "acroform" else {}
    fields = []
    for field in schema.fields:
        practitioner, by_label = practitioner_for(field)
        fields.append(
            {
                "id": field.id,
                "label": field.display_label,
                "boxes": [b.model_dump() for b in _boxes_for(field, widgets)],
                "option_boxes": {k: v.model_dump() for k, v in field.option_boxes.items()},
                "filled_by": field.filled_by,
                "signature": field.signature,
                "practitioner": practitioner,
                "practitioner_by_label": by_label,
                "comb": field.comb,
                "multiline": field.multiline,
                "hint": field.hint,
                "depends_on": field.depends_on.model_dump() if field.depends_on else None,
            }
        )
    return {"form_id": schema.form_id, "pages": _render(pdf), "fields": fields}


def overlay_plan(
    schema: FormSchema, values: dict[str, str | bool | None]
) -> tuple[dict[str, FieldBox], dict[str, str | bool | None], dict[str, int]]:
    """Where `overlay_fill` should write each value, and as what.

    An answer that is one of the field's options, on a field that declares
    where each option's printed tick box is, becomes a tick in THAT box —
    "No" ticks the No square rather than writing the word across the question.
    Everything else is written in the field's own box as before.
    """
    boxes: dict[str, FieldBox] = {}
    out: dict[str, str | bool | None] = {}
    combs: dict[str, int] = {}
    for field in schema.fields:
        if field.id not in values:
            continue
        value = values[field.id]
        if isinstance(value, str) and value in field.option_boxes:
            boxes[field.id] = field.option_boxes[value]
            out[field.id] = True
            continue
        if field.box is None:
            continue
        boxes[field.id] = field.box
        out[field.id] = value
        if field.comb:
            combs[field.id] = field.comb
    return boxes, out, combs


class SignatureError(Exception):
    """A box the doctor cannot sign. Field ids only in the message."""


def signature_boxes(schema: FormSchema, pdf: str | Path | bytes, signed: list[str]) -> list[FieldBox]:
    """The boxes the doctor clicked to sign. SignatureError for any other box: a
    patient's signature line, a date, an answer."""
    by_id = {f.id: f for f in schema.fields}
    widgets = widget_boxes(pdf) if schema.fill_mode == "acroform" else {}
    boxes: list[FieldBox] = []
    for field_id in signed:
        field = by_id.get(field_id)
        if field is None or field.practitioner != ["signature"]:
            raise SignatureError(f"{field_id!r} is not the doctor's signature box")
        found = _boxes_for(field, widgets)
        if not found:
            raise SignatureError(f"{field_id!r} has no place on the page")
        boxes.extend(found)
    return boxes
