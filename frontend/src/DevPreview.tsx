/**
 * TEMPORARY — buttons to jump between the claim page's screens without
 * filling anything in. Delete this file and its two call sites
 * (ClaimApp.tsx, PatientForm.tsx) when the redesign is signed off.
 *
 * Shown only on the dev server, and only with ?preview in the URL:
 * http://localhost:5173/app?preview. A production build never renders it.
 */
import type { ClaimResponse } from "./types";

export function isPreview(): boolean {
  return (
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).has("preview")
  );
}

export type PreviewItem = { label: string; onClick: () => void };

export function PreviewBar({ items, top = 72 }: { items: PreviewItem[]; top?: number }) {
  return (
    <div
      data-no-capture
      style={{
        position: "fixed",
        zIndex: 1000,
        right: 8,
        top,
        display: "flex",
        flexWrap: "wrap",
        gap: 4,
        maxWidth: "min(560px, calc(100vw - 16px))",
        justifyContent: "flex-end",
        padding: 6,
        borderRadius: 8,
        background: "rgba(10, 34, 56, 0.85)",
        font: "12px/1.2 ui-monospace, Menlo, monospace",
      }}
    >
      <span style={{ color: "#fbd38d", padding: "4px 6px" }}>preview</span>
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          onClick={item.onClick}
          style={{
            margin: 0,
            padding: "4px 8px",
            border: 0,
            borderRadius: 4,
            background: "#ffffff",
            color: "#0a2238",
            font: "inherit",
            cursor: "pointer",
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** A synthetic claim, so the review screen can be seen without a model call. */
export const SAMPLE_CLAIM: ClaimResponse = {
  form_id: "preview_sample",
  fields: [
    {
      field_id: "patient_name",
      pdf_field_name: "patient_name",
      field_type: "text",
      label: "Patient name",
      help: null,
      value: "Synthetic Patient",
      status: "demographic",
      source: null,
      needs_review: false,
      recheck: null,
      options: [],
    },
    {
      field_id: "patient_dob",
      pdf_field_name: "patient_dob",
      field_type: "date",
      label: "Date of birth",
      help: null,
      value: "03/07/1978",
      status: "demographic",
      source: null,
      needs_review: true,
      recheck: "The day and month could be the wrong way round.",
      options: [],
    },
    {
      field_id: "diagnosis",
      pdf_field_name: "diagnosis",
      field_type: "text",
      label: "Diagnosis",
      help: "Final diagnosis",
      value: "Acute tonsillitis",
      status: "extracted",
      source: "Dx: acute tonsillitis",
      needs_review: false,
      recheck: null,
      options: [],
    },
    {
      field_id: "date_first_consult",
      pdf_field_name: "date_first_consult",
      field_type: "date",
      label: "Date of first consultation",
      help: null,
      value: "14/07/2026",
      status: "inferred",
      source: "first seen mid-July",
      needs_review: true,
      recheck: null,
      options: [],
    },
    {
      field_id: "ward_class",
      pdf_field_name: "ward_class",
      field_type: "text",
      label: "Ward class",
      help: null,
      value: null,
      status: "missing",
      source: null,
      needs_review: true,
      recheck: null,
      options: ["A", "B1", "B2", "C"],
    },
  ],
};
