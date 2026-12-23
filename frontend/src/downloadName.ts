/**
 * The filled PDF's file name: "<insurer>_<patient>.pdf" (owner, 2026-12-23),
 * e.g. "AIA_Goh Tek Nooi.pdf".
 *
 * Built here, in the browser, from what the doctor typed: the patient's name
 * never goes to the server for this. Characters a file system refuses are
 * dropped, and a form that names no insurer is called "Form".
 */
export function downloadName(insurer: string | null | undefined, patient: string): string {
  const clean = (s: string) =>
    s
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const who = clean(insurer ?? "") || "Form";
  const name = clean(patient);
  return name ? `${who}_${name}.pdf` : `${who}.pdf`;
}
