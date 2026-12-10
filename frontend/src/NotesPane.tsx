import { useEffect, useMemo, useRef, useState } from "react";
import { alignItems, itemRun, locateDocs, segmentRanges } from "./notePages";
import "./notepages.css";

/**
 * The notes beside a question, with every uploaded PDF shown as its own pages
 * rather than as the text read out of it.
 *
 * Only the picture changes. What is sent is still the text, exactly as
 * before, and every highlight is still an offset into it: a page's characters
 * are lined up with that text (notePages.ts) and a highlight is drawn over
 * the characters it covers. Pasted text, a document the doctor edited after
 * it was read, and any document whose pages do not line up are shown as text,
 * so nothing in the notes is ever missing from this pane.
 *
 * The PDF bytes stay in this tab. They are drawn here and sent nowhere.
 */

/** An uploaded document: the file itself, and the text it added to the notes. */
export interface NoteDoc {
  name: string;
  text: string;
  file: File;
}

type Segment = { text: string; keys: string[] };

interface Props {
  notes: string;
  docs: NoteDoc[];
  /** The notes cut by highlight (FormReview's splitNotes). Plain text if absent. */
  segments?: Segment[];
  /** The highlight key lit up now. */
  active?: string | null;
  onEnter?: (key: string) => void;
  onLeave?: () => void;
  /** Class for a stretch of plain text (each screen sets its own type). */
  textClassName: string;
  /** Class for a highlighted stretch of plain text. */
  markClassName?: string;
}

export default function NotesPane({
  notes,
  docs,
  segments,
  active = null,
  onEnter,
  onLeave,
  textClassName,
  markClassName = "",
}: Props) {
  const [asText, setAsText] = useState(false);
  // A whole page in a narrow pane is small print. Zoom widens the pages and
  // the pane scrolls sideways; the highlights scale with them.
  // Kept across screens (name, then DOB), as the doctor last set it.
  const [zoom, setZoomState] = useState(lastZoom);
  const setZoom = (f: (z: number) => number) =>
    setZoomState((z) => {
      lastZoom = f(z);
      return lastZoom;
    });
  // A highlight hovered in the pane is already in view: only a hover on the
  // form should move the pane.
  const fromPane = useRef(false);
  const enter = (key: string) => {
    fromPane.current = true;
    onEnter?.(key);
  };
  // Documents that could not be drawn or lined up, by index: shown as text.
  const [failed, setFailed] = useState<Record<number, boolean>>({});
  const parts = useMemo(() => locateDocs(notes, docs), [notes, docs]);
  const segs = useMemo(() => segments ?? [{ text: notes, keys: [] }], [segments, notes]);
  const ranges = useMemo(() => segmentRanges(segs), [segs]);
  const drawable = canDraw() && parts.some((p) => p.doc !== undefined && !failed[p.doc]);

  // Pages are tall, so the words an answer came from are often out of sight
  // when its box is hovered. Bring them into the pane's view — the pane's
  // own scroll only, never the page's.
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const inPane = fromPane.current;
    fromPane.current = false;
    if (inPane || !active) return;
    const el = root.current?.querySelector<HTMLElement>(".is-on");
    if (!el) return;
    const at = el.getBoundingClientRect();
    const side = el.closest<HTMLElement>(".np-scroll");
    if (side && side.scrollWidth > side.clientWidth) {
      const box = side.getBoundingClientRect();
      if (at.left < box.left || at.right > box.right) {
        side.scrollTo({ left: side.scrollLeft + (at.left - box.left) - 16, behavior: "smooth" });
      }
    }
    const pane = root.current?.parentElement;
    if (!pane || pane.scrollHeight <= pane.clientHeight) return;
    const view = pane.getBoundingClientRect();
    if (at.top >= view.top && at.bottom <= view.bottom) return;
    pane.scrollTo({ top: pane.scrollTop + (at.top - view.top) - pane.clientHeight / 3, behavior: "smooth" });
  }, [active]);

  const text = (from: number, to: number, key: string) => (
    <div className={textClassName} key={key}>
      {clip(segs, from, to).map((s, i) =>
        s.keys.length ? (
          <mark
            key={i}
            className={markClassName + (active && s.keys.includes(active) ? " is-on" : "")}
            onMouseEnter={() => enter(s.keys[0])}
            onMouseLeave={onLeave}
          >
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </div>
  );

  return (
    <div className="np" data-phi ref={root}>
      {drawable && (
        <div className="np-bar">
          <button type="button" className="np-toggle" onClick={() => setAsText((v) => !v)}>
            {asText ? "Show the pages" : "Show as text"}
          </button>
          {!asText && (
            <span className="np-zoom">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={zoom <= ZOOMS[0]}
                onClick={() => setZoom((z) => ZOOMS[Math.max(0, ZOOMS.indexOf(z) - 1)])}
              >
                −
              </button>
              <span>{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                aria-label="Zoom in"
                disabled={zoom >= ZOOMS[ZOOMS.length - 1]}
                onClick={() => setZoom((z) => ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(z) + 1)])}
              >
                +
              </button>
            </span>
          )}
        </div>
      )}
      {asText || !drawable
        ? text(0, notes.length, "all")
        : parts.map((p) =>
            p.doc === undefined || failed[p.doc] ? (
              text(p.from, p.to, `t-${p.from}`)
            ) : (
              <DocPages
                key={`d-${p.doc}-${p.from}`}
                doc={docs[p.doc]}
                ranges={ranges
                  .filter((r) => r.to > p.from && r.from < p.to)
                  .map((r) => ({ from: r.from - p.from, to: r.to - p.from, keys: r.keys }))}
                active={active}
                zoom={zoom}
                onEnter={enter}
                onLeave={onLeave}
                onFail={() => setFailed((cur) => ({ ...cur, [p.doc!]: true }))}
                fallback={text(p.from, p.to, `f-${p.from}`)}
              />
            ),
          )}
    </div>
  );
}

const ZOOMS = [1, 1.5, 2, 2.5];
let lastZoom = 1;
/** Below this a page's body text is too small to read, whatever the pane's
 *  width: 100% is never narrower, and the pane scrolls sideways instead. */
const MIN_PAGE_W = 520;

/** pdf.js needs a real canvas. A test DOM has none, so it shows text. */
function canDraw(): boolean {
  if (typeof window === "undefined" || typeof (window as { DOMMatrix?: unknown }).DOMMatrix === "undefined") {
    return false;
  }
  try {
    return !!document.createElement("canvas").getContext("2d");
  } catch {
    return false;
  }
}

/** The segments that fall in [from, to), cut at its edges. */
function clip(segs: Segment[], from: number, to: number): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  for (const s of segs) {
    const end = at + s.text.length;
    const a = Math.max(at, from);
    const b = Math.min(end, to);
    if (b > a) out.push({ text: s.text.slice(a - at, b - at), keys: s.keys });
    at = end;
  }
  return out;
}

