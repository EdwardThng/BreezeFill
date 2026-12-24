import type { DoctorDetails } from "./api";
import { TICKED, type FormPage, type ReviewBox } from "./FormReview";
import type { ClaimResponse, FormLayout, MappedField } from "./types";

/**
 * The mapped rows, laid onto the form's own boxes for the review page.
 *
 * Two server answers meet here: what each field says (POST /forms/{id}/map-redacted) and where
 * each field is (POST /forms/{id}/layout). Neither knows the other's job, and
 * this is the one place that joins them, so the colour rules live here too:
 *
 *   green   the server settled it (typed details; a quote found in the notes)
 *   yellow  held for a click — a guess, a default, a date that could be swapped
 *   red     nothing to put there
 *   grey    the patient's or employer's box, per the schema — never the model
 *
 * `details` are the doctor's own (name, clinic), from their account. They are
 * put in here, in the browser, and win over the notes in the boxes that ask
 * for them: a note names whoever wrote it, the account names who is signing.
 */
export function claimToReview(
  claim: ClaimResponse,
  layout: FormLayout,
  details: DoctorDetails | null = null,
): { pages: FormPage[]; boxes: ReviewBox[] } {
  const pages = layout.pages.map((p) => ({ src: p.image, width: p.width, height: p.height }));
  const rows = new Map(claim.fields.map((r) => [r.field_id, r]));
  const boxes: ReviewBox[] = [];

  for (const lf of layout.fields) {
    if (Object.prototype.hasOwnProperty.call(claim.already_filled ?? {}, lf.id)) continue;
    const own = lf.signature ? "" : ownValue(lf, details);
    const row = own ? ownRow(rows.get(lf.id), lf, own) : rows.get(lf.id);
    const value = valueText(row);
    const signable = lf.practitioner.includes("signature");
    const doctor = lf.filled_by === "doctor";
    const kind: ReviewBox["kind"] = lf.signature ? "sign" : doctor ? "answer" : "other";
    const options = row?.options ?? [];
    const toggle = !!row && row.field_type === "checkbox" && options.length === 0;
    const tickAt = Object.keys(lf.option_boxes).length
      ? Object.fromEntries(
          Object.entries(lf.option_boxes).map(([opt, b]) => [opt, [b.x + b.w / 2, b.y + b.h / 2] as [number, number]]),
        )
      : undefined;
    const { note, choices } = sideNote(row, lf.hint, value, kind);

    lf.boxes.forEach((b, i) => {
      boxes.push({
        id: i === 0 ? lf.id : `${lf.id}@${i + 1}`,
        field: lf.id,
        page: b.page - 1,
        rect: [b.x, b.y, b.x + b.w, b.y + b.h],
        label: row?.label ?? lf.label,
        kind,
        who: signable || !lf.signature || !doctor ? whoOf(lf.filled_by, lf.signature) : `${lf.label}: by hand`,
        signable,
        value,
        confident: settled(row, value),
        source: row?.source ?? null,
        spans: row?.spans,
        // Every box, not just the first: a fillable PDF's radio group is one
        // box per button, and a box without this prints the answer as text
        // inside its own little circle. The tick lands at the same page spot
        // whichever box draws it.
        tickAt,
        comb: lf.comb ?? undefined,
        toggle,
        pick: options.length > 0,
        wrap: lf.multiline,
        dependsOn: lf.depends_on ?? undefined,
        group: row?.status === "default" && kind === "answer" ? USUAL : undefined,
        note: i === 0 ? note : undefined,
        choices: i === 0 ? choices : undefined,
      });
    });
  }
  return { pages, boxes };
}

/**
 * What the download sends for every field the claim has: the doctor's answer
 * where they gave one, null where they did not. Every field, because the
 * server has no copy to fall back on.
 */
export function reviewToValues(
  claim: ClaimResponse,
  answers: Record<string, string>,
): Record<string, string | boolean | null> {
  const out: Record<string, string | boolean | null> = {};
  for (const row of claim.fields) {
    const v = answers[row.field_id];
    if (row.field_type === "checkbox" && row.options.length === 0) {
      out[row.field_id] = v === TICKED ? true : null;
    } else {
      out[row.field_id] = v && v.trim() ? v : null;
    }
  }
  return out;
}

