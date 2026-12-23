"""Reading a scanned blank form by looking at it.

The tests that matter here are the geometry ones. Everything else on this path
has something behind it — a label is checked by the doctor in review, a wrong
type raises in the fill layer — but a box's coordinates rest on the model's
word alone, and a box that is merely fifteen points out produces a perfectly
reasonable answer printed across the wrong line. So `_to_box` refuses a great
deal, and this is where those refusals are pinned.

The forms rendered here are the real scanned insurer forms in
`forms/scans_unsupported/`. They contain no patient.
"""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

from form_intake import IntakeError, probe_pdf, refusal_for  # noqa: E402
from vision_intake import (  # noqa: E402
    MAX_BOX_AREA,
    RenderedPage,
    _to_box,
    derive_overlay_schema,
    render_pages,
    vision_available,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
SCANS = REPO_ROOT / "forms" / "scans_unsupported"
ONE_PAGE = SCANS / "henner_prior_agreement.pdf"
SEVEN_PAGE = SCANS / "aia_medical_report.pdf"
FILLABLE = REPO_ROOT / "forms" / "ge_ghs_claim.pdf"

A4 = RenderedPage(number=1, jpeg=b"", width_pt=595.0, height_pt=842.0)


class TestRendering:
    def test_a_real_scanned_form_renders_every_page(self) -> None:
        pages = render_pages(SEVEN_PAGE.read_bytes())
        assert [p.number for p in pages] == [1, 2, 3, 4, 5, 6, 7]
        assert all(p.jpeg.startswith(b"\xff\xd8") for p in pages), "not JPEG"

    def test_the_page_size_is_carried_in_points_not_pixels(self) -> None:
        # The boxes come back as fractions of the page and have to become
        # points. Going via pixels would let the render resolution into the
        # geometry, and a later DPI change would silently move every box.
        page = render_pages(ONE_PAGE.read_bytes())[0]
        assert (page.width_pt, page.height_pt) == (595.0, 842.0)

    def test_the_page_cap_stops_a_wrong_upload_costing_a_fortune(self) -> None:
        # Every page is a separate call with an image in it, so a mistakenly
        # uploaded policy document would otherwise be an expensive way to find
        # out it was the wrong file.
        assert len(render_pages(SEVEN_PAGE.read_bytes(), max_pages=2)) == 2


class TestWhichPathAFormTakes:
    def test_a_scan_is_no_longer_a_dead_end_when_a_renderer_is_present(self) -> None:
        assert refusal_for(probe_pdf(ONE_PAGE.read_bytes()), can_render=True) is None

    def test_a_scan_is_still_refused_without_one(self) -> None:
        assert refusal_for(probe_pdf(ONE_PAGE.read_bytes()), can_render=False) is not None

    def test_refusing_is_what_happens_when_nobody_decided(self) -> None:
        # The default is False on purpose. A wrong refusal costs a doctor a
        # form; a wrong acceptance costs them a stamped-on page they cannot
        # see is wrong.
        assert refusal_for(probe_pdf(ONE_PAGE.read_bytes())) is not None

    def test_a_fillable_form_is_accepted_either_way(self) -> None:
        for can_render in (True, False):
            assert refusal_for(probe_pdf(FILLABLE.read_bytes()), can_render=can_render) is None

    def test_this_environment_can_render(self) -> None:
        assert vision_available() is True


class TestTheBoxesThatAreRefused:
    def box(self, **over):
        return _to_box({"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.02, **over}, A4)

    def test_an_ordinary_box_becomes_points_from_the_top_left(self) -> None:
        # The positive case, first. Every refusal below is worthless without
        # it — a function that returned None for everything would pass them all.
        box = self.box()
        assert box is not None
        assert box.page == 1
        assert box.x == pytest.approx(0.1 * 595)
        assert box.y == pytest.approx(0.2 * 842)
        assert box.w == pytest.approx(0.3 * 595)
        assert box.h == pytest.approx(0.02 * 842)

    def test_no_flip_is_applied(self) -> None:
        # overlay_fill measures from the page's TOP-left, which is also how an
        # image is addressed, so the conversion is a multiply. A y-flip here
        # would put every answer the same distance from the wrong edge — and
        # would look plausible on a box near the middle of the page.
        top = _to_box({"x": 0.0, "y": 0.02, "w": 0.5, "h": 0.02}, A4)
        assert top is not None
        assert top.y < 100, "a box near the top of the page must stay near the top"

    def test_a_box_off_the_page_is_refused(self) -> None:
        assert self.box(x=-0.1) is None
        assert self.box(y=-0.1) is None
        assert self.box(x=1.2) is None
        assert self.box(y=1.0) is None

    def test_an_inside_out_box_is_refused(self) -> None:
        assert self.box(w=0) is None
        assert self.box(h=0) is None
        assert self.box(w=-0.2) is None

    def test_a_box_running_a_long_way_past_the_edge_is_refused(self) -> None:
        assert self.box(x=0.9, w=0.5) is None

    def test_a_box_running_a_hair_past_the_edge_is_clamped(self) -> None:
        # Rounding, not a bad answer. A field genuinely at the page edge is
        # ordinary and must not be thrown away over a thousandth.
        box = self.box(x=0.9, w=0.105)
        assert box is not None
        assert box.x + box.w <= 595.0 + 0.001

    def test_a_box_the_size_of_a_section_is_refused(self) -> None:
        # Half the page is a heading or the whole form, not a field. Stamping
        # an answer into one prints it across everything underneath.
        assert self.box(x=0.0, y=0.0, w=0.9, h=0.9) is None
        assert self.box(x=0.0, y=0.0, w=0.9, h=(MAX_BOX_AREA / 0.9) + 0.01) is None

    def test_a_box_too_small_to_write_in_is_refused(self) -> None:
        assert self.box(w=0.001) is None
        assert self.box(h=0.0001) is None

    def test_a_missing_or_unusable_number_is_refused(self) -> None:
        assert _to_box({"x": 0.1, "y": 0.2, "w": 0.3}, A4) is None
        assert _to_box({"x": "left", "y": 0.2, "w": 0.3, "h": 0.02}, A4) is None
        assert _to_box({"x": None, "y": 0.2, "w": 0.3, "h": 0.02}, A4) is None

    def test_infinity_and_nan_are_refused(self) -> None:
        assert self.box(x=float("inf")) is None
        assert self.box(w=float("nan")) is None

    def test_the_box_lands_on_the_page_it_was_found_on(self) -> None:
        page3 = RenderedPage(number=3, jpeg=b"", width_pt=595.0, height_pt=842.0)
        box = _to_box({"x": 0.1, "y": 0.2, "w": 0.3, "h": 0.02}, page3)
        assert box is not None and box.page == 3


class StubVision:
    """The vision call, replaced. Answers a fixed list of boxes per page."""

    def __init__(self, per_page) -> None:
        self.per_page = per_page
        self.calls = 0
        self.images = 0
        self.messages = self

    def create(self, **kwargs):
        self.calls += 1
        content = kwargs["messages"][0]["content"]
        self.images += sum(1 for part in content if part.get("type") == "image")

        class Block:
            type = "text"

            def __init__(self, text):
                self.text = text

        class Response:
            stop_reason = "end_turn"

            def __init__(self, text):
                self.content = [Block(text)]

        return Response(json.dumps({"fields": self.per_page}))


def field(label, **over):
    return {
        "label": label,
        "description": "",
        "type": "text",
        "options": [],
        "x": 0.1,
        "y": 0.2,
        "w": 0.3,
        "h": 0.02,
        **over,
    }


class TestDerivingAnOverlaySchema:
    """The model-placed path: what every page that cannot be measured gets."""

    @pytest.fixture(autouse=True)
    def nothing_measured(self, monkeypatch) -> None:
        import vision_intake

        monkeypatch.setattr(vision_intake, "_measure", lambda data, max_pages: {})

    def test_a_scan_becomes_an_overlay_schema_with_boxes(self) -> None:
        client = StubVision([field("Diagnosis"), field("Date of admission", type="date")])
        schema = derive_overlay_schema(
            ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        assert schema.fill_mode == "overlay"
        assert [f.label for f in schema.fields] == ["Diagnosis", "Date of admission"]
        assert all(f.box is not None for f in schema.fields)

    def test_the_page_image_is_what_is_sent(self) -> None:
        client = StubVision([field("Diagnosis")])
        derive_overlay_schema(
            ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        assert client.images == 1

    def test_one_call_per_page(self) -> None:
        client = StubVision([field("Diagnosis")])
        derive_overlay_schema(
            SEVEN_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        assert client.calls == 7

    def test_a_field_whose_box_was_refused_is_dropped_not_guessed(self) -> None:
        client = StubVision([field("Good"), field("Nonsense", x=5.0)])
        schema = derive_overlay_schema(
            ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        assert [f.label for f in schema.fields] == ["Good"]

    def test_a_field_with_no_label_is_dropped(self) -> None:
        client = StubVision([field(""), field("Diagnosis")])
        schema = derive_overlay_schema(
            ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        assert [f.label for f in schema.fields] == ["Diagnosis"]

    def test_a_form_where_nothing_could_be_located_is_refused(self) -> None:
        # Not "half a schema". Every box on this page failed the geometry
        # check, and a form filled from that is worse than one filled by hand.
        client = StubVision([field("Nonsense", x=5.0)])
        with pytest.raises(IntakeError):
            derive_overlay_schema(
                ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
            )

    def test_demographics_are_resolved_from_the_label_not_from_the_model(self) -> None:
        client = StubVision([field("NRIC / FIN"), field("Diagnosis")])
        schema = derive_overlay_schema(
            ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        by_label = {f.label: f for f in schema.fields}
        assert by_label["NRIC / FIN"].source == "demographics.nric"
        assert by_label["Diagnosis"].source == "llm"

    def test_a_checkbox_on_a_scan_carries_no_options(self) -> None:
        # overlay_fill draws an X. There is no export value to set and nowhere
        # to put a chosen string.
        client = StubVision([field("Pre-existing", type="checkbox", options=["Yes", "No"])])
        schema = derive_overlay_schema(
            ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        assert schema.fields[0].options == []

    def test_the_schema_survives_its_own_validator(self) -> None:
        # FormSchema refuses an overlay field with no box at load time, which
        # is what would catch a half-built schema here.
        client = StubVision([field("Diagnosis")])
        schema = derive_overlay_schema(
            ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=client
        )
        assert schema.boxes.keys() == {f.id for f in schema.fields}


class Broken:
    """A client whose every call fails, as one with no API key does."""

    def __init__(self):
        self.messages = self

    def create(self, **kwargs):
        raise TypeError("Could not resolve authentication method")


class TestAModelThatNeverAnswered:
    # Every page failing is not "nothing on the form could be located". That
    # message tells the doctor their form is the problem, when the server is.
    def test_is_not_reported_as_a_form_with_no_boxes(self) -> None:
        from form_intake import PagesUnread

        with pytest.raises(PagesUnread):
            derive_overlay_schema(
                ONE_PAGE.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=Broken()
            )

    def test_the_fillable_path_says_the_same(self) -> None:
        from form_intake import PagesUnread, derive_schema

        dev = Path(__file__).resolve().parents[1] / "forms" / "dev_sample.pdf"
        with pytest.raises(PagesUnread):
            derive_schema(dev.read_bytes(), "upload_x", pdf_path="bank://x.pdf", client=Broken())


# ---------------------------------------------------------------------------
# The measured path: box_detect finds the boxes, the model only names them
# ---------------------------------------------------------------------------

np = pytest.importorskip("numpy")

from box_detect import detect  # noqa: E402
from mapping import FormSchema, load_form_schema  # noqa: E402

AIA = load_form_schema(REPO_ROOT / "tests" / "fixtures" / "schemas" / "aia_group_hs_claim.json")
AIA_PDF = (REPO_ROOT / AIA.pdf_path).read_bytes()
_AIA_SHAPES: list = []


def aia_shapes():
    if not _AIA_SHAPES:
        _AIA_SHAPES.extend(detect(AIA_PDF))
    return _AIA_SHAPES


def _iou(a, b) -> float:
    ix = max(0.0, min(a.x + a.w, b.x + b.w) - max(a.x, b.x))
    iy = max(0.0, min(a.y + a.h, b.y + b.h) - max(a.y, b.y))
    inter = ix * iy
    return inter / (a.w * a.h + b.w * b.h - inter) if inter else 0.0


def _tick_under(page: int, b):
    cx, cy = b.x + b.w / 2, b.y + b.h / 2
    for c in aia_shapes()[page - 1].candidates:
        if c.kind in ("tick", "cell") and c.box.w < 40:
            if c.box.x <= cx <= c.box.x + c.box.w and c.box.y - 3 <= cy <= c.box.y + c.box.h + 3:
                return c.id
    return None


def answer_key_reply(page: int) -> list[dict]:
    """What a model that read the AIA form perfectly would answer: the hand
    schema's questions, each pointed at the measured box under its own box,
    and an added box where nothing was measured."""
    shapes = aia_shapes()[page - 1]
    labels = {f.id: f.label for f in AIA.fields}
    out = []
    for f in AIA.fields:
        if f.signature or f.box.page != page:
            continue
        row = {
            "label": f.label,
            "description": f.description or "",
            "type": f.type,
            "options": list(f.options) if f.option_boxes else [],
            "boxes": [],
            "x": 0, "y": 0, "w": 0, "h": 0,
            "depends_on_label": labels[f.depends_on.field] if f.depends_on else "",
            "depends_on_answer": str(f.depends_on.equals) if f.depends_on else "",
        }
        if f.option_boxes:
            ids = [_tick_under(page, f.option_boxes[o]) for o in f.options]
            if None in ids:
                continue
            row["boxes"] = ids
        else:
            best = max(shapes.candidates, key=lambda c: _iou(f.box, c.box))
            if _iou(f.box, best.box) >= 0.5:
                row["boxes"] = [best.id]
            else:
                row.update(
                    x=f.box.x / shapes.width_pt, y=f.box.y / shapes.height_pt,
                    w=f.box.w / shapes.width_pt, h=f.box.h / shapes.height_pt,
                )
        out.append(row)
    return out


class StubLabeller:
    """The labelling call, replaced. Answers per page from `reply(page)`."""

    def __init__(self, reply) -> None:
        self.reply = reply
        self.calls = 0
        self.prompts: dict[int, str] = {}
        self.texts: list[str] = []
        self.messages = self

    def create(self, **kwargs):
        import re

        self.calls += 1
        text = next(p["text"] for p in kwargs["messages"][0]["content"] if p.get("type") == "text")
        self.texts.append(text)
        page = int(re.match(r"Page (\d+)", text).group(1))
        self.prompts[page] = kwargs["system"]

        class Block:
            type = "text"

            def __init__(self, t):
                self.text = t

        class Response:
            stop_reason = "end_turn"

            def __init__(self, t):
                self.content = [Block(t)]

        return Response(json.dumps({"fields": self.reply(page)}))


def derive_aia(reply) -> tuple[FormSchema, StubLabeller]:
    client = StubLabeller(reply)
    schema = derive_overlay_schema(AIA_PDF, "upload_aia", pdf_path=AIA.pdf_path, client=client)
    return schema, client


def row(label, boxes, **over):
    return {
        "label": label, "description": "", "type": "text", "options": [],
        "boxes": boxes, "x": 0, "y": 0, "w": 0, "h": 0,
        "depends_on_label": "", "depends_on_answer": "", **over,
    }


def first_of(kind: str, page: int = 1, skip: int = 0):
    return [c for c in aia_shapes()[page - 1].candidates if c.kind == kind][skip]


class TestTheMeasuredPath:
    def test_a_ruled_page_is_labelled_against_numbered_boxes(self) -> None:
        schema, client = derive_aia(answer_key_reply)
        assert client.calls == 2
        assert all("NUMBER" in p for p in client.prompts.values())
        assert all("Numbered boxes:" in t for t in client.texts)
        assert len(schema.fields) >= 60

    def test_position_and_comb_length_come_from_the_measurement(self) -> None:
        schema, _ = derive_aia(answer_key_reply)
        by_label = {f.label: f for f in schema.fields}
        bank = by_label["Bank account no."]
        assert bank.comb == 12
        hand = next(f for f in AIA.fields if f.label == "Bank account no.")
        assert _iou(bank.box, hand.box) >= 0.5

    def test_a_tick_question_keeps_one_tick_box_per_answer(self) -> None:
        schema, _ = derive_aia(answer_key_reply)
        gender = next(f for f in schema.fields if f.label == "Employee gender")
        assert gender.type == "checkbox"
        assert gender.options == ["Female", "Male"]
        assert set(gender.option_boxes) == {"Female", "Male"}
        assert gender.option_boxes["Female"].x < gender.option_boxes["Male"].x

    def test_an_only_if_link_survives_into_the_schema(self) -> None:
        schema, _ = derive_aia(answer_key_reply)
        by_label = {f.label: f for f in schema.fields}
        detail = by_label["18c) If yes, elaborate"]
        assert detail.depends_on is not None
        assert detail.depends_on.field == by_label["18c) Dental / gum treatment / oral mucosal?"].id
        assert detail.depends_on.equals == "Yes"

    def test_the_whole_answer_key_passes_the_geometry_checks(self) -> None:
        from test_schema_geometry import _violations

        schema, _ = derive_aia(answer_key_reply)
        assert _violations(schema) == []

    def test_a_number_the_page_does_not_have_is_refused(self) -> None:
        good = first_of("cell")
        schema, _ = derive_aia(lambda p: [row("Good", [good.id]), row("Bad", [999])] if p == 1 else [])
        assert [f.label for f in schema.fields] == ["Good"]

    def test_a_number_two_questions_claim_belongs_to_neither(self) -> None:
        shared, other = first_of("cell"), first_of("cell", skip=1)
        schema, _ = derive_aia(
            lambda p: [row("A", [shared.id]), row("B", [shared.id]), row("C", [other.id])] if p == 1 else []
        )
        assert [f.label for f in schema.fields] == ["C"]

    def test_options_and_boxes_must_pair_up(self) -> None:
        t1, t2, t3 = first_of("tick"), first_of("tick", skip=1), first_of("tick", skip=2)
        schema, _ = derive_aia(
            lambda p: [
                row("Paired", [t1.id, t2.id], type="checkbox", options=["Yes", "No"]),
                row("Short", [t3.id], type="checkbox", options=["Yes", "No", "Unsure"]),
            ] if p == 1 else []
        )
        assert [f.label for f in schema.fields] == ["Paired"]

    def test_a_wide_box_is_not_a_tick_box(self) -> None:
        t1 = first_of("tick")
        wide = next(c for c in aia_shapes()[0].candidates if c.kind == "cell" and c.box.w > 100)
        schema, _ = derive_aia(
            lambda p: [row("Q", [t1.id, wide.id], type="checkbox", options=["Yes", "No"]),
                       row("Kept", [first_of("tick", skip=2).id], type="checkbox")] if p == 1 else []
        )
        assert [f.label for f in schema.fields] == ["Kept"]
        assert schema.fields[0].options == []

    def test_one_written_answer_cannot_go_in_two_boxes(self) -> None:
        a, b, c = first_of("cell"), first_of("cell", skip=1), first_of("cell", skip=2)
        schema, _ = derive_aia(lambda p: [row("Two", [a.id, b.id]), row("One", [c.id])] if p == 1 else [])
        assert [f.label for f in schema.fields] == ["One"]

    def test_an_added_box_across_print_is_dropped_and_a_clear_one_kept(self) -> None:
        # The bank row as one bar, which crosses its eleven dividers, against
        # the occupation cell, which is blank paper.
        occ = next(f for f in AIA.fields if f.id == "employee_occupation").box
        W, H = aia_shapes()[0].width_pt, aia_shapes()[0].height_pt
        schema, _ = derive_aia(
            lambda p: [
                row("Bar", [], x=88 / 130 * 72 / W, y=712 / 130 * 72 / H, w=892 / 130 * 72 / W, h=38 / 130 * 72 / H),
                row("Clear", [], x=occ.x / W, y=occ.y / H, w=occ.w / W, h=occ.h / H),
            ] if p == 1 else []
        )
        assert [f.label for f in schema.fields] == ["Clear"]

    def test_a_link_to_an_answer_the_parent_does_not_offer_is_dropped_not_fatal(self) -> None:
        t1, t2, cell = first_of("tick"), first_of("tick", skip=1), first_of("cell")
        schema, _ = derive_aia(
            lambda p: [
                row("Parent", [t1.id, t2.id], type="checkbox", options=["Yes", "No"]),
                row("Child", [cell.id], depends_on_label="Parent", depends_on_answer="Maybe"),
            ] if p == 1 else []
        )
        assert [f.depends_on for f in schema.fields] == [None, None]

    def test_a_link_to_a_later_question_is_dropped(self) -> None:
        t1, t2, cell = first_of("tick"), first_of("tick", skip=1), first_of("cell")
        schema, _ = derive_aia(
            lambda p: [
                row("Child", [cell.id], depends_on_label="Parent", depends_on_answer="Yes"),
                row("Parent", [t1.id, t2.id], type="checkbox", options=["Yes", "No"]),
            ] if p == 1 else []
        )
        assert all(f.depends_on is None for f in schema.fields)

    def test_demographics_still_come_from_the_label(self) -> None:
        schema, _ = derive_aia(lambda p: [row("NRIC / FIN", [first_of("cell").id])] if p == 1 else [])
        assert schema.fields[0].source == "demographics.nric"

    def test_a_page_that_cannot_be_measured_falls_back_to_the_model_placing_boxes(self, monkeypatch) -> None:
        import vision_intake

        real = vision_intake._measure

        def tilted(data, max_pages):
            out = real(data, max_pages)
            shapes, dark = out[2]
            shapes.skew = 1.5
            return out

        monkeypatch.setattr(vision_intake, "_measure", tilted)
        schema, client = derive_aia(
            lambda p: [row("Measured", [first_of("cell").id])] if p == 1
            else [{"label": "Placed", "description": "", "type": "text", "options": [],
                   "x": 0.1, "y": 0.3, "w": 0.3, "h": 0.02}]
        )
        assert [f.label for f in schema.fields] == ["Measured", "Placed"]
        assert "NUMBER" in client.prompts[1] and "NUMBER" not in client.prompts[2]
