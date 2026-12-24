import type { DoctorDetails } from "./api";

/**
 * "default": the notes never mention this yes/no question, and the value is
 * the form's usual answer ("No"). Always held for a click.
 */
export type FieldStatus = "extracted" | "inferred" | "missing" | "demographic" | "default";
export type FieldType = "text" | "date" | "checkbox";

export interface MappedField {
  fill_from?: string | null;
  field_id: string;
  pdf_field_name: string;
  field_type: FieldType;
  /** Plain wording for the doctor, e.g. "Date of first consultation". */
  label: string;
  /** The question the insurer's form actually asks. */
  help: string | null;
  value: string | boolean | null;
  status: FieldStatus;
  source: string | null;
  /** Every quote this value rests on, each found in the note that was sent. */
  sources?: string[];
  /**
   * Where those quotes sit in the note that was sent, as [start, end) string
   * indexes — highlight these characters, don't search for the text again.
   */
  spans?: [number, number][];
  /** Only for an inferred value: why it follows from its quote. */
  reasoning?: string | null;
  needs_review: boolean;
  /**
   * Why this answer is held for checking when its status alone would not hold
   * it — today, only that a date's day and month could be the wrong way round.
   *
   * Null on every other row. When it is set, show this instead of the status
   * note: a row reading "Copied from what you wrote" above a Confirm box tells
   * the doctor there is nothing to check, which is the opposite of true.
   */
  recheck: string | null;
  /**
   * The answers this field accepts, verbatim as the form words them. Empty for
   * free text.
   *
   * Rendered as a dropdown, and checked BEFORE `field_type`: a checkbox
   * question that declares options is answered with one of them rather than
   * with true/false, so a tick box cannot represent its answer.
   */
  options: string[];
}

/**
 * What POST /map returns: the rows, and which form they are for.
 *
 * There is deliberately no claim id. The server keeps nothing between the
 * mapping call and the fill, so there would be nothing for an id to refer to —
 * and a field declared here that the server does not send is worse than no
 * field at all, because the compiler would promise it is a string.
 */
export interface ClaimResponse {
  fill_mode?: "acroform" | "overlay";
  placements?: Record<string, {box: LayoutBox | null; option_boxes: Record<string, LayoutBox>; option_states?: Record<string, string>; comb: number | null}>;
  form_id: string;
  already_filled?: Record<string, string>;
  fields: MappedField[];
}

export interface FormFieldInfo {
  id: string;
  type: FieldType;
  source: string;
  label: string;
  description: string | null;
}

export interface FormInfo {
  form_id: string;
  display_name: string;
  insurer: string;
  fields: FormFieldInfo[];
}

export interface PatientInput {
  full_name: string;
  nric?: string | null; // not asked for on the PDF page; see TODO.md
  dob: string; // ISO yyyy-mm-dd from <input type="date">
  phone?: string | null;
  address?: string | null;
  policy_number?: string | null;
  insurer: string;
  clinical_text: string;
}

/**
 * What POST /forms/upload returns for a blank form the bank had never seen.
 *
 * `known` says the schema came straight out of the bank rather than being
 * derived — the same form, sent in by somebody else before. It is surfaced
 * because it is the difference between a form that has been used and one being
 * read for the first time, and the doctor should be told which they have.
 */
export interface UploadedForm {
  form_id: string;
  display_name: string;
  known: boolean;
  fields: UploadedFormField[];
  /**
   * "acroform" when the PDF stated where its own boxes are, "overlay" when the
   * form was a scan and a model had to work them out from a picture of the
   * page. Only the second needs its geometry checked before anything is
   * filled, which is what the proof sheet is for.
   */
  fill_mode: "acroform" | "overlay";
  /** Who issued the form, when it says; names the filled PDF. */
  insurer?: string | null;
  /**
   * The whole schema, for this browser to hold and hand back.
   *
   * Opaque — nothing here reads it — but it is what makes the map and the fill
   * work without the server having remembered anything between requests. Null
   * for a form this repo already describes, which every deployment has.
   *
   * Holding it is not an optimisation. A doctor whose form was derived and
   * then not banked (no store provisioned, a Blob outage, an eviction) used to
   * get `unknown form_id` after typing the whole claim in.
   */
  schema: unknown | null;
}

export interface UploadedFormField {
  id: string;
  label: string;
  description: string | null;
  type: FieldType;
  options: string[];
  /** "llm", or "demographics.<attr>" for a box answered from what was typed. */
  source: string;
}

/** A box on a page, in points from the page's top-left corner. */
export interface LayoutBox {
  size?: number | null;
  page: number; // 1-based
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * What POST /forms/{id}/layout returns: the blank form as images, and every
 * field's boxes on it. No patient data, no model — the same for every claim.
 */
export interface FormLayout {
  form_id: string;
  pages: { page: number; width: number; height: number; image: string }[];
  fields: {
    id: string;
    label: string;
    boxes: LayoutBox[];
    /** Where each option's own printed tick box is, by option. */
    option_boxes: Record<string, LayoutBox>;
    /** Anything but "doctor" is greyed out, and was never sent to the model. */
    filled_by: "doctor" | "patient" | "employer";
    signature: boolean;
    /** The doctor's own saved details this box asks for; ["signature"] to sign,
     *  ["sign_date"] for the date beside the signature. */
    practitioner: (keyof DoctorDetails | "sign_date")[];
    /** That was read off an uploaded form's label, so it is held for a click. */
    practitioner_by_label: boolean;
    /** How many printed character squares the box is divided into. */
    comb: number | null;
    multiline: boolean;
    hint: string | null;
    /** A follow-up: open only while `field` is answered `equals` (true = ticked). */
    depends_on: { field: string; equals: string | boolean } | null;
  }[];
}
