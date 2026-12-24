"""Measuring a scanned form's answer spaces from its pixels (box_detect).

Two kinds of test. Drawn pages pin each shape on its own — a tick square, a
labelled cell, a row of character squares, an underline, a banner with cells
under it — with the positive case beside every refusal. The real scanned AIA
claim then checks the whole detector against the schema that was measured by
hand, which is the answer key for this module.

No model, no patient, no network.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

np = pytest.importorskip("numpy")
pytest.importorskip("pymupdf")

from box_detect import SCALE, crosses_print, dark_pages, detect, detect_page
from mapping import load_form_schema
from overlay_fill import FieldBox

REPO = Path(__file__).resolve().parent.parent
W, H = 1075, 1521  # an A4 page at the detector's DPI


def page() -> np.ndarray:
    return np.zeros((H, W), dtype=bool)


def rect(img, x1, y1, x2, y2, t=2):
    """A ruled rectangle outline, t pixels thick."""
    img[y1 : y1 + t, x1:x2] = True
    img[y2 - t : y2, x1:x2] = True
    img[y1:y2, x1 : x1 + t] = True
    img[y1:y2, x2 - t : x2] = True


def text(img, x1, y1, x2, y2):
    """Something shaped like a line of print: short strokes, no long rules."""
    for x in range(x1, x2, 7):
        img[y1:y2, x : x + 2] = True
        img[y1 : y1 + 2, x : x + 4] = True


def found(img, kind=None):
    shapes = detect_page(img, 1, W / SCALE, H / SCALE)
    return [c for c in shapes.candidates if kind is None or c.kind == kind]


def px(box: FieldBox) -> tuple[int, int, int, int]:
    return (
        round(box.x * SCALE),
        round(box.y * SCALE),
        round((box.x + box.w) * SCALE),
        round((box.y + box.h) * SCALE),
    )


# ---------------------------------------------------------------------------
# Drawn shapes
# ---------------------------------------------------------------------------


def test_a_small_square_is_a_tick_box():
    img = page()
    rect(img, 300, 300, 320, 320)
    ticks = found(img, "tick")
    assert len(ticks) == 1
    x1, y1, x2, y2 = px(ticks[0].box)
    assert abs(x1 - 300) <= 1 and abs(y1 - 300) <= 1 and abs(x2 - 320) <= 1


def test_a_square_on_a_ruled_line_is_not_a_tick_box():
    # A "1)" sitting under a row's rule must not read as a square.
    img = page()
    img[300:302, 100:700] = True
    img[300:318, 300:302] = True
    img[300:318, 318:320] = True
    img[316:318, 300:320] = True
    assert found(img, "tick") == []


def test_a_labelled_cell_answers_below_its_label():
    img = page()
    rect(img, 100, 200, 600, 260)
    text(img, 110, 206, 300, 220)
    cells = found(img, "cell")
    assert len(cells) == 1
    x1, y1, x2, y2 = px(cells[0].box)
    assert y1 > 220, "the answer space starts below the printed label"
    assert y2 >= 257 and x1 <= 101 and x2 >= 597
    assert cells[0].frame is not None


def test_a_short_centred_label_answers_beside_it():
    # "Name :" in the middle of a short cell: the answer goes to its right.
    img = page()
    rect(img, 100, 200, 600, 236)
    text(img, 110, 210, 160, 226)
    (cell,) = found(img, "cell")
    x1, _, x2, _ = px(cell.box)
    assert x1 > 160 and x2 >= 597


def test_a_row_of_character_squares_is_one_comb():
    img = page()
    for i in range(6):
        rect(img, 200 + i * 30, 400, 232 + i * 30, 434)
    combs = found(img, "comb")
    assert len(combs) == 1
    assert combs[0].cells == 6
    assert found(img, "cell") == []


def test_two_wide_cells_side_by_side_are_two_cells_not_a_comb():
    img = page()
    rect(img, 100, 400, 400, 440)
    rect(img, 398, 400, 700, 440)
    assert found(img, "comb") == []
    assert len(found(img, "cell")) == 2


def test_a_divider_always_splits_a_row():
    # The bank row: one bar over twelve squares is exactly the bug.
    img = page()
    rect(img, 100, 500, 700, 540)
    for x in range(150, 700, 50):
        img[500:540, x : x + 2] = True
    shapes = found(img)
    assert shapes and all(px(c.box)[2] - px(c.box)[0] <= 52 for c in shapes)
    assert len(shapes) == 12


def test_an_underline_with_clear_space_above_is_a_writing_line():
    img = page()
    text(img, 100, 700, 200, 714)
    img[714:716, 210:600] = True
    (line,) = found(img, "underline")
    x1, y1, x2, y2 = px(line.box)
    assert x1 <= 211 and x2 >= 598 and y2 <= 714 and y1 < 700


def test_a_rule_a_vertical_line_crosses_is_not_a_writing_line():
    img = page()
    img[714:716, 210:600] = True
    img[690:740, 400:402] = True
    assert found(img, "underline") == []


def test_stacked_writing_lines_each_count():
    # "If yes, please elaborate" on five rows, 24px apart.
    img = page()
    for y in range(800, 920, 24):
        img[y : y + 2, 300:600] = True
    assert len(found(img, "underline")) == 5


def test_cells_under_a_banner_close_on_the_banners_edge():
    img = page()
    img[300:330, 80:1000] = True  # a section banner
    img[305:322, 120:600:9] = False  # its white lettering
    img[330:400, 80:82] = True
    img[330:400, 500:502] = True
    img[330:400, 998:1000] = True
    img[398:400, 80:1000] = True
    cells = found(img, "cell")
    assert len(cells) == 2


def test_numbers_run_in_reading_order():
    img = page()
    rect(img, 600, 200, 620, 220)
    rect(img, 100, 200, 120, 220)
    rect(img, 100, 400, 120, 420)
    ids = [(c.id, px(c.box)[:2]) for c in found(img)]
    assert [i for i, _ in ids] == [1, 2, 3]
    assert ids[0][1][0] < ids[1][1][0]
    assert ids[2][1][1] > ids[0][1][1]


def _grid() -> np.ndarray:
    img = page()
    for y in range(100, 1400, 60):
        img[y : y + 2, 80:1000] = True
    for x in (80, 500, 998):
        img[100:1402, x : x + 2] = True
    return img


def _turned(img: np.ndarray, degrees: float) -> np.ndarray:
    th = np.deg2rad(degrees)
    yy, xx = np.mgrid[0:H, 0:W]
    cx, cy = W / 2, H / 2
    xs = np.clip((np.cos(th) * (xx - cx) + np.sin(th) * (yy - cy) + cx).round().astype(int), 0, W - 1)
    ys = np.clip((-np.sin(th) * (xx - cx) + np.cos(th) * (yy - cy) + cy).round().astype(int), 0, H - 1)
    return img[ys, xs]


def test_a_blank_page_is_not_ruled_and_a_form_is():
    blank = detect_page(page(), 1, W / SCALE, H / SCALE)
    assert blank.candidates == [] and not blank.looks_ruled
    assert detect_page(_grid(), 1, W / SCALE, H / SCALE).looks_ruled


def test_a_tilted_page_is_not_measured():
    # A phone photo a degree off level: its rules break into steps, so the
    # caller must fall back to the model rather than trust these boxes.
    tilted = detect_page(_turned(_grid(), 1.0), 1, W / SCALE, H / SCALE)
    assert abs(abs(tilted.skew) - 1.0) <= 0.15
    assert not tilted.looks_ruled
    level = detect_page(_turned(_grid(), 0.1), 1, W / SCALE, H / SCALE)
    assert level.looks_ruled


def test_a_box_across_a_printed_rule_crosses_print_and_a_clear_one_does_not():
    img = page()
    img[200:300, 400:402] = True
    across = FieldBox(page=1, x=300 / SCALE, y=210 / SCALE, w=200 / SCALE, h=60 / SCALE)
    clear = FieldBox(page=1, x=500 / SCALE, y=210 / SCALE, w=200 / SCALE, h=60 / SCALE)
    assert crosses_print(img, across) is True
    assert crosses_print(img, clear) is False


# ---------------------------------------------------------------------------
# The real scan, against the schema measured by hand
# ---------------------------------------------------------------------------

SCAN = load_form_schema(REPO / "tests" / "fixtures" / "schemas" / "aia_group_hs_claim.json")
_SHAPES: list = []


def shapes():
    if not _SHAPES:
        _SHAPES.extend(detect((REPO / SCAN.pdf_path).read_bytes()))
    return _SHAPES


def _iou(a: FieldBox, b: FieldBox) -> float:
    ix = max(0.0, min(a.x + a.w, b.x + b.w) - max(a.x, b.x))
    iy = max(0.0, min(a.y + a.h, b.y + b.h) - max(a.y, b.y))
    inter = ix * iy
    return inter / (a.w * a.h + b.w * b.h - inter) if inter else 0.0


def _best(box: FieldBox):
    return max(shapes()[box.page - 1].candidates, key=lambda c: _iou(box, c.box))


def test_most_hand_measured_answer_boxes_are_found():
    # 66 boxes, excluding signatures and tick-answered questions. The misses
    # are answer spaces with no printed line around them (the four columns
    # under question 10, a blank band under a question) — the model places
    # those, and its box is checked. Raise this as the detector improves.
    boxes = [f for f in SCAN.fields if not f.signature and not f.option_boxes]
    hits = [f.id for f in boxes if _iou(f.box, _best(f.box).box) >= 0.5]
    assert len(boxes) == 66
    assert len(hits) >= 54, sorted(set(f.id for f in boxes) - set(hits))


def test_every_tick_answer_has_a_printed_square_under_it():
    # A tick goes in a tick square or, for 18a–e, a small ruled cell.
    missed = []
    total = 0
    for f in SCAN.fields:
        for option, b in f.option_boxes.items():
            total += 1
            cx, cy = b.x + b.w / 2, b.y + b.h / 2
            if not any(
                c.kind in ("tick", "cell")
                and c.box.w < 40
                and c.box.x <= cx <= c.box.x + c.box.w
                and (c.frame or c.box).y <= cy <= (c.frame or c.box).y + (c.frame or c.box).h
                for c in shapes()[b.page - 1].candidates
            ):
                missed.append(f"{f.id}={option}")
    assert total == 34
    assert len(missed) <= 1, missed


@pytest.mark.parametrize("field_id, squares", [("bank_account_no", 12), ("bank_branch_code", 3)])
def test_the_bank_row_comes_out_as_combs_of_the_right_length(field_id, squares):
    box = next(f for f in SCAN.fields if f.id == field_id).box
    best = _best(box)
    assert best.kind == "comb"
    assert best.cells == squares


@pytest.mark.parametrize("letter", "abcde")
def test_each_18_elaboration_line_is_its_own_writing_line(letter):
    box = next(f for f in SCAN.fields if f.id == f"related_{letter}_detail").box
    best = _best(box)
    assert best.kind == "underline"
    assert _iou(box, best.box) >= 0.5


def test_the_scan_reads_as_ruled_on_both_pages():
    assert [p.looks_ruled for p in shapes()] == [True, True]


def test_the_same_page_gives_the_same_boxes():
    again = detect((REPO / SCAN.pdf_path).read_bytes())
    assert [(c.kind, c.box) for p in again for c in p.candidates] == [
        (c.kind, c.box) for p in shapes() for c in p.candidates
    ]


def test_the_merged_bank_bar_crosses_print_and_the_occupation_cell_does_not():
    dark, _, _ = dark_pages((REPO / SCAN.pdf_path).read_bytes())[0]
    merged = FieldBox(page=1, x=88 / SCALE, y=712 / SCALE, w=892 / SCALE, h=38 / SCALE)
    occupation = next(f for f in SCAN.fields if f.id == "employee_occupation").box
    assert crosses_print(dark, merged) is True
    assert crosses_print(dark, occupation) is False
