import type { NoteDoc } from "../NotesPane";
import { SAMPLE_NOTES } from "./aiaSample";
import sampleUrl from "./sample_note.pdf?url";

/**
 * TEMPORARY (DevPreview.tsx): the sample notes as an uploaded PDF, so the
 * preview shows the notes pane drawing pages. The PDF is synthetic and holds
 * exactly SAMPLE_NOTES, so its pages line up with the notes.
 */
export async function sampleDoc(): Promise<NoteDoc> {
  const blob = await (await fetch(sampleUrl)).blob();
  const name = "Synthetic preview note.pdf";
  return { name, text: SAMPLE_NOTES, file: new File([blob], name, { type: "application/pdf" }) };
}
