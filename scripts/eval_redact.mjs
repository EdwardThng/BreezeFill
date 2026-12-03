// The browser half of scripts/whole_form_eval.py.
//
// The extension parses and redacts IN THE TAB, with extension/privacy/parse.js
// and redact.js, and only then posts to /map-redacted. An eval that redacted
// with the Python copy would be measuring a sibling of the product, so this
// loads the shipped browser files themselves — the same way their own vitest
// suites do — and runs them exactly as panel.js's onMap does.
//
// stdin:  [{id, note, patient: {full_name, nric, dob, insurer}}]
// stdout: [{id, record, redacted_text, map}]  or  [{id, error}]
//
// Synthetic cases only. The map is printed because the eval needs it to
// remerge, as the panel does; it never leaves this machine.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PRIVACY = resolve(dirname(fileURLToPath(import.meta.url)), "../extension/privacy");
const PATTERNS = JSON.parse(readFileSync(resolve(PRIVACY, "patterns.json"), "utf8"));

/* eslint-disable no-eval */
(0, eval)(readFileSync(resolve(PRIVACY, "parse.js"), "utf8"));
(0, eval)(readFileSync(resolve(PRIVACY, "redact.js"), "utf8"));
/* eslint-enable no-eval */
const parser = globalThis.breezefillParse;
const redactor = globalThis.breezefillRedact;
parser.usePatterns(PATTERNS);
redactor.usePatterns(PATTERNS);

const cases = JSON.parse(readFileSync(0, "utf8"));

const out = cases.map(({ id, note, patient }) => {
  try {
    // Parse first, then the doctor's corrections win — what the panel's
    // check step amounts to by the time Map is pressed.
    const parsed = parser.parseDemographics(note, patient.full_name);
    const record = {
      full_name: patient.full_name || parsed.full_name || "",
      nric: patient.nric || parsed.nric || "",
      dob: patient.dob || parsed.dob || "",
      phone: parsed.phone || null,
      address: parsed.address || null,
      policy_number: parsed.policy_number || null,
      insurer: patient.insurer || parsed.insurer || "",
      clinical_text: note,
    };
    const redacted = redactor.redact(record, note);
    return { id, record, redacted_text: redacted.redacted_text, map: redacted.redaction_map };
  } catch (error) {
    // Fail closed, as the panel does: a case that cannot be redacted is not
    // sent. The message names a field, never a value.
    return { id, error: String(error && error.message) };
  }
});

process.stdout.write(JSON.stringify(out));
