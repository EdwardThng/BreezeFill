"""One printed answer cell, one box — checked against the page, not by eye.

The rule (CLAUDE.md, Known gotchas): every printed answer slot gets exactly one
box. The review page shades each box as one answer with one colour and one
click, so a box laid over two cells shows two questions as one — which is how
the bank and cheque rows of the scanned AIA claim first shipped, each a single
grey bar across a dozen squares.

Two checks, both against the rendered page image:

1. **No printed rule runs across a box.** A dark line spanning most of a box's
   height (or width) inside it is the border between two cells, so the box
   covers two answers. Exempt: the dividers of a declared `comb` box (one
   answer, one character per square) and the writing lines of a declared
   `multiline` box.
2. **Every printed tick box belongs to exactly one question.** A square on the
   page that no field claims is a question nobody can answer; one claimed by
   two fields is two answers drawn into one place.

Runs over every overlay schema in the bank. A new one that breaks either rule
fails here before a doctor ever sees it.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

pymupdf = pytest.importorskip("pymupdf")
np = pytest.importorskip("numpy")

from mapping import FormSchema, load_form_schema
from overlay_fill import FieldBox

REPO = Path(__file__).resolve().parent.parent
SCHEMAS = sorted([*(REPO / "tests/fixtures/schemas").glob("*.json"), *(REPO / "backend/schemas").glob("*.json")])
DPI = 130
SCALE = DPI / 72
DARK = 110

# Overlay schemas calibrated by hand before this rule existed. Each has boxes
# drawn over several cells, and is listed so the rule can be enforced on every
# schema written from now on without pretending these comply. Split one, and
# remove it from here — the test fails if a listed schema starts passing, so
# this list cannot quietly go stale.
PREDATES_THE_RULE = {"aia_medical_report", "henner_prior_agreement"}


def _overlay_schemas() -> list[FormSchema]:
    out = []
    for path in SCHEMAS:
        schema = load_form_schema(path)
        if schema.fill_mode == "overlay":
            out.append(schema)
    return out


_PAGES: dict[str, list] = {}


def _pages(schema: FormSchema) -> list:
    if schema.pdf_path not in _PAGES:
        with pymupdf.open(REPO / schema.pdf_path) as doc:
            imgs = []
            for page in doc:
                pix = page.get_pixmap(matrix=pymupdf.Matrix(SCALE, SCALE), colorspace=pymupdf.csGRAY)
                imgs.append(np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w) < DARK)
        _PAGES[schema.pdf_path] = imgs
    return _PAGES[schema.pdf_path]


def _px(box: FieldBox) -> tuple[int, int, int, int]:
    return (
        round(box.x * SCALE),
        round(box.y * SCALE),
        round((box.x + box.w) * SCALE),
        round((box.y + box.h) * SCALE),
    )


def _longest_run(line) -> int:
    best = run = 0
    for v in line:
        run = run + 1 if v else 0
        best = max(best, run)
    return best


def ruled_lines(dark, box: FieldBox, pad: int = 6) -> tuple[int, int]:
    """(vertical, horizontal) printed rules running across a box's interior.

    A vertical rule is a column, away from the box's own left and right edges,
    that is dark for at least 85% of the box's FULL height — the border
    between two cells runs the whole height of the row, where a letter or the
    side of a tick box does not. Horizontal likewise across the full width.
    Adjacent columns of one thick line count once.
    """
    x1, y1, x2, y2 = _px(box)
    columns = dark[y1:y2, x1 + pad : x2 - pad]
    rows = dark[y1 + pad : y2 - pad, x1:x2]

    def count(lines, span):
        hits, prev = 0, False
        for line in lines:
            now = _longest_run(line) >= 0.85 * span
            if now and not prev:
                hits += 1
            prev = now
        return hits

    vertical = count(columns.T, y2 - y1) if columns.size else 0
    horizontal = count(rows, x2 - x1) if rows.size else 0
    return vertical, horizontal


def printed_squares(dark, top: int) -> list[tuple[int, int, int]]:
    """Tick boxes on a page: small squares with a dark outline and a clear
    inside. (x, y, side) in 130 dpi pixels. Ignores everything above `top`,
    where a letterhead's logo and lettering live."""
    ii = np.pad(dark.astype(np.int32).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    H, W = dark.shape
    M = 6  # margin the outside checks reach into
    found = []
    for s in range(13, 30):
        Y1, X1 = H - s - M, W - s - M

        def A(dy, dx):
            return ii[M + dy : Y1 + dy, M + dx : X1 + dx]

        def S(y0, x0, y1, x1):
            # The sum of dark pixels over [y+y0, y+y1) x [x+x0, x+x1), for
            # every candidate corner (y, x) at once.
            return A(y1, x1) - A(y0, x1) - A(y1, x0) + A(y0, x0)

        e = s - 4
        edges = (
            (S(0, 2, 2, s - 2) >= 0.85 * e)
            & (S(s - 2, 2, s, s - 2) >= 0.85 * e)
            & (S(2, 0, s - 2, 2) >= 0.85 * e)
            & (S(2, s - 2, s - 2, s) >= 0.85 * e)
        )
        clear = S(3, 3, s - 3, s - 3) <= 0.03 * (s - 6) ** 2
        ring = (
            (S(-3, 0, -1, s) <= 0.6 * s).astype(int)
            + (S(s + 1, 0, s + 3, s) <= 0.6 * s)
            + (S(0, -3, s, -1) <= 0.6 * s)
            + (S(0, s + 1, s, s + 3) <= 0.6 * s)
        ) >= 3
        # A side that carries on past the corner is a stretch of a ruled line,
        # not the side of a square: "11)" under a row's top rule otherwise
        # reads as a tick box.
        ends = (
            (S(-1, -5, 3, -1) <= 4)
            & (S(-1, s + 1, 3, s + 5) <= 4)
            & (S(s - 3, -5, s + 1, -1) <= 4)
            & (S(s - 3, s + 1, s + 1, s + 5) <= 4)
        )
        for y, x in zip(*np.nonzero(edges & clear & ring & ends)):
            found.append((int(x) + M, int(y) + M, s))
    out: list[tuple[int, int, int]] = []
    for x, y, s in sorted(found, key=lambda t: -t[2]):
        if y < top or any(abs(x - a) < 10 and abs(y - b) < 10 for a, b, _ in out):
            continue
        out.append((x, y, s))
    return out


def _contains(box: FieldBox, x: float, y: float) -> bool:
    x1, y1, x2, y2 = _px(box)
    return x1 - 3 <= x <= x2 + 3 and y1 - 3 <= y <= y2 + 3


def _violations(schema: FormSchema) -> list[str]:
    pages = _pages(schema)
    found: list[str] = []

    for field in schema.fields:
        dark = pages[field.box.page - 1]
        vertical, horizontal = ruled_lines(dark, field.box)
        allowed_v = field.comb - 1 if field.comb else 0
        if vertical > allowed_v:
            found.append(f"{field.id}: {vertical} vertical rule(s) inside the box")
        if horizontal and not field.multiline:
            found.append(f"{field.id}: {horizontal} horizontal rule(s) inside the box")

    # The form body starts below the letterhead; the first box on a page is a
    # safe bound for where.
    for number, dark in enumerate(pages, start=1):
        on_page = [f for f in schema.fields if f.box.page == number]
        if not on_page:
            continue
        top = round(min(f.box.y for f in on_page) * SCALE) - 20
        bottom = round(max(f.box.y + f.box.h for f in on_page) * SCALE) + 20
        for x, y, s in printed_squares(dark, top):
            if y > bottom:
                continue
            cx, cy = x + s / 2, y + s / 2
            owners = [f.id for f in on_page for b in f.option_boxes.values() if _contains(b, cx, cy)]
            owners += [
                f.id
                for f in on_page
                if f.type == "checkbox" and not f.options and _contains(f.box, cx, cy)
            ]
            if len(owners) != 1:
                found.append(f"page {number} tick box at ({cx:.0f},{cy:.0f}) px is claimed by {owners or 'nobody'}")
    return found


@pytest.mark.parametrize("schema", _overlay_schemas(), ids=lambda s: s.form_id)
def test_one_printed_cell_one_box(schema: FormSchema):
    problems = _violations(schema)
    if schema.form_id in PREDATES_THE_RULE:
        assert problems, f"{schema.form_id} now passes; remove it from PREDATES_THE_RULE"
        pytest.xfail(f"{len(problems)} known violations, e.g. {problems[0]}")
    assert not problems, "\n".join(problems)


# ---------------------------------------------------------------------------
# The checks themselves catch what they are for
# ---------------------------------------------------------------------------

SCAN = load_form_schema(REPO / "tests" / "fixtures" / "schemas" / "aia_group_hs_claim.json")


def test_the_bank_row_as_one_box_is_caught():
    # The exact box that shipped in the preview: one bar over the whole row.
    dark = _pages(SCAN)[0]
    merged = FieldBox(page=1, x=88 * 72 / 130, y=712 * 72 / 130, w=892 * 72 / 130, h=38 * 72 / 130)
    vertical, _ = ruled_lines(dark, merged)
    assert vertical > 10


def test_a_single_cell_is_not_flagged():
    dark = _pages(SCAN)[0]
    occupation = next(f for f in SCAN.fields if f.id == "employee_occupation")
    assert ruled_lines(dark, occupation.box) == (0, 0)


def test_every_tick_box_on_the_scan_is_found():
    # 12 on page 1 (genders, relationship, other insurers, GIRO, cheque,
    # employer/employee) — the detector must see them or check 2 proves nothing.
    dark = _pages(SCAN)[0]
    squares = [sq for sq in printed_squares(dark, 300) if sq[1] < 800]
    assert len(squares) == 12


def test_a_tick_box_nobody_claims_is_caught():
    data = SCAN.model_dump()
    data["fields"] = [f for f in data["fields"] if f["id"] != "pay_by_giro"]
    problems = _violations(FormSchema.model_validate(data))
    assert any("claimed by nobody" in p for p in problems)
