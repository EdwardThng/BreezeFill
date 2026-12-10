"""Where the answer spaces are on a SCANNED blank form, measured from pixels.

`vision_intake` used to ask the model for every box's coordinates, and a model
is good at reading a form and only roughly good at saying where things are: it
drew one box over a row of twelve digit squares, and nothing checked. This
module does the measuring instead. It finds the printed shapes a doctor writes
into — tick squares, ruled cells, rows of character squares, underlines — and
returns each with an exact position. The model is then asked only what each
shape is FOR, the same split the fillable-PDF path already has: there the file
states each box's position and Claude only names it.

NO MODEL, NO PATIENT. It reads a rendered page of a blank insurer form and
returns rectangles. Deterministic: the same page gives the same boxes.

WHAT IT DOES NOT FIND, ON PURPOSE
---------------------------------

A round tick circle, or a blank space after "Date:" with no line under it. No
ruled line marks either, so there is nothing to measure. The model places
those, and its box is checked against the page (`crosses_print`) rather than
trusted. A crooked phone photo has too few straight lines to measure anything;
`looks_ruled` says so, and the caller falls back to the model alone.

Geometry convention: points from the page's TOP-LEFT, as `overlay_fill` stamps
with. Detection runs at a fixed DPI so every pixel threshold below is a fixed
physical size.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

import numpy as np

from overlay_fill import FieldBox

DPI = 130
SCALE = DPI / 72  # pixels per point
# Grey level below which a pixel is ink, set per page between its paper and
# its darkest print. One fixed level does not fit every scan: the AIA claim
# prints near-black, the AIA medical report's rules come out mid-grey.
INK_SHARE = 0.55
MIN_DARK, MAX_DARK = 90, 190

# A ruled line is at least this long. Long enough that the strokes of ordinary
# printed letters (a 10pt capital is about 13px tall here) never count.
MIN_RULE_PX = 18
# Pixels a line may wander or break by and still be the same line.
TOL = 3
# A cell narrower or shorter than this is not somewhere to write.
MIN_CELL_W_PX = 20
MIN_CELL_H_PX = 14
# A single character square in a comb is at most this wide.
MAX_COMB_SQUARE_PX = 46
# Points between the lowest printed text in a cell and its answer space.
LABEL_GAP_PT = 1.0
# Below this much clear height under a cell's label, the answer goes beside it.
MIN_ANSWER_H_PT = 7.0
# A row of a cell holds label text if this many of its pixels are ink.
LABEL_INK_PX = 3
LABEL_INK_SHARE = 0.02
# Clear height that ends a cell's label block.
LABEL_BREAK_PT = 3.0
# Pieces of one printed horizontal line lie within this many pixels of a row.
ROW_SNAP_PX = 4
# A cell more inked than this is part of a filled shape, not a place to write.
MAX_CELL_INK = 0.4
# Height of the writing space above an underline.
UNDERLINE_SPACE_PT = 12.0
MIN_UNDERLINE_PX = 54  # 30pt
# A page is measurable when it is straight and its lines close real shapes.
# A page tilted by more than this drifts several pixels across its width, its
# rules break into steps, and cells stop closing: measured, it would give
# boxes that are wrong in exactly the way this module exists to prevent.
MAX_SKEW_DEG = 0.3
# Fewer closed shapes than this, and the page is not a ruled form.
MIN_SHAPES_ON_A_RULED_PAGE = 3

Kind = Literal["tick", "cell", "comb", "underline"]


@dataclass
class Candidate:
    """One place to write, with a number the model refers to it by."""

    id: int
    kind: Kind
    box: FieldBox
    # For a comb: how many character squares. None otherwise.
    cells: int | None = None
    # The whole printed cell, when `box` is only its clear part below a label.
    frame: FieldBox | None = None


@dataclass
class PageShapes:
    page: int
    width_pt: float
    height_pt: float
    candidates: list[Candidate] = field(default_factory=list)
    rules: int = 0
    skew: float = 0.0

    @property
    def looks_ruled(self) -> bool:
        """Whether these measurements can be trusted for this page. When not,
        the caller falls back to asking the model for the boxes."""
        closed = sum(1 for c in self.candidates if c.kind in ("tick", "cell", "comb"))
        return abs(self.skew) <= MAX_SKEW_DEG and closed >= MIN_SHAPES_ON_A_RULED_PAGE


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


def ink_threshold(gray: np.ndarray) -> float:
    """Between the paper (the median pixel) and the darkest print on it."""
    paper, ink = np.percentile(gray, [50, 1])
    return float(np.clip(paper - INK_SHARE * (paper - ink), MIN_DARK, MAX_DARK))


def dark_pages(data: bytes, max_pages: int = 12) -> list[tuple[np.ndarray, float, float]]:
    """(ink mask, width pt, height pt) per page, at DPI."""
    import pymupdf

    out = []
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        for index, page in enumerate(doc):
            if index >= max_pages:
                break
            pix = page.get_pixmap(matrix=pymupdf.Matrix(SCALE, SCALE), colorspace=pymupdf.csGRAY)
            gray = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.stride)[:, : pix.w]
            out.append((gray < ink_threshold(gray), float(page.rect.width), float(page.rect.height)))
    return out


# ---------------------------------------------------------------------------
# Ruled lines
# ---------------------------------------------------------------------------


# A ruled line is at most this many pixels thick. Anything thicker along the
# line's run is a filled shape — a section banner, a logo — whose every column
# would otherwise read as a short vertical rule.
MAX_RULE_THICKNESS_PX = 6
# Gaps a scan leaves in a printed line, or where a crossing line was removed.
MAX_GAP_PX = 4
# A stretch of a line between two gaps is at least this long.
MIN_PIECE_PX = 10
# Widest white letter in a section banner.
BANNER_HOLE_PX = 16
# Two pieces of one ruled line, already long in their own right, are joined
# across a gap up to this wide.
MAX_JOIN_PX = 14


def _run_lengths(mask: np.ndarray) -> np.ndarray:
    """For every ink pixel, the length of the horizontal run it belongs to."""
    padded = np.pad(mask, ((0, 0), (1, 0)))
    starts = padded[:, 1:] & ~padded[:, :-1]
    labels = np.cumsum(starts.ravel()).reshape(mask.shape) * mask
    counts = np.bincount(labels.ravel())
    counts[0] = 0
    return counts[labels]


def _between(mask: np.ndarray) -> np.ndarray:
    """Pixels with `mask` somewhere to their left AND somewhere to their right
    in the same row."""
    left = np.maximum.accumulate(mask, axis=1)
    right = np.maximum.accumulate(mask[:, ::-1], axis=1)[:, ::-1]
    return left & right


def _runs(mask: np.ndarray, min_len: int) -> list[tuple[int, int, int]]:
    """(row, start, end) of every horizontal run of ink at least min_len long,
    bridging gaps of up to MAX_GAP_PX."""
    padded = np.pad(mask.astype(np.int8), ((0, 0), (1, 1)))
    diff = np.diff(padded, axis=1)
    rows, starts = np.nonzero(diff == 1)
    _, ends = np.nonzero(diff == -1)
    # Only pieces already longer than any letter's stroke are joined across a
    # gap: bridging every gap would join a word's letters into a "rule".
    piece = (ends - starts) >= MIN_PIECE_PX
    rows, starts, ends = rows[piece], starts[piece], ends[piece]
    out: list[tuple[int, int, int]] = []
    cur: list[int] | None = None
    for row, start, end in zip(rows.tolist(), starts.tolist(), ends.tolist()):
        if cur is not None and cur[0] == row and start - cur[2] <= MAX_GAP_PX:
            cur[2] = end
            continue
        if cur is not None and cur[2] - cur[1] >= min_len:
            out.append((cur[0], cur[1], cur[2]))
        cur = [row, start, end]
    if cur is not None and cur[2] - cur[1] >= min_len:
        out.append((cur[0], cur[1], cur[2]))
    return out


def _segments(mask: np.ndarray) -> list[tuple[int, int, int]]:
    """Ruled lines along the rows of `mask`: (position, start, end).

    Only thin ink counts: a pixel whose run ACROSS the line is longer than a
    rule is thick belongs to a filled shape. A printed rule is two or three
    pixels thick, so runs on adjacent rows that overlap the previous row's run
    are one line, reported at its middle row.
    """
    thick = mask & (_run_lengths(mask.T).T > MAX_RULE_THICKNESS_PX)
    # A FILLED shape is thick both ways. A letter's upright is thick along the
    # page but thin across it, and is not one.
    filled = thick & (_run_lengths(mask) > MAX_RULE_THICKNESS_PX)
    # White lettering in a banner leaves holes along its edge; close them so
    # the edge reads as the one straight line it is printed as.
    filled = filled | (~filled & (_run_lengths(~filled) <= BANNER_HOLE_PX) & _between(filled))
    # The edge of a filled band is a rule too: a row of cells printed straight
    # under a section banner has the banner's lower edge as its top line.
    above = np.pad(filled, ((1, 0), (0, 0)))[:-1]
    below = np.pad(filled, ((0, 1), (0, 0)))[1:]
    edge = filled & (~above | ~below)
    thin = (mask & ~thick) | edge
    done: list[list[int]] = []
    open_: list[list[int]] = []  # [first_row, last_row, start, end, last_start, last_end]
    for row, start, end in _runs(thin, MIN_RULE_PX):
        still = []
        merged = False
        for seg in open_:
            if row - seg[1] > 1:
                done.append(seg)
                continue
            overlap = min(end, seg[5]) - max(start, seg[4])
            if not merged and seg[1] < row and overlap >= 0.5 * min(end - start, seg[5] - seg[4]):
                seg[1], seg[4], seg[5] = row, start, end
                seg[2], seg[3] = min(seg[2], start), max(seg[3], end)
                merged = True
            still.append(seg)
        if not merged:
            still.append([row, row, start, end, start, end])
        open_ = still
    done.extend(open_)
    lines = sorted(
        ((a + b) // 2, s, e) for a, b, s, e, _, _ in done if b - a + 1 <= MAX_RULE_THICKNESS_PX
    )
    # One printed line broken into pieces — by white lettering in a banner it
    # edges, or by a scan's dropout — is joined back along its row.
    joined: list[list[int]] = []
    for pos, start, end in lines:
        for line in joined:
            if abs(line[0] - pos) <= 2 and start - line[2] <= MAX_JOIN_PX and end >= line[1]:
                line[1], line[2] = min(line[1], start), max(line[2], end)
                break
        else:
            joined.append([pos, start, end])
    return [(p, s, e) for p, s, e in joined]


def ruled_segments(dark: np.ndarray) -> tuple[list[tuple[int, int, int]], list[tuple[int, int, int]]]:
    """(horizontal (y, x1, x2), vertical (x, y1, y2)) ruled lines, in pixels."""
    return _segments(dark), _segments(dark.T)


# ---------------------------------------------------------------------------
# Tick squares
# ---------------------------------------------------------------------------


def tick_squares(dark: np.ndarray) -> list[tuple[int, int, int]]:
    """Small squares with a dark outline and a clear inside: (x, y, side) px.

    Moved from tests/test_schema_geometry.py, where it was written and checked
    against every tick box on the scanned AIA claim. Every candidate corner is
    tested at once with an integral image.
    """
    ii = np.pad(dark.astype(np.int32).cumsum(0).cumsum(1), ((1, 0), (1, 0)))
    H, W = dark.shape
    M = 6  # margin the outside checks reach into
    found = []
    for s in range(13, 30):
        Y1, X1 = H - s - M, W - s - M
        if Y1 <= M or X1 <= M:
            continue

        def A(dy, dx):
            return ii[M + dy : Y1 + dy, M + dx : X1 + dx]

        def S(y0, x0, y1, x1):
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
        # not the side of a square.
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
        if any(abs(x - a) < 10 and abs(y - b) < 10 for a, b, _ in out):
            continue
        out.append((x, y, s))
    return sorted(out, key=lambda t: (t[1], t[0]))


# ---------------------------------------------------------------------------
# Cells
# ---------------------------------------------------------------------------


class _Row:
    """Collinear pieces of one printed horizontal line, treated as one line.

    A line a scan has broken up — under a banner with white lettering, or
    where the paper buckled by a pixel — still closes a cell if together its
    pieces run along most of the cell's side.
    """

    def __init__(self, y: int):
        self.y = y
        self.pieces: list[tuple[int, int]] = []

    def covers(self, a: int, b: int, enough: float = 0.85) -> bool:
        if b <= a:
            return False
        got = sum(max(0, min(e, b) - max(s, a)) for s, e in self.pieces)
        return got >= enough * (b - a)

    @property
    def extent(self) -> tuple[int, int]:
        return min(s for s, _ in self.pieces), max(e for _, e in self.pieces)


def _rows(horizontal) -> list[_Row]:
    rows: list[_Row] = []
    for y, a, b in sorted(horizontal):
        if rows and y - rows[-1].y <= ROW_SNAP_PX:
            rows[-1].pieces.append((a, b))
        else:
            row = _Row(y)
            row.pieces.append((a, b))
            rows.append(row)
    return rows


def cells(horizontal, vertical) -> list[tuple[int, int, int, int]]:
    """The smallest closed rectangles the ruled lines make: (x1, y1, x2, y2).

    For each printed horizontal line as a top, the verticals hanging from it
    are taken in order left to right, and each NEIGHBOURING pair is closed by
    the nearest line below that runs between them. Neighbours, so a divider
    inside a row always splits it: the bank row's twelve squares come out as
    twelve, not as one bar over the lot.
    """
    rows = _rows(horizontal)
    out = set()
    for top in rows:
        lo, hi = top.extent
        hanging: dict[int, int] = {}
        for x, y1, y2 in vertical:
            if lo - MAX_JOIN_PX <= x <= hi + MAX_JOIN_PX and y1 <= top.y + ROW_SNAP_PX + TOL and y2 >= top.y + MIN_CELL_H_PX:
                hanging[x] = max(hanging.get(x, 0), y2)
        xs = sorted(hanging)
        for left, right in zip(xs, xs[1:]):
            if right - left < MIN_CELL_W_PX // 2 or not top.covers(left, right):
                continue
            floor = min(hanging[left], hanging[right]) + TOL
            for bottom in rows:
                if top.y + MIN_CELL_H_PX <= bottom.y <= floor and bottom.covers(left, right):
                    out.add((left, top.y, right, bottom.y))
                    break
    return sorted(out, key=lambda c: (c[1], c[0]))


def answer_space(
    dark: np.ndarray, cell: tuple[int, int, int, int], whole_block: bool = False
) -> tuple[int, int, int, int] | None:
    """The clear part of a cell, below or beside its printed label, in px.

    A form cell usually prints its question at the top ("Name of Employee")
    and leaves the rest blank. The answer goes in the blank part: stamped over
    the whole cell it would sit on the label. Only the label block at the top
    counts — faint marks lower down are show-through from the other side of
    the paper, not part of this cell.
    """
    x1, y1, x2, y2 = cell
    pad = 3
    inner = dark[y1 + pad : y2 - pad + 1, x1 + pad : x2 - pad + 1]
    if inner.size == 0:
        return None
    # Relative to the cell's width: show-through from the other side of the
    # paper leaves a few dark specks across a wide cell, a printed line many.
    rows = inner.sum(axis=1) >= max(LABEL_INK_PX, LABEL_INK_SHARE * inner.shape[1])
    if not rows.any():
        return cell
    first = int(np.nonzero(rows)[0][0])
    blank = round(LABEL_BREAK_PT * SCALE)
    last = first
    clear = 0
    for i in range(first, len(rows)):
        if rows[i]:
            last, clear = i, 0
        else:
            clear += 1
            if clear >= blank:
                break
    if whole_block:
        # A question with tick boxes runs over several lines with gaps between
        # them; everything down to the last printed line is the question.
        last = int(np.nonzero(rows)[0][-1])
        if (len(rows) - last) * 1.0 < MIN_ANSWER_H_PT * SCALE:
            return None
    label_bottom = last + y1 + pad
    gap = round(LABEL_GAP_PT * SCALE)
    below = y2 - (label_bottom + gap)
    # Below the label when there is room for a line of writing there, unless
    # the label is a short one sitting in the middle of a short cell ("Name :")
    # — then the clear space below it is a margin, and the answer goes beside.
    centred = first >= 0.25 * len(rows)
    if below >= MIN_ANSWER_H_PT * SCALE and below >= (last - first + 1) and not centred:
        return (x1, label_bottom + gap, x2, y2)
    # The label fills the cell's height: the answer goes to its right.
    band = inner[first : last + 1]
    cols = np.nonzero(band.sum(axis=0) >= 1)[0]
    right_of = int(cols.max()) + x1 + pad + gap * 3
    if x2 - right_of >= MIN_CELL_W_PX * 2:
        return (right_of, y1, x2, y2)
    return None


def _group_combs(found: list[tuple[int, int, int, int]]) -> list[list[tuple[int, int, int, int]]]:
    """Cells in runs of equal character squares sharing their sides."""
    groups: list[list[tuple[int, int, int, int]]] = []
    for c in sorted(found, key=lambda c: (c[1], c[0])):
        w = c[2] - c[0]
        last = groups[-1][-1] if groups else None
        if (
            last is not None
            and w <= MAX_COMB_SQUARE_PX
            and abs(c[1] - last[1]) <= TOL
            and abs(c[3] - last[3]) <= TOL
            and abs(c[0] - last[2]) <= TOL
            and abs(w - (last[2] - last[0])) <= 0.3 * w
        ):
            groups[-1].append(c)
        else:
            groups.append([c])
    return groups


# ---------------------------------------------------------------------------
# Underlines
# ---------------------------------------------------------------------------


def underlines(dark, horizontal, vertical, used: set[int]) -> list[tuple[int, int, int, int]]:
    """Writing lines: a horizontal rule that is no cell's edge, with clear
    space above it. Returns the writing space (x1, y1, x2, y2) above each."""
    out = []
    space = round(UNDERLINE_SPACE_PT * SCALE)
    for i, (y, x1, x2) in enumerate(horizontal):
        if i in used or x2 - x1 < MIN_UNDERLINE_PX:
            continue
        # Stacked writing lines ("If yes, elaborate" on five rows) share the
        # space between them; the line above is not ink in this one's space.
        ceiling = max(
            (h[0] for h in horizontal if h[0] < y - 4 and h[1] < x2 and h[2] > x1),
            default=-1,
        )
        # A rule a vertical line touches or crosses is part of a table, not a
        # writing line.
        if any(x1 - TOL <= v[0] <= x2 + TOL and v[1] - TOL <= y <= v[2] + TOL for v in vertical):
            continue
        top = max(0, y - space, ceiling + 3)
        if y - top < MIN_ANSWER_H_PT * SCALE:
            continue
        above = dark[top : y - 2, x1:x2]
        if above.size and above.mean() > 0.03:
            continue
        out.append((x1, top, x2, y - 1))
    return out


# ---------------------------------------------------------------------------
# One page
# ---------------------------------------------------------------------------


def _pt(x1: int, y1: int, x2: int, y2: int, page: int) -> FieldBox:
    return FieldBox(
        page=page,
        x=round(x1 / SCALE, 1),
        y=round(y1 / SCALE, 1),
        w=round((x2 - x1) / SCALE, 1),
        h=round((y2 - y1) / SCALE, 1),
    )


def _inside(inner: tuple[int, int, int, int], outer: tuple[int, int, int, int], slack: int = TOL) -> bool:
    return (
        inner[0] >= outer[0] - slack
        and inner[1] >= outer[1] - slack
        and inner[2] <= outer[2] + slack
        and inner[3] <= outer[3] + slack
    )


def skew_degrees(dark: np.ndarray, limit: float = 3.0, step: float = 0.1) -> float:
    """How far the page's print is turned from level, in degrees.

    The angle at which the rows of ink line up most sharply: each dark pixel
    is projected onto a row along a candidate angle, and level print piles
    into a few tall rows (its rules and baselines) instead of a smear.
    """
    ys, xs = np.nonzero(dark)
    if len(ys) == 0:
        return 0.0
    if len(ys) > 400_000:
        keep = np.random.default_rng(0).choice(len(ys), 400_000, replace=False)
        ys, xs = ys[keep], xs[keep]
    centre = dark.shape[1] / 2
    best, best_score = 0.0, -1.0
    for angle in np.arange(-limit, limit + step / 2, step):
        rows = np.round(ys + np.tan(np.deg2rad(angle)) * (xs - centre)).astype(np.int64)
        rows -= rows.min()
        score = float((np.bincount(rows).astype(np.float64) ** 2).sum())
        if score > best_score:
            best, best_score = float(angle), score
    return round(best, 2)


def detect_page(dark: np.ndarray, page: int, width_pt: float, height_pt: float) -> PageShapes:
    """Every tick square, cell, comb and underline on one page, numbered in
    reading order (top to bottom, then left to right)."""
    horizontal, vertical = ruled_segments(dark)
    shapes = PageShapes(
        page=page,
        width_pt=width_pt,
        height_pt=height_pt,
        rules=len(horizontal) + len(vertical),
        skew=skew_degrees(dark),
    )
    found: list[tuple[Kind, tuple[int, int, int, int], int | None, tuple[int, int, int, int] | None]] = []

    ticks = [(x, y, x + s, y + s) for x, y, s in tick_squares(dark)]
    for t in ticks:
        found.append(("tick", t, None, None))

    all_cells = [
        c
        for c in cells(horizontal, vertical)
        # Inside a banner, the edges of its lettering close little "cells".
        if dark[c[1] + 2 : c[3] - 1, c[0] + 2 : c[2] - 1].mean() < MAX_CELL_INK
        if c[2] - c[0] >= MIN_CELL_W_PX
        and c[3] - c[1] >= MIN_CELL_H_PX
        # A tick square is also a tiny closed rectangle; it is a tick.
        and not any(_inside(c, t, 4) for t in ticks)
    ]
    # A cell drawn around other cells (a block of character squares, a Yes/No
    # column) is a frame, not somewhere to write: its inner cells are.
    all_cells = [c for c in all_cells if not any(o != c and _inside(o, c, 1) for o in all_cells)]
    # A cell that holds a tick square is a question answered by ticking. Its
    # squares are answer spaces, and so is any clear band left below the
    # question ("If yes, please describe").
    holding = [c for c in all_cells if any(_inside(t, c) for t in ticks)]
    open_cells = [c for c in all_cells if c not in holding]
    for cell in holding:
        space = answer_space(dark, cell, whole_block=True)
        if space is not None and space[1] > cell[1]:
            found.append(("cell", space, None, cell))

    for group in _group_combs(open_cells):
        if len(group) >= 2:
            union = (group[0][0], min(c[1] for c in group), group[-1][2], max(c[3] for c in group))
            found.append(("comb", union, len(group), None))
            continue
        cell = group[0]
        space = answer_space(dark, cell)
        if space is not None:
            found.append(("cell", space, None, cell if space != cell else None))

    used = {
        i
        for i, h in enumerate(horizontal)
        if any(
            (abs(h[0] - c[1]) <= ROW_SNAP_PX or abs(h[0] - c[3]) <= ROW_SNAP_PX)
            and min(h[2], c[2]) - max(h[1], c[0]) > 0.5 * (h[2] - h[1])
            for c in all_cells
        )
    }
    for line in underlines(dark, horizontal, vertical, used):
        # A line inside a ruled cell is a writing guide within that cell, or
        # show-through from the other side of the paper: the cell is the field.
        if any(_inside(line, c, 6) for c in all_cells):
            continue
        found.append(("underline", line, None, None))

    found.sort(key=lambda f: (f[1][1], f[1][0]))
    for n, (kind, px, count, frame) in enumerate(found, start=1):
        shapes.candidates.append(
            Candidate(
                id=n,
                kind=kind,
                box=_pt(*px, page),
                cells=count,
                frame=_pt(*frame, page) if frame else None,
            )
        )
    return shapes


def detect(data: bytes, max_pages: int = 12) -> list[PageShapes]:
    """Every page's answer spaces. Numbers restart on each page."""
    return [
        detect_page(dark, number, w, h)
        for number, (dark, w, h) in enumerate(dark_pages(data, max_pages), start=1)
    ]


# ---------------------------------------------------------------------------
# Checking a box nobody measured
# ---------------------------------------------------------------------------


def crosses_print(dark: np.ndarray, box: FieldBox, pad: int = 4) -> bool:
    """Whether a box the MODEL placed runs across a printed rule or sits on
    printed text. Such a box would stamp an answer over the form's own ink."""
    x1, y1 = round(box.x * SCALE), round(box.y * SCALE)
    x2, y2 = round((box.x + box.w) * SCALE), round((box.y + box.h) * SCALE)
    inner = dark[y1 + pad : y2 - pad, x1 + pad : x2 - pad]
    if inner.size == 0:
        return True
    h, w = inner.shape
    longest_col = max((_longest(inner[:, i]) for i in range(w)), default=0)
    longest_row = max((_longest(inner[j, :]) for j in range(h)), default=0)
    if longest_col >= 0.85 * h or longest_row >= 0.85 * w:
        return True
    return bool(inner.mean() > 0.02)


def _longest(line: np.ndarray) -> int:
    best = run = 0
    for v in line:
        run = run + 1 if v else 0
        best = max(best, run)
    return best
