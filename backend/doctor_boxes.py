"""The doctor's own boxes on the insurer forms a person has checked.

A derived schema never says whose box is whose, and leaves signature lines out.
For these exact PDFs (by content hash) `doctor_boxes.json` says which boxes are
the signing doctor's. SET BY A PERSON: this doctor's name in "Referring doctor"
is a false statement on a signed claim. Everything else stays as derived.
"""

from __future__ import annotations

import json
from pathlib import Path

from mapping import FormField, FormSchema

_MARKS = json.loads(Path(__file__).with_name("doctor_boxes.json").read_text("utf-8"))


def with_doctor_boxes(key: str, schema: FormSchema) -> FormSchema:
    """`schema` with the checked boxes marked, or unchanged for any other PDF."""
    marks = _MARKS.get(key)
    if marks is None:
        return schema
    fields = list(schema.fields)
    for raw in marks["fields"]:
        mark = FormField.model_validate(raw)
        at = [i for i, f in enumerate(fields) if _same_box(schema.fill_mode, mark, f)]
        if at:
            fields[at[0]] = fields[at[0]].model_copy(update={
                "type": "text", "options": [], "option_boxes": {}, "option_states": {},
                "source": mark.source, "practitioner": mark.practitioner,
                "signature": mark.signature, "hint": mark.hint,
                "filled_by": "doctor", "label": mark.label, "box": mark.box or fields[at[0]].box,
            })
        else:
            taken = {f.id for f in fields}
            name = mark.id if mark.id not in taken else f"own_{mark.id}"
            fields.append(mark.model_copy(update={"id": name}))
    result = schema.model_copy(update={"fields": fields})
    result._confirmed_blank = schema._confirmed_blank
    return result


def _same_box(fill_mode: str, mark: FormField, field: FormField) -> bool:
    if fill_mode == "acroform":
        return field.pdf_field_name == mark.pdf_field_name
    if field.box is None or mark.box is None or field.box.page != mark.box.page:
        return False
    a, b = field.box, mark.box
    across = min(a.x + a.w, b.x + b.w) - max(a.x, b.x)
    down = min(a.y + a.h, b.y + b.h) - max(a.y, b.y)
    return across > min(a.w, b.w) / 2 and down > min(a.h, b.h) / 2
