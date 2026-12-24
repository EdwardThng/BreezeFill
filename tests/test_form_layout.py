"""The review page's picture of the form: page images and where each box is.

`form_layout` is what lets step 2 be the form itself. It makes no model call
and reads no patient data — only a blank form and its schema — so it can run
as its own request beside the mapping call.

Geometry is in POINTS from the page's top-left, the same convention
`overlay_fill` stamps with, so one box description drives both the picture the
doctor reviews and the PDF they download.
"""

from __future__ import annotations

import io
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

pymupdf = pytest.importorskip("pymupdf")

from form_layout import form_layout, overlay_plan, widget_boxes
from mapping import FormSchema, load_form_schema
from overlay_fill import FieldBox, overlay_fill

REPO = Path(__file__).resolve().parent.parent
AIA_FILLABLE = REPO / "forms" / "aia_ghs_claim.pdf"
AIA_SCAN = REPO / "forms" / "scans_unsupported" / "aia_group_hs_claim.pdf"


# ---------------------------------------------------------------------------
# Where a fillable PDF's boxes are
# ---------------------------------------------------------------------------


def test_a_widget_comes_back_measured_from_the_top_of_its_page():
    # The y-flip check: "1 Name of Patient" sits near the top of page 3. A box
    # measured from the bottom would put it near the foot, and a box near the
    # middle of a page looks right either way — so the test uses one near an
    # edge, where a flip cannot hide.
    boxes = widget_boxes(AIA_FILLABLE.read_bytes())
    [name] = boxes["1 Name of Patient"]
    assert name.page == 3
    assert 150 < name.y < 175
    assert name.y + name.h < 200
    assert name.w > 300


def test_a_field_printed_on_two_pages_has_a_box_on_each():
    boxes = widget_boxes(AIA_FILLABLE.read_bytes())
    assert sorted(b.page for b in boxes["Policy No"]) == [2, 3]


# ---------------------------------------------------------------------------
# The layout response
# ---------------------------------------------------------------------------


def test_a_scanned_forms_layout_has_every_page_and_every_box():
    schema = load_form_schema(REPO / "tests" / "fixtures" / "schemas" / "aia_group_hs_claim.json")
    layout = form_layout(schema, AIA_SCAN.read_bytes())

    assert [p["page"] for p in layout["pages"]] == [1, 2]
    for page in layout["pages"]:
        assert page["width"] == pytest.approx(595, abs=1)
        assert page["image"].startswith("data:image/jpeg;base64,")

    fields = {f["id"]: f for f in layout["fields"]}
    assert set(fields) == {f.id for f in schema.fields}
    bank = fields["bank_name"]
    assert bank["filled_by"] == "patient"
    assert len(bank["boxes"]) == 1


def test_a_fillable_forms_layout_takes_its_boxes_from_the_widgets():
    schema = load_form_schema(REPO / "tests" / "fixtures" / "schemas" / "aia_ghs_claim.json")
    layout = form_layout(schema, AIA_FILLABLE.read_bytes())
    fields = {f["id"]: f for f in layout["fields"]}
    assert fields["patient_name"]["boxes"][0]["page"] == 3
    assert len(fields["policy_no"]["boxes"]) == 2


def test_the_layout_stays_well_under_the_platforms_body_limit():
    # Vercel caps a function's response at 4.5 MB. The largest real form in
    # this repo is six pages.
    schema = load_form_schema(REPO / "tests" / "fixtures" / "schemas" / "aia_medical_report.json")
    pdf = (REPO / schema.pdf_path).read_bytes()
    size = len(str(form_layout(schema, pdf)))
    assert size < 3_000_000


# ---------------------------------------------------------------------------
# Writing ticks and character squares onto a scan
# ---------------------------------------------------------------------------

TICKS = FormSchema.model_validate(
    {
        "form_id": "ticks",
        "pdf_path": "forms/x.pdf",
        "fill_mode": "overlay",
        "fields": [
            {
                "id": "other_insurer",
                "type": "checkbox",
                "source": "llm",
                "options": ["Yes", "No"],
                "box": {"page": 1, "x": 40, "y": 40, "w": 200, "h": 20},
                "option_boxes": {
                    "Yes": {"page": 1, "x": 200, "y": 42, "w": 9, "h": 9},
                    "No": {"page": 1, "x": 230, "y": 42, "w": 9, "h": 9},
                },
            },
            {
                "id": "icd",
                "type": "text",
                "source": "llm",
                "comb": 4,
                "box": {"page": 1, "x": 300, "y": 40, "w": 80, "h": 20},
            },
            {
                "id": "dx",
                "type": "text",
                "source": "llm",
                "box": {"page": 1, "x": 40, "y": 100, "w": 200, "h": 20},
            },
        ],
    }
)