/** The doctor's saved answer to a box, or "" when it does not ask for one. */
function ownValue(lf: FormLayout["fields"][number], details: DoctorDetails | null): string {
  if (lf.practitioner.includes("sign_date")) return today(lf.label);
  if (!details) return "";
  return lf.practitioner.map((part) => (part === "sign_date" ? "" : details[part])).filter(Boolean).join(", ");
}

/**
 * The day the doctor is filling the form, on their own clock, day first. Two
 * year digits where the form prints DD/MM/YY.
 */
function today(label: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const year = String(now.getFullYear());
  return `${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${/\bYY\b/i.test(label) ? year.slice(2) : year}`;
}

/** The mapped row with the doctor's own answer in place of the notes'. */
function ownRow(
  row: MappedField | undefined,
  lf: FormLayout["fields"][number],
  value: string,
): MappedField | undefined {
  if (!row) return undefined;
  return {
    ...row,
    value,
    status: "demographic",
    source: null,
    sources: [],
    spans: [],
    reasoning: null,
    // Held when the box may not be the doctor's, or wants something the
    // account does not have (a hint: "Include your designation.").
    needs_review: lf.practitioner_by_label || !!lf.hint,
    recheck: lf.practitioner_by_label ? "From your account. Check this box is asking about you." : lf.hint,
  };
}

function valueText(row: MappedField | undefined): string {
  if (!row || row.value === null) return "";
  if (typeof row.value === "boolean") return row.value ? TICKED : "";
  return row.value;
}

function settled(row: MappedField | undefined, value: string): boolean {
  if (!row || !value || row.needs_review) return false;
  return row.status === "demographic" || row.status === "extracted";
}

function whoOf(filledBy: string, signature: boolean): string {
  if (signature) return filledBy === "employer" ? "Employer signs" : filledBy === "patient" ? "Patient signs" : "You sign here";
  return filledBy === "employer" ? "Employer" : "Patient";
}

const LEAVE_BLANK = { label: "Leave blank", value: null };
/** Questions set to their usual answer: one shared note, one "confirm all". */
const USUAL = {
  id: "usual",
  note: "Your notes don't mention these, so each is set to the usual answer. Check them.",
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Both readings of a d/m/y date whose day could be a month, or null. */
function bothReadings(value: string): { label: string; value: string }[] | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(value.trim());
  if (!m) return null;
  const [d, mo, y] = [Number(m[1]), Number(m[2]), m[3]];
  if (d > 12 || mo > 12 || d === mo) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return [
    { label: `${d} ${MONTHS[mo - 1]} ${y}`, value },
    { label: `${mo} ${MONTHS[d - 1]} ${y}`, value: `${pad(mo)}/${pad(d)}/${y}` },
  ];
}

function sideNote(
  row: MappedField | undefined,
  hint: string | null,
  value: string,
  kind: ReviewBox["kind"],
): { note?: string; choices?: ReviewBox["choices"] } {
  if (!row || kind === "sign") return {};
  const options = row.options ?? [];
  const optionChoices = options.length ? [...options.map((o) => ({ label: o, value: o })), LEAVE_BLANK] : undefined;

  if (row.status === "default") {
    return { note: row.recheck ?? undefined, choices: optionChoices };
  }
  if (row.recheck) {
    const dates = bothReadings(value);
    return {
      note: dates ? `${row.recheck} Which did you mean?` : row.recheck,
      choices: dates ? [...dates, LEAVE_BLANK] : optionChoices ?? [LEAVE_BLANK],
    };
  }
  if (row.status === "inferred" && value) {
    return {
      note: row.reasoning ? `Worked out, not copied: ${row.reasoning}` : "Worked out from your notes, not copied. Check it.",
      choices: optionChoices ?? [LEAVE_BLANK],
    };
  }
  if (!value && kind === "answer") {
    if (hint) return { note: hint, choices: optionChoices ?? [LEAVE_BLANK] };
    if (optionChoices) return { note: "Not in your notes. Pick one, or leave it blank.", choices: optionChoices };
    return {};
  }
  if (hint) return { note: hint, choices: [LEAVE_BLANK] };
  // A tick question settled from the notes has nothing to warn about, but its
  // choices are still how it is changed.
  return optionChoices ? { choices: optionChoices } : {};
}
