import type { NoteDoc } from "../NotesPane";
import { SAMPLE_NOTES } from "./aiaSample";
import consultUrl from "./sample_consultation_07-03-26.pdf?url";
import detailsUrl from "./sample_patient_details.pdf?url";
import reviewUrl from "./sample_review_10-03-26.pdf?url";

/**
 * TEMPORARY (DevPreview.tsx): the sample notes as three uploaded PDFs, so the
 * preview shows the notes pane drawing several documents. Each synthetic PDF
 * holds exactly its share of SAMPLE_NOTES, and the three joined by a blank
 * line are SAMPLE_NOTES — how uploads are joined — so the pages line up.
 */
export async function sampleDocs(): Promise<NoteDoc[]> {
  const blocks = SAMPLE_NOTES.split("\n\n");
  const texts = [blocks.slice(0, 1), blocks.slice(1, 5), blocks.slice(5)].map((b) => b.join("\n\n"));
  const files: [string, string][] = [
    ["Patient details.pdf", detailsUrl],
    ["Consultation 07-03-26.pdf", consultUrl],
    ["Review 10-03-26.pdf", reviewUrl],
  ];
  return Promise.all(
    files.map(async ([name, url], i) => {
      const blob = await (await fetch(url)).blob();
      return { name, text: texts[i], file: new File([blob], name, { type: "application/pdf" }) };
    }),
  );
}
