import "../../extension/privacy/parse.js";
import "../../extension/privacy/redact.js";
import patterns from "../../extension/privacy/patterns.json";
import { dobSpans } from "./noteFind";
import type { ClaimResponse } from "./types";

type Identity = { full_name: string; dob: string; nric: string };
const shared = globalThis as typeof globalThis & {
  breezefillParse: {
    parseDate(value: string): string | null;
    usePatterns(spec: typeof patterns): void;
    parseDemographics(text: string): Identity & {sources: Record<string, string>};
  };
  breezefillRedact: { nameRegexes(name: string): {source: string; caseSensitive: boolean}[] };
};
shared.breezefillParse.usePatterns(patterns);
const correction = "Check the notes. Put one patient’s Name, DOB and NRIC on separate labelled lines, and correct conflicting details.";
const labels = /\b(patient(?:['’]s)?\s*name|full\s*name|name|patient|pt\s*name|pt|date\s*of\s*birth|birth\s*date|d\.?o\.?b\.?|born|nric\s*\/\s*fin|nric(?:\s*no\.?)?|fin|ic(?:\s*no\.?)?|id\s*no\.?|identity\s*card)\s*[:–-]/gi;

export function readIdentity(note: string): Identity {
  const result: Identity = { full_name: "", dob: "", nric: "" };
  function record(key: keyof Identity, value: string | null) {
    if (!value || (result[key] && result[key].toLowerCase() !== value.toLowerCase())) {
      throw new Error(correction);
    }
    result[key] = value;
  }
  for (const original of note.split(/[\r\n]/)) {
    // Clinic exports also put a single patient's details in a middle-dot header.
    const compound = /^\s*(?:patient|pt)\s*:/i.test(original) && original.includes("·");
    if (compound) {
      const [, id, birth, ...tail] = original.split("·").map(part => part.trim());
      if (!/^[STFGM]\s*\d{7}\s*[A-Z]$/i.test(id) || !shared.breezefillParse.parseDate(birth ?? "") ||
          tail.some(part => part && !/^(?:\+65[ -]?)?[689]\d{3}[ -]?\d{4}$/.test(part))) throw new Error(correction);
      const parsed = shared.breezefillParse.parseDemographics(original);
      for (const key of ["full_name", "dob", "nric"] as const) record(key, parsed[key]);
    }
    // Normalise labels only for parsing. Offsets always refer to the untouched note.
    const line = /^\s*(?:NRIC|DOB)\b/i.test(original) ? original.replace(/\b(NRIC|DOB)(?=[ \t]+(?:[STFGM][ -]*\d|\d))/gi, "$1:") : original;
    const matches = [...line.matchAll(labels)];
    for (const [i, match] of matches.entries()) {
      const label = match[1].toLowerCase();
      let raw = line.slice(match.index! + match[0].length, matches[i + 1]?.index).trim();
      if (compound) {
        raw = raw.split("·")[0].trim();
      } else if (matches[i + 1]) {
        raw = raw.replace(/[|·;,]$/, "").trim();
      }
      let key: keyof Identity;
      let value: string;
      if (/dob|birth|born|^d\./.test(label)) {
        key = "dob";
        value = shared.breezefillParse.parseDate(raw) ?? "";
      } else if (/nric|fin|^ic|^id/.test(label)) {
        key = "nric";
        value = raw.replace(/[\s-]/g, "").toUpperCase();
        if (!/^[STFGM]\d{7}[A-Z]$/.test(value)) throw new Error(correction);
      } else {
        key = "full_name";
        value = raw.replace(/\s+/g, " ");
        if (/\b(and|or)\b/i.test(value) || !/^[\p{L}]+(?:[ ’'-][\p{L}]+|\/(?:o)\b)*$/u.test(value)) throw new Error(correction);
      }
      record(key, value);
    }
  }
  if (Object.values(result).some(v => !v)) throw new Error(correction);
  return result;
}

export function prepareNote(note: string) {
  const identity = readIdentity(note);
  if (/\[[A-Z][A-Z_0-9]*\]/i.test(note)) throw new Error(correction);
  type Match = { from: number; to: number; kind: string };
  const matches: Match[] = [];
  // Keep a shared surname in an institution name. A full patient name still
  // takes precedence if it appears inside that same span.
  const institutions = patterns.shields.flatMap(rule =>
    [...note.matchAll(new RegExp(rule.regex, rule.ignore_case ? "gi" : "g"))]
      .map(match => ({ from: match.index!, to: match.index! + match[0].length }))
  );
  function collect(regex: RegExp, kind: string, shieldParts = false) {
    for (const match of note.matchAll(regex)) {
      const from = match.index!;
      const to = from + match[0].length;
      if (shieldParts && institutions.some(span => span.from <= from && to <= span.to)) continue;
      matches.push({ from, to, kind });
    }
  }
  const nameWords = identity.full_name.split(" ");
  const rules = shared.breezefillRedact.nameRegexes(identity.full_name);
  for (const [index, rule] of rules.entries()) {
    collect(new RegExp(rule.source, rule.caseSensitive ? "g" : "gi"), "PATIENT", nameWords.length > 1 && index >= 2);
  }
  // Match punctuation and line breaks between name parts, including a
  // surname-first spelling. Unicode boundaries also cover non-Latin names.
  const words = nameWords.map(word => word.replace(/['’]/g, "['’]"));
  const orders = [words, [...words.slice(1), words[0]]];
  for (const order of orders) {
    collect(new RegExp(`(?<![\\p{L}\\p{N}])${order.join("[\\s,]+")}(?![\\p{L}\\p{N}])`, "giu"), "PATIENT");
  }
  collect(new RegExp(identity.nric.split("").join("[\\s-]*"), "gi"), "NRIC");
  for (const [from, to] of dobSpans(note, identity.dob)) {
    if (/^\d/.test(note.slice(from, to))) matches.push({from, to, kind: "DOB"});
  }
  const [year, month, day] = identity.dob.split("-").map(Number);
  const monthName = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
  const writtenMonth = `(?:${monthName}|${monthName.slice(0,3)}\\.?)`;
  collect(new RegExp(`\\b${writtenMonth}\\s+0?${day}(?:st|nd|rd|th)?[,]?\\s+${year}\\b`, "gi"), "DOB");
  collect(new RegExp(`\\b${year}[-/.]0?${month}[-/.]0?${day}\\b`, "g"), "DOB");
  for (const rule of patterns.patterns) collect(new RegExp(rule.regex, rule.ignore_case ? "gi" : "g"), rule.token);

  const originals = new Map<string, string>();
  const replacements: {start: number; end: number; from: number; to: number}[] = [];
  let end = 0, text = "";
  for (const {from, to, kind} of matches.sort((a,b) => a.from-b.from || b.to-a.to)) {
    if (from < end) {
      if (to > end) throw new Error(correction);
      continue;
    }
    const token = `[${kind}_${originals.size + 1}]`;
    originals.set(token, note.slice(from,to));
    text += note.slice(end, from);
    replacements.push({ start: text.length, end: text.length + token.length, from, to });
    text += token;
    end = to;
  }
  text += note.slice(end);
  const restore = (s: string) => s.replace(/\[[A-Z][A-Z_0-9]*\]/g, t => originals.get(t) ?? t);
  // Verify every labelled value was consumed in full, including repeated headers.
  for (const line of text.split(/[\r\n|;·]/)) {
    const found = [...line.matchAll(labels)];
    found.forEach((m,i) => {
      if (!/^\[(?:DOB|NRIC|PATIENT)_\d+\]$/.test(line.slice(m.index!+m[0].length,found[i+1]?.index).trim())) throw new Error(correction);
    });
  }
  function originalOffset(at: number, right: boolean) {
    let delta = 0;
    for (const change of replacements) {
      if (at <= change.start) break;
      if (at < change.end) return right ? change.to : change.from;
      delta = change.to - change.end;
    }
    return at + delta;
  }
  function restoreClaim(claim: ClaimResponse) {
    for (const row of claim.fields) {
      if (row.fill_from && Object.prototype.hasOwnProperty.call(identity, row.fill_from)) {
        row.value = identity[row.fill_from as keyof Identity];
        if (row.fill_from === "dob") {
          const [y,m,d] = identity.dob.split("-");
          row.value = [d,m,/DD\/MM\/YY(?!Y)/i.test(row.help ?? "") ? y.slice(2) : y].join("/");
        }
        row.status = "demographic";
        row.needs_review = false;
      } else if (typeof row.value === "string") {
        row.value = restore(row.value);
        if (/\[[A-Z][A-Z0-9_]*\]/.test(row.value)) {
          row.value = null;
          row.status = "missing";
          row.needs_review = true;
        }
      }
      if (row.source) row.source = restore(row.source);
      if (row.reasoning) row.reasoning = restore(row.reasoning);
      row.sources = row.sources?.map(restore);
      row.spans = row.spans?.map(([a,b]) => [originalOffset(a, false), originalOffset(b, true)]);
    }
    return claim;
  }
  return { text, identity, restoreClaim };
}