/** One text item, placed in the page's own units (PDF points, top-left origin). */
interface Item {
  str: string;
  left: number;
  top: number;
  width: number;
  height: number;
  font: string;
}

interface Page {
  width: number;
  height: number;
  items: Item[];
  /** Index of this page's first item in the document's item list. */
  first: number;
}

interface Loaded {
  pages: Page[];
  offsets: number[][];
  /** Draws a page; the returned function stops a draw still in progress. */
  draw: (page: number, canvas: HTMLCanvasElement, scale: number) => () => void;
  destroy: () => void;
}

type PdfJs = typeof import("pdfjs-dist");
let pdfjsPromise: Promise<PdfJs> | null = null;

/** pdf.js is a megabyte: loaded the first time a document is shown, never before. */
function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  });
  return pdfjsPromise;
}

async function loadDoc(doc: NoteDoc): Promise<Loaded | null> {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(await doc.file.arrayBuffer()),
    isEvalSupported: false,
  });
  const pdf = await task.promise;
  const pages: Page[] = [];
  const all: { str: string }[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const items: Item[] = [];
    for (const raw of content.items) {
      if (!("str" in raw)) continue;
      const tx = pdfjs.Util.transform(viewport.transform, raw.transform);
      const height = Math.hypot(tx[2], tx[3]);
      items.push({
        str: raw.str,
        left: tx[4],
        top: tx[5] - height,
        width: raw.width,
        height,
        font: content.styles[raw.fontName]?.fontFamily ?? "sans-serif",
      });
    }
    pages.push({ width: viewport.width, height: viewport.height, items, first: all.length });
    all.push(...items);
  }
  const offsets = alignItems(doc.text, all);
  if (!offsets) {
    await task.destroy();
    return null;
  }
  return {
    pages,
    offsets,
    draw: (n, canvas, scale) => {
      // pdf.js refuses two draws on one canvas at once, so a resize
      // mid-draw cancels the first.
      let stopped = false;
      let cancel = () => {
        stopped = true;
      };
      void pdf.getPage(n + 1).then((page) => {
        if (stopped) return;
        const dpr = window.devicePixelRatio || 1;
        const viewport = page.getViewport({ scale: scale * dpr });
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const task = page.render({ canvasContext: ctx, viewport });
        cancel = () => task.cancel();
        task.promise.catch(() => undefined);
      });
      return () => cancel();
    },
    destroy: () => void task.destroy(),
  };
}

