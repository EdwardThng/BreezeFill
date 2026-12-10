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
  /** Side note, shown in the margin while the box is not green. */
  note?: string;
  /** One-click alternatives, e.g. a date read either way round. */
  choices?: { label: string; value: string }[];
  /** The tag on a grey or signature box. */
  who?: string;
}

type Colour = "green" | "yellow" | "red" | "grey" | "sign";

const NOTE_W = 226;
const GUTTER = 250;

export default function FormReview({
  pages,
  boxes,
  notes,
  onDownload,
}: {
  pages: FormPage[];
  boxes: ReviewBox[];
  notes: string;
  onDownload: (values: Record<string, string>) => void;
}) {
  const [vals, setVals] = useState<Record<string, string>>({});
  const [conf, setConf] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(boxes.filter((b) => b.kind === "answer" && b.confident).map((b) => [b.id, true])),
  );
  const [hover, setHover] = useState<string | null>(null);
  const [hoverSrc, setHoverSrc] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [zoom, setZoom] = useState(100);

  const valueOf = (b: ReviewBox) => vals[b.id] ?? b.value ?? "";
  const colourOf = (b: ReviewBox): Colour => {
    if (b.kind === "sign") return "sign";
    const has = !!b.ticks?.length || valueOf(b).trim() !== "";
    if (!has) return b.kind === "other" ? "grey" : "red";
    return conf[b.id] ? "green" : "yellow";
  };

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

  const counts = { yellow: 0 };
  boxes.forEach((b) => {
    if (colourOf(b) === "yellow") counts.yellow++;
  });

  const click = (b: ReviewBox) => {
    if (editing || b.kind === "sign") return;
    const c = colourOf(b);
    if (c === "red" || c === "grey") return setEditing(b.id);
    setConf((cur) => ({ ...cur, [b.id]: !cur[b.id] }));
  };
  const commit = (b: ReviewBox) => {
    const v = valueOf(b).trim();
    setConf((cur) => ({ ...cur, [b.id]: v !== "" }));
    setEditing(null);
  };
  const leave = () => {
    setHover(null);
    setHoverSrc(null);
  };

  const hovered = boxes.find((b) => b.id === hover);
  const activeSrc = hoverSrc ?? hovered?.source ?? null;
  const segments = useMemo(() => splitNotes(notes, boxes), [notes, boxes]);

  // Side notes, stacked down the margin so none overlap, each joined to its box.
  const sideNotes: { b: ReviewBox; y: number; cy: number; right: number; colour: Colour }[] = [];
  let floor = 0;
  boxes
    .filter((b) => b.note && (colourOf(b) === "yellow" || colourOf(b) === "red"))
    .map((b) => {
      const at = place(b);
      return { b, cy: at.y + at.h / 2, right: at.x + at.w, colour: colourOf(b) };
    })
    .sort((a, z) => a.cy - z.cy)
    .forEach((n) => {
      const lines = Math.ceil((n.b.note ?? "").length / 33);
      const h = 38 + lines * 16 + (n.b.choices ? 36 : 0);
      const y = Math.max(n.cy - 18, floor);
      floor = y + h + 8;
      sideNotes.push({ ...n, y });
    });

  const blocked = counts.yellow > 0;
  const download = () => {
    if (blocked) return;
    const out: Record<string, string> = {};
    boxes.forEach((b) => {
      if (b.kind !== "sign" && valueOf(b).trim()) out[b.id] = valueOf(b);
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
            {blocked ? `Download · ${counts.yellow} to check` : "Download"}
          </button>
        </div>

        <div className="fr-body">
          <aside className="fr-notes" aria-label="The notes">
            <p className="tf-notes-label">Notes</p>
            <div className="fr-notes-text">
              {segments.map((seg, i) =>
                seg.source ? (
                  <mark
                    key={i}
                    className={"fr-src" + (seg.source === activeSrc ? " is-on" : "")}
                    onMouseEnter={() => {
                      setHover(null);
                      setHoverSrc(seg.source);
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
                const active = hover === b.id || (!!hoverSrc && b.source === hoverSrc);
                const style = { left: at.x, top: at.y, width: at.w, height: at.h };
                if (c === "sign") {
                  return (
                    <div key={b.id} className="fr-box is-sign" style={style}>
                      <span className="fr-who">{b.who ?? b.label}</span>
                    </div>
                  );
                }
                const tip =
                  c === "grey" ? "Usually the patient's · click to fill it in"
                  : c === "red" ? "Click to type an answer"
                  : c === "green" ? "Confirmed · click to undo"
                  : "Click to confirm · double-click to edit";
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`fr-box is-${c}` + (active ? " is-active" : "")}
                    style={{ ...style, fontSize: fs, lineHeight: `${fs + 3}px` }}
                    aria-label={`${b.label}: ${v || (b.ticks ? "ticked" : "empty")}. ${tip}`}
                    aria-pressed={c === "green"}
                    onClick={() => click(b)}
                    onDoubleClick={() => {
                      if (b.kind !== "sign" && !b.chars) setEditing(b.id);
                    }}
                    onMouseEnter={() => {
                      setHoverSrc(null);
                      setHover(b.id);
                    }}
                    onMouseLeave={leave}
                  >
                    {v && !b.chars && (
                      <span
                        className={"fr-answer" + (b.wrap ? " is-wrap" : "")}
                        style={{ top: ((b.answerY ?? b.rect[1] + 22) - b.rect[1]) * at.s }}
                      >
                        {v}
                      </span>
                    )}
                    {b.ticks?.map(([tx, ty], i) => (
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
                    {b.chars?.map(([ch, cx, cy], i) => (
                      <span
                        key={i}
                        className="fr-char"
                        style={{ left: (cx - b.rect[0]) * at.s - 12, top: (cy - b.rect[1]) * at.s - fs * 0.7, fontSize: fs + 2 }}
                      >
                        {ch}
                      </span>
                    ))}
                    {c === "grey" ? (
                      <span className="fr-who">{b.who}</span>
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
                      onChange={(e) => setVals((cur) => ({ ...cur, [b.id]: e.target.value }))}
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
                          onClick={() => {
                            setVals((cur) => ({ ...cur, [b.id]: ch.value }));
                            setConf((cur) => ({ ...cur, [b.id]: true }));
                          }}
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
 * The notes, cut so every quoted source is its own segment. A source is found
 * by exact (case-insensitive) match; one the notes do not contain is simply
 * not highlighted, which is the honest outcome — a fuzzy match would light up
 * words the answer did not come from.
 */
export function splitNotes(notes: string, boxes: ReviewBox[]) {
  const sources = [...new Set(boxes.map((b) => b.source).filter((s): s is string => !!s))]
    .sort((a, z) => z.length - a.length);
  const owner: (string | null)[] = new Array(notes.length).fill(null);
  const lower = notes.toLowerCase();
  for (const src of sources) {
    const needle = src.toLowerCase();
    let at = lower.indexOf(needle);
    while (at !== -1) {
      for (let i = at; i < at + needle.length; i++) if (owner[i] === null) owner[i] = src;
      at = lower.indexOf(needle, at + needle.length);
    }
  }
  const out: { text: string; source: string | null }[] = [];
  for (let i = 0; i < notes.length; i++) {
    const last = out[out.length - 1];
    if (last && last.source === owner[i]) last.text += notes[i];
    else out.push({ text: notes[i], source: owner[i] });
  }
  return out;
}
