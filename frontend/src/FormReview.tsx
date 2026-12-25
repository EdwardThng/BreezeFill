import { useEffect, useMemo, useRef, useState } from "react";
import { Brand } from "./PatientForm";
import NotesPane, { revealIn, type NoteDoc } from "./NotesPane";
import type { ReviewState } from "./savedForms";
import "./claimflow.css";
import "./formreview.css";

/**
 * Step 2 as the form itself: the blank pages, every answer shaded into its own
 * box, and the notes beside them.
 *
 * Colour is the whole status model, so it is worth stating once:
 *   green   confident, or confirmed by a click
 *   yellow  an answer that needs a click before it counts (a guessed default,
 *           a summary, a date whose day and month could be swapped)
 *   red     nothing to put there
 *   grey    usually the patient's or employer's (still clickable: the clinic
 *           may know it)
 *
 * One click confirms, a second undoes. Double-click edits. Nothing here is
 * ever confirmed in bulk except by the doctor's own clicks, and download stays
 * shut while anything is yellow — the same rule as the row list it replaces,
 * that an ambiguous date is never written without a confirm.
 *
 * Geometry is in each page's own pixels (the rendered image's), so the same
 * description works at any zoom.
 */

export type Rect = [number, number, number, number];

export interface FormPage {
  /** Image of the blank page. */
  src: string;
  width: number;
  height: number;
}

export interface ReviewBox {
  id: string;
  /**
   * The answer this box shows. Two boxes with the same field (a policy number
   * printed on two pages) share one value and one confirmation. Defaults to id.
   */
  field?: string;
  /** Zero-based page index. */
  page: number;
  rect: Rect;
  label: string;
  /**
   * answer: BreezeFill proposes a value.
   * other:  usually the patient's or employer's; empty unless someone types.
   * sign:   a signature or stamp — nothing to type. Clickable only when it is
   *         the doctor's own line and they have saved a signature.
   */
  kind: "answer" | "other" | "sign";
  value?: string;
  /** Starts green. Only for answers the notes or the typed details state. */
  confident?: boolean;
  /**
   * Tick marks, in page pixels. A box with ticks always has an answer; its
   * `value` is only the text written beside them, if any.
   */
  ticks?: [number, number][];
  /** One character per printed square, e.g. an ICD code. */
  chars?: [string, number, number][];
  /** Where the answer's text starts, in page pixels. Defaults to under the label. */
  answerY?: number;
  wrap?: boolean;
  /** The words in the notes this answer came from, quoted exactly. */
  source?: string | null;
  /**
   * Where in the notes this answer came from, as [start, end) indexes — one
   * per quote, so an answer built from two sentences lights up both. When
   * present these win over searching the notes for `source`.
   */
  spans?: [number, number][];
  /**
   * Tick positions by answer: when the value equals a key, a tick is drawn
   * there (the option's own printed square). Page units, like `rect`.
   */
  tickAt?: Record<string, [number, number]>;
  /** Printed character squares: the value is drawn one character per square. */
  comb?: number;
  /** A lone tick box: a click ticks or unticks it rather than opening a typing box. */
  toggle?: boolean;
  /** Side note, shown in the margin while the box is not green. */
  note?: string;
  /**
   * One-click alternatives, e.g. a date read either way round. A null value
   * is "leave blank": the box turns grey and counts as answered by nobody.
   */
  choices?: { label: string; value: string | null }[];
  /** The tag on a grey or signature box. */
  who?: string;
  /** The doctor's own signature line: a click puts their saved signature on. */
  signable?: boolean;
  /**
   * A follow-up ("If yes, elaborate"): grey and unsent while the field named
   * has another answer, open again the moment it has this one. True = ticked.
   */
  dependsOn?: { field: string; equals: string | boolean };
  /** Answered by choosing one of `choices` (a tick question): never typed. */
  pick?: boolean;
  /**
   * Boxes held for the same reason share one side note, e.g. every question
   * set to its usual answer, with one "confirm all".
   */
  group?: { id: string; note: string };
}

/**
 * One character per printed square, or null if the answer does not fit —
 * the same rule as overlay_fill's _comb_chars, so the page shows what the
 * PDF will print. A date is DDMMYYYY (DDMMYY in six squares), padded so each
 * digit sits under its Day/Month/Year heading.
 */