/** How far along an item's width its first `i` characters reach, 0..1. */
function fraction(item: Item, i: number, measure: CanvasRenderingContext2D | null): number {
  if (i <= 0) return 0;
  if (i >= item.str.length) return 1;
  if (measure) {
    measure.font = `100px ${item.font}`;
    const whole = measure.measureText(item.str).width;
    if (whole > 0) return measure.measureText(item.str.slice(0, i)).width / whole;
  }
  return i / item.str.length;
}

function DocPages({
  doc,
  ranges,
  active,
  zoom,
  onEnter,
  onLeave,
  onFail,
  fallback,
}: {
  doc: NoteDoc;
  zoom: number;
  ranges: { from: number; to: number; keys: string[] }[];
  active: string | null;
  onEnter?: (key: string) => void;
  onLeave?: () => void;
  onFail: () => void;
  fallback: JSX.Element;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const failRef = useRef(onFail);
  failRef.current = onFail;

  useEffect(() => {
    let live = true;
    let got: Loaded | null = null;
    loadDoc(doc)
      .then((l) => {
        if (!live) return l?.destroy();
        if (!l) return failRef.current();
        got = l;
        setLoaded(l);
      })
      .catch(() => live && failRef.current());
    return () => {
      live = false;
      got?.destroy();
    };
  }, [doc]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Highlight rectangles, per page, in page units.
  const marks = useMemo(() => {
    if (!loaded) return [];
    const measure = document.createElement("canvas").getContext("2d");
    return loaded.pages.map((page) => {
      const out: { key: string; keys: string[]; x: number; y: number; w: number; h: number }[] = [];
      page.items.forEach((item, i) => {
        const offsets = loaded.offsets[page.first + i];
        ranges.forEach((r, ri) => {
          const run = itemRun(offsets, r.from, r.to);
          if (!run) return;
          const a = fraction(item, run[0], measure);
          const b = fraction(item, run[1], measure);
          out.push({
            key: `${i}-${ri}`,
            keys: r.keys,
            x: item.left + item.width * a,
            y: item.top,
            w: item.width * (b - a),
            h: item.height,
          });
        });
      });
      return out;
    });
  }, [loaded, ranges]);

  return (
    <div className="np-doc" ref={box}>
      <div className="np-scroll">
      {!loaded ? (
        <div className="np-loading">{fallback}</div>
      ) : (
        width > 0 &&
        loaded.pages.map((page, n) => {
          const w = Math.max(width, MIN_PAGE_W) * zoom;
          const s = w / page.width;
          return (
            <div key={n} className="np-page" style={{ width: w, height: page.height * s }}>
              <PageCanvas loaded={loaded} n={n} scale={s} />
              {marks[n].map((m) => (
                <mark
                  key={m.key}
                  className={"np-hl" + (active && m.keys.includes(active) ? " is-on" : "")}
                  style={{ left: m.x * s - 2, top: m.y * s - 2, width: m.w * s + 4, height: m.h * s + 4 }}
                  onMouseEnter={() => onEnter?.(m.keys[0])}
                  onMouseLeave={onLeave}
                />
              ))}
            </div>
          );
        })
      )}
      </div>
      {/* The pages are pictures; a screen reader gets the words. */}
      {loaded && <div className="np-sr">{doc.text}</div>}
      {loaded && (
        <p className="np-caption">
          {doc.name} · {loaded.pages.length === 1 ? "1 page" : `${loaded.pages.length} pages`}
        </p>
      )}
    </div>
  );
}

function PageCanvas({ loaded, n, scale }: { loaded: Loaded; n: number; scale: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    return loaded.draw(n, ref.current, scale);
  }, [loaded, n, scale]);
  return <canvas ref={ref} className="np-canvas" aria-hidden="true" />;
}