def test_an_option_answer_is_a_tick_in_that_options_own_box():
    boxes, values, combs = overlay_plan(TICKS, {"other_insurer": "No", "icd": None, "dx": "Tonsillitis"})
    assert boxes["other_insurer"] == TICKS.fields[0].option_boxes["No"]
    assert values["other_insurer"] is True
    assert values["dx"] == "Tonsillitis"
    assert combs == {"icd": 4}


def test_an_option_with_no_tick_box_is_written_as_text():
    # The positive case's neighbour: a field declaring no tick positions keeps
    # today's behaviour, its answer printed in its box.
    schema = FormSchema.model_validate(
        {
            "form_id": "t",
            "pdf_path": "forms/x.pdf",
            "fill_mode": "overlay",
            "fields": [
                {
                    "id": "ward",
                    "type": "text",
                    "source": "llm",
                    "options": ["A", "B1"],
                    "box": {"page": 1, "x": 1, "y": 1, "w": 50, "h": 10},
                }
            ],
        }
    )
    boxes, values, _ = overlay_plan(schema, {"ward": "B1"})
    assert values["ward"] == "B1"
    assert boxes["ward"] == schema.fields[0].box


def _blank_pdf() -> bytes:
    doc = pymupdf.open()
    doc.new_page(width=595, height=842)
    return doc.tobytes()


def _words(pdf: bytes) -> list[tuple[float, float, str]]:
    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        return [(w[0], w[1], w[4]) for w in doc[0].get_text("words")]


def test_a_comb_answer_puts_one_character_in_each_square():
    box = FieldBox(page=1, x=300, y=40, w=80, h=20)
    out = overlay_fill(_blank_pdf(), {"icd": box}, {"icd": "J039"}, combs={"icd": 4})
    chars = sorted(_words(out))
    assert [c for _, _, c in chars] == ["J", "0", "3", "9"]
    # Each character starts inside its own 20pt square.
    for i, (x, _, _) in enumerate(chars):
        assert 300 + 20 * i <= x < 300 + 20 * (i + 1)


def test_a_comb_answer_drops_the_punctuation_a_square_has_no_room_for():
    # "J03.9" goes into four squares as J, 0, 3, 9: the printed form has no
    # square for the dot.
    box = FieldBox(page=1, x=300, y=40, w=80, h=20)
    out = overlay_fill(_blank_pdf(), {"icd": box}, {"icd": "J03.9"}, combs={"icd": 4})
    assert [c for _, _, c in sorted(_words(out))] == ["J", "0", "3", "9"]


@pytest.mark.parametrize(
    "value, squares, expected",
    [
        # Day and month padded, so each lands under its own printed heading.
        ("1/4/1972", 8, "01041972"),
        ("11/04/1972", 8, "11041972"),
        # Six squares are DD MM YY: the century has no square.
        ("11/04/1972", 6, "110472"),
        ("3-2-26", 6, "030226"),
        ("3.2.2026", 8, "03022026"),
    ],
)
def test_a_date_in_squares_is_digits_only_padded_to_the_squares(value, squares, expected):
    box = FieldBox(page=1, x=300, y=40, w=20 * squares, h=20)
    out = overlay_fill(_blank_pdf(), {"dob": box}, {"dob": value}, combs={"dob": squares})
    chars = sorted(_words(out))
    assert "".join(c for _, _, c in chars) == expected
    for i, (x, _, _) in enumerate(chars):
        assert 300 + 20 * i <= x < 300 + 20 * (i + 1)


def test_a_date_that_does_not_fit_its_squares_is_still_written_whole():
    # Positive case's neighbour: four squares cannot hold a date, and the
    # answer is printed across the box rather than cut.
    box = FieldBox(page=1, x=300, y=40, w=80, h=20)
    out = overlay_fill(_blank_pdf(), {"dob": box}, {"dob": "11/04/1972"}, combs={"dob": 4})
    assert "11/04/1972" in "".join(c for _, _, c in sorted(_words(out)))