export function combChars(value: string, squares: number): string[] | null {
  let text = value;
  const date = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/.exec(value.trim());
  if (date) {
    const [, d, m, y] = date;
    const pad = (n: string) => n.padStart(2, "0");
    text = pad(d) + pad(m) + (squares === 6 && y.length === 4 ? y.slice(2) : y);
  }
  const chars = [...text.replace(/[^\p{L}\p{N}]/gu, "")];
  return chars.length > 0 && chars.length <= squares ? chars : null;
}

type Colour = "green" | "yellow" | "red" | "grey" | "sign";

const NOTE_W = 226;
/** The value a ticked lone tick box carries. */
export const TICKED = "✓";
const GUTTER = 250;
/** One question's row inside a wide shared note under the form. */
const WIDE_ROW_W = 340;

export default function FormReview({
  pages,
  boxes,
  notes,
  docs = [],
  signature = null,
  occupied,
  onDownload,
  busy = false,
  error = null,
  initial = null,
  onChange,
  home,
}: {
  /** Where the logo leads; see Brand. */
  home?: string;
  pages: FormPage[];
  occupied?: Record<string, string>;
  boxes: ReviewBox[];
  notes: string;
  /** Uploaded notes as files: shown as their own pages, highlights on top. */
  docs?: NoteDoc[];
  /** The doctor's saved signature, a base64 PNG. None: they sign by hand. */
  signature?: string | null;
  /** Answers by field (one left empty is absent), and the boxes signed. */
  onDownload: (values: Record<string, string>, signed?: string[]) => void;
  /** The filled PDF is being made: download is shut meanwhile. */
  busy?: boolean;
  error?: string | null;
  /** What was done on this form before it was closed. */
  initial?: ReviewState | null;
  /** Called with the doctor's answers as they change, to be saved. */
  onChange?: (review: ReviewState) => void;
}) {
  const keyOf = (b: ReviewBox) => b.field ?? b.id;
  const [vals, setVals] = useState<Record<string, string>>(initial?.vals ?? {});
  const [conf, setConf] = useState<Record<string, boolean>>(() => {
    const confident = Object.fromEntries(
      boxes.filter((b) => b.kind === "answer" && b.confident).map((b) => [keyOf(b), true]),
    );
    if (!initial) return confident;
    // A confirmation counts for the answer it was given to. If the box says
    // something else now (the doctor changed their clinic's address since),
    // it starts again.
    const kept = boxes
      .map((b) => [keyOf(b), initial.vals[keyOf(b)] ?? b.value ?? ""] as const)
      .filter(([k, now]) => k in initial.conf && (!initial.conf[k] || initial.shown[k] === now))
      .map(([k]) => [k, initial.conf[k]]);
    return { ...confident, ...Object.fromEntries(kept) };
  });
  // Left blank on purpose, from a side note's "Leave blank". Grey, like a box
  // that is someone else's: answered by nobody, and not holding up download.
  const [blank, setBlank] = useState<Record<string, boolean>>(initial?.blank ?? {});
  // Signature lines the doctor clicked. Starts empty on every form: signing is
  // their act, so a saved signature is never put on by itself.
  const [signed, setSigned] = useState<Record<string, boolean>>({});
  // Follow-ups the doctor opened by hand while their parent said otherwise.
  // Closing is worked out from the parent each render, never written into the
  // answer, so a parent flipped back brings the follow-up's answer back too.
  const [reopened, setReopened] = useState<Record<string, boolean>>(initial?.reopened ?? {});
  // The answer whose choices are open by hand, whatever its colour.
  const [picking, setPicking] = useState<string | null>(null);
  // What a typed answer was before editing began, for Escape.
  const [editFrom, setEditFrom] = useState<{ key: string; value: string | undefined } | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [hoverSrc, setHoverSrc] = useState<string | null>(null);
  // Words hovered in the notes bring their box into the form column's view,
  // as a hovered box brings its words into the notes'.
  const formCol = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!hoverSrc || !formCol.current) return;
    const box = formCol.current.querySelector<HTMLElement>(".fr-box.is-active");
    if (box) revealIn(box, formCol.current);
  }, [hoverSrc]);
  const [editing, setEditing] = useState<string | null>(null);
  const [zoom, setZoom] = useState(100);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const untouched = useRef(true);
  useEffect(() => {
    if (untouched.current) {
      untouched.current = false;
      return;
    }
    // Half-typed is not confirmed, whatever the box said before.
    const open = boxes.find((b) => b.id === editing);
    const held = open ? { ...conf, [keyOf(open)]: false } : conf;
    const shown = Object.fromEntries(boxes.map((b) => [keyOf(b), vals[keyOf(b)] ?? b.value ?? ""]));
    onChangeRef.current?.({ vals, conf: held, blank, reopened, shown });
    // `boxes` is rebuilt on every render of the page above; only the doctor's
    // own changes are worth saving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vals, conf, blank, reopened, editing]);

  const closedOf = (b: ReviewBox): boolean => {
    if (!b.dependsOn || reopened[keyOf(b)]) return false;
    const parent = boxes.find((x) => keyOf(x) === b.dependsOn!.field);
    if (!parent) return false;
    if (closedOf(parent)) return true;
    // Details the notes gave stay on show until the doctor confirms the
    // parent's answer: a "No" above them is a contradiction to settle, not a
    // reason to hide them.
    const own = (vals[keyOf(b)] ?? b.value ?? "").trim();
    if (own !== "" && !conf[b.dependsOn.field]) return false;
    const answer = valueOf(parent).trim();
    // An unanswered parent closes nothing: the follow-up might still apply.
    if (answer === "") return false;
    return answer !== (b.dependsOn.equals === true ? TICKED : b.dependsOn.equals);
  };
  const valueOf = (b: ReviewBox): string =>
    blank[keyOf(b)] || closedOf(b) ? "" : vals[keyOf(b)] ?? b.value ?? "";
  const colourOf = (b: ReviewBox): Colour => {
    if (b.kind === "sign") return "sign";
    if (blank[keyOf(b)] || closedOf(b)) return "grey";
    const has = !!b.ticks?.length || valueOf(b).trim() !== "";
    if (!has) return b.kind === "other" ? "grey" : "red";
    return conf[keyOf(b)] ? "green" : "yellow";
  };
  const srcKeyOf = (b: ReviewBox) => (b.spans?.length ? `#${keyOf(b)}` : b.source ?? null);

  const W = Math.round(1000 * (zoom / 100));
  const fs = Math.round((14 * W) / 1000);
  const layout = pages.reduce<{ top: number[]; total: number }>(
    (acc, p) => {
      acc.top.push(acc.total);
      acc.total += (p.height * W) / p.width + 24;
      return acc;
    },
    { top: [], total: 0 },
  );
  const place = (b: ReviewBox) => {
    const p = pages[b.page];
    const s = W / p.width;
    const [x1, y1, x2, y2] = b.rect;
    return { s, x: x1 * s, y: layout.top[b.page] + y1 * s, w: (x2 - x1) * s, h: (y2 - y1) * s };
  };

  // Counted per answer, not per box: a policy number printed twice is one
  // thing to check.
  const yellowKeys = new Set(boxes.filter((b) => colourOf(b) === "yellow").map(keyOf));
  const counts = { yellow: yellowKeys.size };

  const isPick = (b: ReviewBox) => !!b.pick || !!b.tickAt;
  const startEdit = (b: ReviewBox) => {
    setEditFrom({ key: keyOf(b), value: vals[keyOf(b)] });
    setEditing(b.id);
  };
  const openChoices = (b: ReviewBox) => {
    setConf((cur) => ({ ...cur, [keyOf(b)]: false }));
    setPicking(keyOf(b));
  };
  const click = (b: ReviewBox) => {
    if (editing || b.kind === "sign") return;
    const k = keyOf(b);
    if (blank[k]) {
      // A box left blank opens again on a click, back to whatever it was.
      return setBlank((cur) => ({ ...cur, [k]: false }));
    }
    if (closedOf(b)) {
      // Not needed for the parent's answer, but the doctor may know better.
      setReopened((cur) => ({ ...cur, [k]: true }));
      if (isPick(b)) setPicking(k);
      else if (!(vals[k] ?? b.value)) startEdit(b);
      return;
    }
    const c = colourOf(b);
    if (isPick(b)) {
      // Yellow: one click confirms what is shown. Anything else, or a second
      // click, opens the choices — a tick question is never typed into.
      if (c === "yellow" && picking !== k) return setConf((cur) => ({ ...cur, [k]: true }));
      return openChoices(b);
    }
    if (b.toggle && (c === "red" || c === "grey" || c === "green")) {
      const on = valueOf(b) === "";
      setVals((cur) => ({ ...cur, [k]: on ? TICKED : "" }));
      setConf((cur) => ({ ...cur, [k]: on }));
      return;
    }
    if (c === "red" || c === "grey") return startEdit(b);
    // A confirmed answer that came with choices (a date read two ways) gets
    // them back when it is unconfirmed.
    if (c === "green" && b.choices) return openChoices(b);
    setConf((cur) => ({ ...cur, [k]: !cur[k] }));
  };
  const commit = (b: ReviewBox) => {
    if (editing !== b.id) return;
    const v = valueOf(b).trim();
    setConf((cur) => ({ ...cur, [keyOf(b)]: v !== "" }));
    setEditing(null);
  };
  const cancel = (b: ReviewBox) => {
    const k = keyOf(b);
    const from = editFrom?.key === k ? editFrom.value : undefined;
    setVals((cur) => {
      const next = { ...cur };
      if (from === undefined) delete next[k];
      else next[k] = from;
      return next;
    });
    setEditing(null);
  };
  const choose = (b: ReviewBox, value: string | null) => {
    const k = keyOf(b);
    if (value === null) {
      setBlank((cur) => ({ ...cur, [k]: true }));
      setPicking(null);
      return;
    }
    setVals((cur) => ({ ...cur, [k]: value }));
    setConf((cur) => ({ ...cur, [k]: true }));
    setBlank((cur) => ({ ...cur, [k]: false }));
    setPicking(null);
    // A new answer decides its follow-ups afresh, including any opened by hand.
    setReopened((cur) => {
      const next = { ...cur };
      boxes.forEach((x) => x.dependsOn?.field === k && delete next[keyOf(x)]);
      return next;
    });
  };
  const leave = () => {
    setHover(null);
    setHoverSrc(null);
  };

  const hovered = boxes.find((b) => b.id === hover);
  const activeSrc = hoverSrc ?? (hovered ? srcKeyOf(hovered) : null);
  const segments = useMemo(() => splitNotes(notes, boxes), [notes, boxes]);

  // Side notes, stacked down the margin so none overlap, each joined to its
  // box. Boxes held for the same reason share one note. Notes that would run
  // past the end of the form are laid out across the space under it instead.
  type SideNote = {
    key: string;
    members: ReviewBox[];
    group?: { id: string; note: string };
    colour: Colour;
    y: number;
    x: number;
    w: number;
    h: number;
    under: boolean;
  };
  const shown: ReviewBox[] = [];
  const seenKeys = new Set<string>();
  boxes.forEach((b) => {
    const k = keyOf(b);
    if (seenKeys.has(k) || b.kind === "sign") return;
    const c = colourOf(b);
    const open = picking === k ? !!(b.note || b.choices) : !!b.note && (c === "yellow" || c === "red");
    if (!open) return;
    seenKeys.add(k);
    shown.push(b);
  });
  // Grouped per page: one note for questions pages apart would sit far from
  // most of the boxes it answers for.
  const groupKey = (b: ReviewBox) => `${b.group!.id}@${b.page}`;
  const byGroup = new Map<string, ReviewBox[]>();
  shown.forEach((b) => b.group && byGroup.set(groupKey(b), [...(byGroup.get(groupKey(b)) ?? []), b]));
  const choicesH = (b: ReviewBox) => {
    const chars = (b.choices ?? []).reduce((sum, ch) => sum + ch.label.length + 5, 0);
    return b.choices ? 8 + 30 * Math.ceil(chars / 30) : 0;
  };
  const entries: { key: string; members: ReviewBox[]; group?: { id: string; note: string }; cy: number; h: number }[] = [];
  const grouped = new Set<string>();
  shown.forEach((b) => {
    const mates = b.group ? byGroup.get(groupKey(b)) ?? [] : [];
    if (mates.length > 1) {
      if (grouped.has(groupKey(b))) return;
      grouped.add(groupKey(b));
      const h =
        38 + Math.ceil(b.group!.note.length / 33) * 16 +
        mates.reduce((sum, m) => sum + 6 + Math.ceil(m.label.length / 30) * 18 + choicesH(m), 0) + 44;
      const at = place(mates[0]);
      entries.push({ key: `g-${groupKey(b)}`, members: mates, group: b.group, cy: at.y + at.h / 2, h });
      return;
    }
    const at = place(b);
    const h = 38 + Math.ceil((b.note ?? "").length / 33) * 16 + choicesH(b);
    entries.push({ key: keyOf(b), members: [b], cy: at.y + at.h / 2, h });
  });
  entries.sort((a, z) => a.cy - z.cy);

  const pageEnd = layout.total - 24;
  const sideNotes: SideNote[] = [];
  const overflow: typeof entries = [];
  let floor = 0;
  entries.forEach((e) => {
    const y = Math.max(e.cy - 18, floor);
    if (y + e.h > pageEnd) return overflow.push(e);
    floor = y + e.h + 8;
    sideNotes.push({ ...e, colour: noteColour(e.members), y, x: W + 24, w: NOTE_W, under: false });
  });
  // Under the form: rows across its full width, in the same top-to-bottom
  // order. A shared note takes a whole row and lays its questions out side by
  // side, rather than as one long column.
  const fullW = W + GUTTER - 48;
  const cols = Math.max(1, Math.floor((fullW + 16) / (NOTE_W + 16)));
  const wideCols = Math.max(1, Math.floor((fullW - 28 + 12) / (WIDE_ROW_W + 12)));
  let rowTop = layout.total + 8;
  let rowH = 0;
  let col = 0;
  const newRow = () => {
    if (col === 0) return;
    rowTop += rowH + 12;
    rowH = 0;
    col = 0;
  };
  overflow.forEach((e) => {
    const colour = noteColour(e.members);
    if (e.group) {
      newRow();
      const h =
        38 + Math.ceil(e.group.note.length / 110) * 16 + Math.ceil(e.members.length / wideCols) * 50 + 44;
      sideNotes.push({ ...e, colour, h, y: rowTop, x: 24, w: fullW, under: true });
      rowH = h;
      col = cols; // the row is full
      newRow();
      return;
    }
    if (col === cols) newRow();
    rowH = Math.max(rowH, e.h);
    sideNotes.push({ ...e, colour, y: rowTop, x: 24 + col * (NOTE_W + 16), w: NOTE_W, under: true });
    col += 1;
  });
  if (col === 0 && overflow.length) rowTop -= 12;
  const canvasH = overflow.length ? rowTop + rowH + 36 : layout.total;
  function noteColour(members: ReviewBox[]): Colour {
    return members.some((m) => colourOf(m) === "yellow") ? "yellow" : members.some((m) => colourOf(m) === "red") ? "red" : colourOf(members[0]);
  }
  const confirmAll = (members: ReviewBox[]) => {
    setConf((cur) => {
      const next = { ...cur };
      members.forEach((m) => {
        if (valueOf(m).trim()) next[keyOf(m)] = true;
      });
      return next;
    });
    setPicking(null);
  };
  const choiceButtons = (b: ReviewBox) =>
    b.choices && (
      <div className="fr-choices">
        {b.choices.map((ch) => (
          <button
            key={ch.label}
            type="button"
            className={ch.value === null ? "is-blank" : undefined}
            aria-pressed={ch.value !== null && ch.value === valueOf(b)}
            onClick={() => choose(b, ch.value)}
          >
            {ch.label}
          </button>
        ))}
      </div>
    );

  const blocked = counts.yellow > 0 || busy;
  const download = () => {
    if (blocked) return;
    const out: Record<string, string> = {};
    boxes.forEach((b) => {
      if (b.kind !== "sign" && valueOf(b).trim()) out[keyOf(b)] = valueOf(b);
    });
    const sign = [...new Set(boxes.filter((b) => b.signable && signed[keyOf(b)]).map(keyOf))];
    if (sign.length) onDownload(out, sign);
    else onDownload(out);
  };

  return (
    <div className="tf fr">
      <div className="fr-scroll">
        <div className="fr-top">
          <header className="tf-header fr-brand">
            <Brand home={home} />
          </header>
          <ul className="fr-legend" aria-label="What the colours mean">
            <li><i className="fr-key is-green" />Confident</li>
            <li><i className="fr-key is-yellow" />Check</li>
            <li><i className="fr-key is-red" />Empty</li>
            <li><i className="fr-key is-grey" />Usually the patient's</li>
          </ul>
          <p className="fr-help">
            <strong>Click</strong> confirm, or open the choices · <strong>Double-click</strong> edit
          </p>
          <label className="fr-zoom">
            Zoom
            <input
              type="range"
              min={70}
              max={150}
              step={5}
              value={zoom}
              onChange={(e) => setZoom(Number(e.target.value))}
            />
            <span>{zoom}%</span>
          </label>
          <button type="button" className="tf-button fr-download" disabled={blocked} onClick={download}>
            {busy ? "Making your PDF…" : counts.yellow > 0 ? `Download · ${counts.yellow} to check` : "Download"}
          </button>
          {error && (
            <p className="fr-error" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="fr-body">
          <aside className="fr-notes" aria-label="The notes">
            {occupied && Object.keys(occupied).length > 0 && (
              <section aria-label="Already filled">
                <p className="tf-notes-label">Already filled</p>
                <ul>{Object.entries(occupied).map(([id, label]) => <li key={id}>{label}</li>)}</ul>
              </section>
            )}
            <p className="tf-notes-label">Notes</p>
            <NotesPane
              notes={notes}
              docs={docs}
              segments={segments}
              active={activeSrc}
              onEnter={(key) => {
                setHover(null);
                setHoverSrc(key);
              }}
              onLeave={leave}
              textClassName="fr-notes-text"
              markClassName="fr-src"
            />
          </aside>

          <div className="fr-form" ref={formCol}>
            <div className="fr-canvas" style={{ width: W + GUTTER, height: canvasH }}>
              {pages.map((p, i) => (
                <img
                  key={i}
                  className="fr-page"
                  src={p.src}
                  alt={`Page ${i + 1} of the form`}
                  style={{ top: layout.top[i], width: W, height: (p.height * W) / p.width }}
                />
              ))}

              {sideNotes
                .filter((n) => !n.under)
                .map(({ key, members, y, colour }) => {
                  const by = y + 18;
                  const gx = W + 10;
                  return (
                    <div key={`l-${key}`} aria-hidden="true">
                      {members.map((m) => {
                        const at = place(m);
                        const cy = at.y + at.h / 2;
                        const right = at.x + at.w;
                        return (
                          <span key={m.id}>
                            <i className={`fr-line is-${colour}`} style={{ left: right, top: cy - 1, width: gx - right, height: 2 }} />
                            <i className={`fr-line is-${colour}`} style={{ left: gx - 1, top: Math.min(cy, by) - 1, width: 2, height: Math.abs(by - cy) + 2 }} />
                          </span>
                        );
                      })}
                      <i className={`fr-line is-${colour}`} style={{ left: gx, top: by - 1, width: 14, height: 2 }} />
                    </div>
                  );
                })}

              {boxes.map((b) => {
                const at = place(b);
                const c = colourOf(b);
                const v = valueOf(b);
                const active =
                  editing === b.id ||
                  hover === b.id ||
                  (!!hovered && keyOf(hovered) === keyOf(b)) ||
                  (!!hoverSrc && srcKeyOf(b) === hoverSrc);
                const ticks = [
                  ...(b.ticks ?? []),
                  ...(b.tickAt && b.tickAt[v] ? [b.tickAt[v]] : []),
                  ...(b.toggle && v ? [[(b.rect[0] + b.rect[2]) / 2, (b.rect[1] + b.rect[3]) / 2] as [number, number]] : []),
                ];
                const inSquares = b.comb && v ? combChars(v, b.comb) : null;
                const chars: [string, number, number][] =
                  b.chars ??
                  // Too many characters for the squares prints as plain text
                  // across the box (overlay_fill), so it shows that way too.
                  (inSquares
                    ? inSquares.map((ch, i) => [
                        ch,
                        b.rect[0] + ((b.rect[2] - b.rect[0]) * (i + 0.5)) / b.comb!,
                        (b.rect[1] + b.rect[3]) / 2,
                      ])
                    : []);
                const asText = !!v && !chars.length && !(b.tickAt && b.tickAt[v]) && !b.toggle;
                const style = { left: at.x, top: at.y, width: at.w, height: at.h };
                if (c === "sign" && b.signable && signature) {
                  const on = !!signed[keyOf(b)];
                  const does = on ? "Signed · click to take it off" : "Click to add your signature";
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={"fr-box is-sign is-signable" + (on ? " is-signed" : "")}
                      style={style}
                      aria-label={`${b.label}. ${does}`}
                      aria-pressed={on}
                      onClick={() => setSigned((cur) => ({ ...cur, [keyOf(b)]: !on }))}
                      onMouseEnter={() => setHover(b.id)}
                      onMouseLeave={leave}
                    >
                      {on ? <img src={`data:image/png;base64,${signature}`} alt="" /> : <span className="fr-who">Click to sign</span>}
                      {hover === b.id && <span className="fr-tip">{does}</span>}
                    </button>
                  );
                }
                if (c === "sign") {
                  return (
                    <div key={b.id} className="fr-box is-sign" style={style}>
                      <span className="fr-who">{b.who ?? b.label}</span>
                    </div>
                  );
                }
                const tip =
                  blank[keyOf(b)] ? "Left blank · click to undo"
                  : closedOf(b) ? "Not needed for that answer · click to fill it in anyway"
                  : isPick(b) ? (c === "yellow" ? "Click to confirm · click again for the choices" : "Click to pick an answer")
                  : c === "grey" ? "Usually the patient's · click to fill it in"
                  : c === "red" ? "Click to type an answer"
                  : c === "green" ? "Confirmed · click to undo"
                  : "Click to confirm · double-click to edit";
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`fr-box is-${c}` + (active ? " is-active" : "")}
                    style={{ ...style, fontSize: fs, lineHeight: `${fs + 3}px` }}
                    aria-label={`${b.label}: ${v || (ticks.length ? "ticked" : blank[keyOf(b)] ? "left blank" : closedOf(b) ? "not needed" : "empty")}. ${tip}`}
                    aria-pressed={c === "green"}
                    onClick={(e) => {
                      // The second click of a double-click would untick a lone
                      // tick box the first one ticked.
                      if (b.toggle && e.detail > 1) return;
                      click(b);
                    }}
                    onDoubleClick={() => {
                      if (b.kind === "sign" || b.chars || b.toggle) return;
                      // An answer picked from the form's own options is
                      // changed from its choices, never typed over.
                      if (isPick(b)) return openChoices(b);
                      startEdit(b);
                    }}
                    onMouseEnter={() => {
                      setHoverSrc(null);
                      setHover(b.id);
                    }}
                    onMouseLeave={leave}
                  >
                    {asText && (
                      <span
                        className={"fr-answer" + (b.wrap ? " is-wrap" : "")}
                        style={b.answerY !== undefined ? { top: (b.answerY - b.rect[1]) * at.s } : undefined}
                      >
                        {v}
                      </span>
                    )}
                    {ticks.map(([tx, ty], i) => (
                      <svg
                        key={i}
                        className="fr-tick"
                        width={fs * 1.5}
                        height={fs * 1.5}
                        viewBox="0 0 18 18"
                        aria-hidden="true"
                        style={{ left: (tx - b.rect[0]) * at.s - fs * 0.75, top: (ty - b.rect[1]) * at.s - fs * 0.85 }}
                      >
                        <path d="M3 9.5l3.6 3.6L15 4" />
                      </svg>
                    ))}
                    {chars.map(([ch, cx, cy], i) => (
                      <span
                        key={i}
                        className="fr-char"
                        style={{ left: (cx - b.rect[0]) * at.s - 12, top: (cy - b.rect[1]) * at.s - fs * 0.7, fontSize: fs + 2 }}
                      >
                        {ch}
                      </span>
                    ))}
                    {c === "grey" ? (
                      // No name pill over a tick-box row or a narrow cell: it
                      // would sit on the printed option labels.
                      !b.tickAt && !b.toggle && (b.rect[2] - b.rect[0]) >= 90 && (
                        <span className="fr-who">{blank[keyOf(b)] ? "Left blank" : closedOf(b) ? "Not needed" : b.who}</span>
                      )
                    ) : (
                      <span className={`fr-mark is-${c}`} aria-hidden="true">
                        {c === "yellow" ? "!" : ""}
                      </span>
                    )}
                    {hover === b.id && editing !== b.id && <span className="fr-tip">{tip}</span>}
                  </button>
                );
              })}

              {boxes
                .filter((b) => b.id === editing)
                .map((b) => {
                  // Beside the form, not over it: the box being filled (and
                  // the printed question around it) stays in sight, and shows
                  // the answer as it is typed — exactly where it will print.
                  const at = place(b);
                  const cy = at.y + at.h / 2;
                  const right = at.x + at.w;
                  return (
                    <div key={b.id} className="fr-editcard" style={{ left: W + 24, top: Math.max(0, cy - 34), width: NOTE_W }}>
                      <i aria-hidden="true" className="fr-line is-edit" style={{ left: right - (W + 24), top: cy - Math.max(0, cy - 34) - 1, width: W + 24 - right, height: 2 }} />
                      <p className="fr-note-label">{b.label}</p>
                    <input
                      className="fr-edit"
                      aria-label={`Answer for ${b.label}`}
                      placeholder="Type, then Enter"
                      autoFocus
                      value={valueOf(b)}
                      onChange={(e) => setVals((cur) => ({ ...cur, [keyOf(b)]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commit(b);
                        if (e.key === "Escape") cancel(b);
                      }}
                      onBlur={() => commit(b)}
                    />
                    </div>
                  );
                })}

              {sideNotes.map(({ key, members, group, y, x, w, colour }) => {
                const b = members[0];
                return (
                  <div
                    key={`n-${key}`}
                    className={
                      `fr-note is-${colour}` +
                      (w > NOTE_W ? " is-wide" : "") +
                      (members.some((m) => hover === m.id) ? " is-active" : "")
                    }
                    style={{ left: x, top: y, width: w }}
                    onMouseEnter={() => {
                      setHoverSrc(null);
                      setHover(b.id);
                    }}
                    onMouseLeave={leave}
                  >
                    {group ? (
                      <>
                        <p className="fr-note-text">{group.note}</p>
                        <div className="fr-group-rows">
                          {members.map((m) => (
                            <div key={m.id} className="fr-group-row" onMouseEnter={() => setHover(m.id)}>
                              <p className="fr-note-label">{m.label}</p>
                              {choiceButtons(m)}
                            </div>
                          ))}
                        </div>
                        <button type="button" className="fr-confirm-all" onClick={() => confirmAll(members)}>
                          Confirm all as shown
                        </button>
                      </>
                    ) : (
                      <>
                        <p className="fr-note-label">{b.label}</p>
                        {b.note && <p className="fr-note-text">{b.note}</p>}
                        {choiceButtons(b)}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * The notes, cut so every highlighted stretch is its own segment, each naming
 * the answers it belongs to (`keys`). Several answers can share words.
 *
 * A box with `spans` is marked exactly there — the server found its quotes in
 * this same text. A box without is found by exact (case-insensitive) match on
 * `source`; one the notes do not contain is simply not highlighted, which is
 * the honest outcome — a fuzzy match would light up words the answer did not
 * come from.
 */
export function splitNotes(notes: string, boxes: ReviewBox[]) {
  const owners: string[][] = Array.from({ length: notes.length }, () => []);
  const own = (from: number, to: number, key: string) => {
    for (let i = Math.max(0, from); i < Math.min(notes.length, to); i++) {
      if (!owners[i].includes(key)) owners[i].push(key);
    }
  };
  const lower = notes.toLowerCase();
  const searched = new Set<string>();
  for (const b of boxes) {
    if (b.spans?.length) {
      for (const [from, to] of b.spans) own(from, to, `#${b.field ?? b.id}`);
    } else if (b.source && !searched.has(b.source)) {
      searched.add(b.source);
      const needle = b.source.toLowerCase();
      let at = lower.indexOf(needle);
      while (at !== -1) {
        own(at, at + needle.length, b.source);
        at = lower.indexOf(needle, at + needle.length);
      }
    }
  }
  const out: { text: string; keys: string[] }[] = [];
  for (let i = 0; i < notes.length; i++) {
    const last = out[out.length - 1];
    if (last && last.keys.join("\n") === owners[i].join("\n")) last.text += notes[i];
    else out.push({ text: notes[i], keys: owners[i] });
  }
  return out;
}
