/**
 * Lining an uploaded note's own pages up with the text that is sent.
 *
 * The text the model reads is the server's extraction (note_intake.py), and
 * every highlight on the review screen is an offset into it. The pages are
 * drawn by pdf.js, which reads the same characters in the same order but puts
 * its own whitespace between them. So the two are matched on visible
 * characters only, and if those disagree anywhere the document is shown as
 * text instead: a highlight drawn over the wrong words is worse than none.
 *
 * Pure functions, so the rules can be tested without a PDF or a canvas.
 */

const isSpace = (ch: string) => /\s/.test(ch);

/**
 * For each item, for each character of its `str`, the offset in `text` that
 * character is, or -1 for whitespace. Null when the visible characters of the
 * items, in order, are not exactly the visible characters of `text`.
 */
export function alignItems(text: string, items: { str: string }[]): number[][] | null {
  let at = 0;
  const skip = () => {
    while (at < text.length && isSpace(text[at])) at++;
  };
  const out: number[][] = [];
  for (const item of items) {
    const row: number[] = [];
    // By UTF-16 unit, as the server's spans and JS string indexes both are.
    for (let k = 0; k < item.str.length; k++) {
      const ch = item.str[k];
      if (isSpace(ch)) {
        row.push(-1);
        continue;
      }
      skip();
      if (text[at] !== ch) return null;
      row.push(at++);
    }
    out.push(row);
  }
  skip();
  return at === text.length ? out : null;
}

/**
 * Where each document sits in the notes. A document is shown as its pages
 * only while its text is in the notes exactly as it was read; one the doctor
 * edited is text again, because its pages no longer say what is sent. The
 * parts cover the whole of the notes, in order, so nothing is left out.
 */
export function locateDocs(
  notes: string,
  docs: { text: string }[],
): { from: number; to: number; doc?: number }[] {
  const found: { from: number; to: number; doc: number }[] = [];
  let cursor = 0;
  docs.forEach((d, i) => {
    if (!d.text) return;
    const at = notes.indexOf(d.text, cursor);
    if (at === -1) return;
    found.push({ from: at, to: at + d.text.length, doc: i });
    cursor = at + d.text.length;
  });
  const parts: { from: number; to: number; doc?: number }[] = [];
  let at = 0;
  for (const f of found) {
    if (f.from > at) parts.push({ from: at, to: f.from });
    parts.push(f);
    at = f.to;
  }
  if (at < notes.length) parts.push({ from: at, to: notes.length });
  return parts;
}

/**
 * The run of an item's characters a highlight [from, to) owns, as
 * [start, end) indexes into the item's `str`, or null if it owns none.
 * A highlight is one stretch of the text, and an item's characters are in
 * text order, so the run is always contiguous.
 */
export function itemRun(offsets: number[], from: number, to: number): [number, number] | null {
  let start = -1;
  let end = -1;
  offsets.forEach((o, i) => {
    if (o < from || o >= to) return;
    if (start === -1) start = i;
    end = i + 1;
  });
  return start === -1 ? null : [start, end];
}

/** The highlighted segments of `splitNotes`, with their place in the notes. */
export function segmentRanges(
  segments: { text: string; keys: string[] }[],
): { from: number; to: number; keys: string[] }[] {
  const out: { from: number; to: number; keys: string[] }[] = [];
  let at = 0;
  for (const s of segments) {
    if (s.keys.length) out.push({ from: at, to: at + s.text.length, keys: s.keys });
    at += s.text.length;
  }
  return out;
}
