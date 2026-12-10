import { useMemo, useState } from "react";
import Logo from "./landing/Logo";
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
   * sign:   a signature or stamp — nothing to type, never clickable.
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
  /**
   * A follow-up ("If yes, elaborate"): grey and unsent while the field named
   * has another answer, open again the moment it has this one. True = ticked.
   */
  dependsOn?: { field: string; equals: string | boolean };
}

type Colour = "green" | "yellow" | "red" | "grey" | "sign";

const NOTE_W = 226;
/** The value a ticked lone tick box carries. */
export const TICKED = "✓";
const GUTTER = 250;

export default function FormReview({
  pages,
  boxes,
  notes,
  onDownload,
  busy = false,
  error = null,
}: {
  pages: FormPage[];
  boxes: ReviewBox[];
  notes: string;
  /** Answers by field. A field left empty or blank is absent. */
  onDownload: (values: Record<string, string>) => void;
  /** The filled PDF is being made: download is shut meanwhile. */
  busy?: boolean;
  error?: string | null;
}) {
  const keyOf = (b: ReviewBox) => b.field ?? b.id;
  const [vals, setVals] = useState<Record<string, string>>({});
  const [conf, setConf] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(boxes.filter((b) => b.kind === "answer" && b.confident).map((b) => [keyOf(b), true])),
  );
  // Left blank on purpose, from a side note's "Leave blank". Grey, like a box
  // that is someone else's: answered by nobody, and not holding up download.
  const [blank, setBlank] = useState<Record<string, boolean>>({});
  // Follow-ups the doctor opened by hand while their parent said otherwise.
  // Closing is worked out from the parent each render, never written into the
  // answer, so a parent flipped back brings the follow-up's answer back too.
  const [reopened, setReopened] = useState<Record<string, boolean>>({});
  const [hover, setHover] = useState<string | null>(null);
  const [hoverSrc, setHoverSrc] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [zoom, setZoom] = useState(100);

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
      if (!(vals[k] ?? b.value)) setEditing(b.id);
      return;
    }
    const c = colourOf(b);
    if (b.toggle && (c === "red" || c === "grey" || c === "green")) {
      const on = valueOf(b) === "";
      setVals((cur) => ({ ...cur, [k]: on ? TICKED : "" }));
      setConf((cur) => ({ ...cur, [k]: on }));
      return;
    }
    if (c === "red" || c === "grey") return setEditing(b.id);
    setConf((cur) => ({ ...cur, [k]: !cur[k] }));
  };
  const commit = (b: ReviewBox) => {
    const v = valueOf(b).trim();
    setConf((cur) => ({ ...cur, [keyOf(b)]: v !== "" }));
    setEditing(null);
  };
  const choose = (b: ReviewBox, value: string | null) => {
    const k = keyOf(b);
    if (value === null) {
      setBlank((cur) => ({ ...cur, [k]: true }));
      return;
    }
    setVals((cur) => ({ ...cur, [k]: value }));
    setConf((cur) => ({ ...cur, [k]: true }));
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

  // Side notes, stacked down the margin so none overlap, each joined to its box.
  const sideNotes: { b: ReviewBox; y: number; cy: number; right: number; colour: Colour }[] = [];
  let floor = 0;
  const noted = new Set<string>();
  boxes
    .filter((b) => {
      // One note per answer, beside its first box.
      if (!b.note || noted.has(keyOf(b))) return false;
      if (colourOf(b) !== "yellow" && colourOf(b) !== "red") return false;
      noted.add(keyOf(b));
      return true;
    })
    .map((b) => {
      const at = place(b);
      return { b, cy: at.y + at.h / 2, right: at.x + at.w, colour: colourOf(b) };
    })
    .sort((a, z) => a.cy - z.cy)
    .forEach((n) => {
      const lines = Math.ceil((n.b.note ?? "").length / 33);
      // Choice buttons wrap at about 30 characters a row.
      const chars = (n.b.choices ?? []).reduce((sum, ch) => sum + ch.label.length + 5, 0);
      const h = 38 + lines * 16 + (n.b.choices ? 8 + 30 * Math.ceil(chars / 30) : 0);
      const y = Math.max(n.cy - 18, floor);
      floor = y + h + 8;
      sideNotes.push({ ...n, y });
    });

  const blocked = counts.yellow > 0 || busy;
  const download = () => {
    if (blocked) return;
    const out: Record<string, string> = {};
    boxes.forEach((b) => {
      if (b.kind !== "sign" && valueOf(b).trim()) out[keyOf(b)] = valueOf(b);
    });
    onDownload(out);
  };

  return (
    <div className="tf fr">
      <div className="fr-scroll">
        <div className="fr-top">
          <header className="tf-header fr-brand">
            <Logo />
            <span>BreezeFill</span>
          </header>
          <ul className="fr-legend" aria-label="What the colours mean">
            <li><i className="fr-key is-green" />Confident</li>
            <li><i className="fr-key is-yellow" />Check</li>
            <li><i className="fr-key is-red" />Empty</li>
            <li><i className="fr-key is-grey" />Usually the patient's</li>
          </ul>
          <p className="fr-help">
            <strong>Click</strong> confirm / undo · <strong>Double-click</strong> edit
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
            <p className="tf-notes-label">Notes</p>
            <div className="fr-notes-text">
              {segments.map((seg, i) =>
                seg.keys.length ? (
                  <mark
                    key={i}
                    className={"fr-src" + (activeSrc && seg.keys.includes(activeSrc) ? " is-on" : "")}
                    onMouseEnter={() => {
                      setHover(null);
                      setHoverSrc(seg.keys[0]);
                    }}
                    onMouseLeave={leave}
                  >
                    {seg.text}
                  </mark>
                ) : (
                  <span key={i}>{seg.text}</span>
                ),
              )}
            </div>
          </aside>

          <div className="fr-form">
            <div className="fr-canvas" style={{ width: W + GUTTER, height: layout.total }}>
              {pages.map((p, i) => (
                <img
                  key={i}
                  className="fr-page"
                  src={p.src}
                  alt={`Page ${i + 1} of the form`}
                  style={{ top: layout.top[i], width: W, height: (p.height * W) / p.width }}
                />
              ))}

              {sideNotes.map(({ b, cy, right, y, colour }) => {
                const by = y + 18;
                const gx = W + 10;
                return (
                  <div key={`l-${b.id}`} aria-hidden="true">
                    <i className={`fr-line is-${colour}`} style={{ left: right, top: cy - 1, width: gx - right, height: 2 }} />
                    <i className={`fr-line is-${colour}`} style={{ left: gx - 1, top: Math.min(cy, by) - 1, width: 2, height: Math.abs(by - cy) + 2 }} />
                    <i className={`fr-line is-${colour}`} style={{ left: gx, top: by - 1, width: 14, height: 2 }} />
                  </div>
                );
              })}

              {boxes.map((b) => {
                const at = place(b);
                const c = colourOf(b);
                const v = valueOf(b);
                const active =
                  hover === b.id ||
                  (!!hovered && keyOf(hovered) === keyOf(b)) ||
                  (!!hoverSrc && srcKeyOf(b) === hoverSrc);
                const ticks = [
                  ...(b.ticks ?? []),
                  ...(b.tickAt && b.tickAt[v] ? [b.tickAt[v]] : []),
                  ...(b.toggle && v ? [[(b.rect[0] + b.rect[2]) / 2, (b.rect[1] + b.rect[3]) / 2] as [number, number]] : []),
                ];
                const chars: [string, number, number][] =
                  b.chars ??
                  (b.comb && v
                    ? [...v.replace(/[^\p{L}\p{N}]/gu, "")].slice(0, b.comb).map((ch, i) => [
                        ch,
                        b.rect[0] + ((b.rect[2] - b.rect[0]) * (i + 0.5)) / b.comb!,
                        (b.rect[1] + b.rect[3]) / 2,
                      ])
                    : []);
                const asText = !!v && !chars.length && !(b.tickAt && b.tickAt[v]) && !b.toggle;
                const style = { left: at.x, top: at.y, width: at.w, height: at.h };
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
                    onClick={() => click(b)}
                    onDoubleClick={() => {
                      if (b.kind === "sign" || b.chars || b.toggle) return;
                      // An answer picked from the form's own options is
                      // changed from its side note, not typed over.
                      if (b.tickAt) return setConf((cur) => ({ ...cur, [keyOf(b)]: false }));
                      setEditing(b.id);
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
                  const at = place(b);
                  return (
                    <input
                      key={b.id}
                      className="fr-edit"
                      aria-label={`Answer for ${b.label}`}
                      placeholder="Type, then Enter"
                      autoFocus
                      value={valueOf(b)}
                      onChange={(e) => setVals((cur) => ({ ...cur, [keyOf(b)]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === "Escape") commit(b);
                      }}
                      onBlur={() => commit(b)}
                      style={{ left: at.x + 3, top: at.y + at.h - 27, width: Math.max(at.w - 6, 140) }}
                    />
                  );
                })}

              {sideNotes.map(({ b, y, colour }) => (
                <div
                  key={`n-${b.id}`}
                  className={`fr-note is-${colour}` + (hover === b.id ? " is-active" : "")}
                  style={{ left: W + 24, top: y, width: NOTE_W }}
                  onMouseEnter={() => {
                    setHoverSrc(null);
                    setHover(b.id);
                  }}
                  onMouseLeave={leave}
                >
                  <p className="fr-note-label">{b.label}</p>
                  <p className="fr-note-text">{b.note}</p>
                  {b.choices && (
                    <div className="fr-choices">
                      {b.choices.map((ch) => (
                        <button
                          key={ch.label}
                          type="button"
                          className={ch.value === null ? "is-blank" : undefined}
                          onClick={() => choose(b, ch.value)}
                        >
                          {ch.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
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
