/**
 * TEMPORARY (with DevPreview.tsx) — the form view on a synthetic AIA claim.
 * Loaded lazily and only on the dev server.
 *
 * The boxes are the REAL ones: the blank form's layout comes from the running
 * backend (POST /forms/aia_group_hs_claim/layout), exactly as a live claim's
 * does. Only the answers are canned, in place of the /map call — so this
 * preview needs the backend up but no API key.
 */
import { useEffect, useState } from "react";
import { getLayout } from "../api";
import { claimToReview } from "../claimToReview";
import FormReview from "../FormReview";
import type { ClaimResponse, FieldStatus, FormLayout, MappedField } from "../types";
import { SAMPLE_NOTES } from "./aiaSample";
import { sampleDoc } from "./sampleDoc";
import type { NoteDoc } from "../NotesPane";

type Canned = {
  value: string | boolean;
  status: FieldStatus;
  quotes?: string[];
  recheck?: string;
  reasoning?: string;
  held?: boolean;
};

const NOT_MENTIONED = "Your notes don't mention this, so it's set to the usual answer. Check it.";
const SWAP = "Check the day and month are the right way round.";

const CANNED: Record<string, Canned> = {
  employee_name: { value: "Lim Wei Ling", status: "demographic" },
  patient_name: { value: "Lim Wei Ling", status: "demographic" },
  employee_dob: { value: "14/02/88", status: "demographic" },
  company_name_p1: { value: "Northwind Logistics Pte Ltd", status: "extracted", quotes: ["Company: Northwind Logistics Pte Ltd"] },
  company_name: { value: "Northwind Logistics Pte Ltd", status: "extracted", quotes: ["Company: Northwind Logistics Pte Ltd"] },
  employee_gender: { value: "Female", status: "extracted", quotes: ["Sex: F"] },
  final_diagnosis_p1: { value: "Acute tonsillitis", status: "extracted", quotes: ["Dx: Acute tonsillitis"] },
  final_diagnosis: { value: "Acute tonsillitis", status: "extracted", quotes: ["Dx: Acute tonsillitis"] },
  icd_code_1: { value: "J03.9", status: "extracted", quotes: ["Acute tonsillitis (J03.9)"] },
  symptoms: {
    value: "Fever, sore throat, productive cough",
    status: "extracted",
    quotes: ["C/o fever, sore throat and productive cough"],
  },
  symptoms_start_date: { value: "04/03/26", status: "extracted", quotes: ["Sx started 04/03/26"], recheck: SWAP, held: true },
  date_of_discovery: { value: "04/03/26", status: "extracted", quotes: ["Sx started 04/03/26"], recheck: SWAP, held: true },
  date_first_treated: { value: "07/03/26", status: "extracted", quotes: ["07/03/26 — Seen at clinic"], recheck: SWAP, held: true },
  first_consult_date: { value: "07/03/26", status: "extracted", quotes: ["07/03/26 — Seen at clinic"], recheck: SWAP, held: true },
  duration_before_consult: {
    value: "3 days",
    status: "inferred",
    quotes: ["Sx started 04/03/26", "07/03/26 — Seen at clinic"],
    reasoning: "symptoms began 04/03 and the first visit was 07/03.",
  },
  cause_of_illness: {
    value: "Throat infection after contact with an unwell colleague",
    status: "inferred",
    quotes: ["after colleague unwell"],
    reasoning: "the notes link the onset to an unwell colleague but don't name a cause outright.",
  },
  treatment_nature_p1: {
    value: "Outpatient: amoxicillin, paracetamol, 2 days MC",
    status: "extracted",
    quotes: ["Amoxicillin 500 mg TDS x 7 days, paracetamol PRN. MC 2 days"],
  },
  treatment_rendered: {
    value: "Amoxicillin 500 mg TDS x 7 days, paracetamol PRN, MC 2 days",
    status: "extracted",
    quotes: ["Amoxicillin 500 mg TDS x 7 days, paracetamol PRN. MC 2 days"],
  },
  prior_symptoms: { value: "No", status: "extracted", quotes: ["No prior similar episodes per pt"] },
  similar_condition: { value: "No", status: "extracted", quotes: ["No prior similar episodes per pt"] },
  prior_treatment: { value: "No", status: "extracted", quotes: ["Not seen elsewhere for this"] },
  still_under_care: {
    value: "No",
    status: "inferred",
    quotes: ["Discharge from follow-up if resolved"],
    reasoning: "the review on 10/03 says to discharge from follow-up once it resolves.",
  },
};

/** Where each quote sits in the notes, as the server would send it. */
function spansOf(quotes: string[]): [number, number][] {
  return quotes.flatMap((q) => {
    const at = SAMPLE_NOTES.indexOf(q);
    return at === -1 ? [] : [[at, at + q.length] as [number, number]];
  });
}

/** A claim shaped like /map's answer, one row per field the layout has. */
function cannedClaim(layout: FormLayout): ClaimResponse {
  const fields: MappedField[] = layout.fields.map((lf) => {
    const options = Object.keys(lf.option_boxes);
    const c = CANNED[lf.id];
    const base: MappedField = {
      field_id: lf.id,
      pdf_field_name: lf.id,
      field_type: options.length ? "checkbox" : "text",
      label: lf.label,
      help: null,
      value: null,
      status: "missing",
      source: null,
      needs_review: true,
      recheck: null,
      options,
    };
    if (c) {
      const quotes = c.quotes ?? [];
      return {
        ...base,
        value: c.value,
        status: c.status,
        source: quotes[0] ?? null,
        sources: quotes,
        spans: spansOf(quotes),
        reasoning: c.reasoning ?? null,
        recheck: c.recheck ?? null,
        needs_review: !!c.held || c.status === "inferred",
      };
    }
    // An unmentioned yes/no question with a usual answer, as /map proposes it.
    if (options.includes("No") && lf.filled_by === "doctor" && DEFAULT_NO.has(lf.id)) {
      return { ...base, value: "No", status: "default", recheck: NOT_MENTIONED };
    }
    return base;
  });
  return { form_id: layout.form_id, fields };
}

const DEFAULT_NO = new Set([
  "other_insurers",
  "same_incision",
  "cosmetic",
  "related_a",
  "related_b",
  "related_c",
  "related_d",
  "related_e",
]);

export default function FormReviewSample({ onDownload }: { onDownload: () => void }) {
  const [layout, setLayout] = useState<FormLayout | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The notes as an uploaded PDF, so the pane shows pages with highlights.
  const [docs, setDocs] = useState<NoteDoc[]>([]);
  useEffect(() => {
    sampleDoc().then((d) => setDocs([d]), () => undefined);
  }, []);
  useEffect(() => {
    getLayout("aia_group_hs_claim").then(setLayout, () =>
      setError("The sample needs the backend running on :8000 (it draws the real form's boxes)."),
    );
  }, []);
  if (error) return <p style={{ padding: 24 }}>{error}</p>;
  if (!layout) return <p style={{ padding: 24 }}>Loading the form…</p>;
  const { pages, boxes } = claimToReview(cannedClaim(layout), layout);
  return <FormReview pages={pages} boxes={boxes} notes={SAMPLE_NOTES} docs={docs} onDownload={onDownload} />;
}
