/**
 * Where the name and date of birth the doctor is typing sit in the notes, so
 * the notes beside those two questions can light them up.
 *
 * Display only. Nothing here fills a field, offers a candidate or decides
 * anything: it finds what the doctor has ALREADY typed, which is also exactly
 * what redaction will take out of the notes. Before anything is typed it
 * points at the label ("Patient:", "DOB:") rather than at a value, because
 * picking the value out of a note is the guess the product refuses to make.
 */

type Span = [number, number];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function all(text: string, re: RegExp): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(re)) out.push([m.index!, m.index! + m[0].length]);
  return out;
}

const NAME_LABEL = /\b(?:patient(?:'s)?\s+name|patient|name)\s*:/gi;
const DOB_LABEL = /\bd\.?\s?o\.?\s?b\b\.?:?|\bdate of birth\b\s*:?|\bbirth\s?date\b\s*:?/gi;

const MONTHS = [
  ["jan", "january"],
  ["feb", "february"],
  ["mar", "march"],
  ["apr", "april"],
  ["may"],
  ["jun", "june"],
  ["jul", "july"],
  ["aug", "august"],
  ["sep", "sept", "september"],
  ["oct", "october"],
  ["nov", "november"],
  ["dec", "december"],
];

/** Every place the typed name is written; the name's label if none. */
export function nameSpans(notes: string, name: string): Span[] {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.join("").length >= 2) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${words.map(escape).join("\\s+")}(?![\\p{L}\\p{N}])`, "giu");
    const found = all(notes, re);
    if (found.length) return found;
  }
  return all(notes, NAME_LABEL);
}

/** Every place the typed date of birth (yyyy-mm-dd) is written; the labels if none. */
export function dobSpans(notes: string, dob: string): Span[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
  if (m) {
    const [yyyy, mm, dd] = [m[1], Number(m[2]), Number(m[3])];
    const year = `(?:${yyyy}|'?${yyyy.slice(2)})`;
    const sep = "[\\/\\-. ]";
    const digits = `(?<!\\d)0?${dd}${sep}0?${mm}${sep}${year}(?!\\d)`;
    const month = MONTHS[mm - 1].join("|");
    const words = `(?<!\\d)0?${dd}(?:st|nd|rd|th)?\\s+(?:${month})\\.?,?\\s+${year}(?!\\d)`;
    const found = all(notes, new RegExp(`${digits}|${words}`, "gi"));
    if (found.length) return found;
  }
  return all(notes, DOB_LABEL);
}

/** The notes cut into segments, the found spans carrying `key`. */
export function markSpans(notes: string, spans: Span[], key: string): { text: string; keys: string[] }[] {
  const out: { text: string; keys: string[] }[] = [];
  let at = 0;
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (a < at) continue;
    if (a > at) out.push({ text: notes.slice(at, a), keys: [] });
    out.push({ text: notes.slice(a, b), keys: [key] });
    at = b;
  }
  if (at < notes.length) out.push({ text: notes.slice(at), keys: [] });
  return out;
}
