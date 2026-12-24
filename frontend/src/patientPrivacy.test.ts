import { afterEach, expect, test, vi } from "vitest";
import { getLayout, mapClaim, extractNote } from "./api";
import { prepareNote } from "./patientPrivacy";
import type { ClaimResponse, MappedField } from "./types";

const header = "Name: Mira Velin\nDOB: 14/02/1988\nNRIC: S8812345D";
const quote = "VELIN MIRA reported pain on 17/03/2026";
const note = header + "\n🩺 " + quote + ". Born 14 Feb 1988. Ref S 8812345 D.";
afterEach(() => vi.unstubAllGlobals());

test("only the redacted note and blank-form metadata cross the mapping and preview boundaries", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const local = prepareNote(note);
  await mapClaim("blank", local.text);
  fetch.mockResolvedValue(new Response("{}"));
  await getLayout("blank");
  const payloads = fetch.mock.calls.map(([url, init]) => [new URL(url).pathname, JSON.parse(init.body)]);
  expect(payloads).toEqual([
    ["/forms/blank/map-redacted", {redacted_text:local.text, schema:null}],
    ["/forms/blank/layout", {schema:null, pdf_base64:null}],
  ]);
  expect(local.text).not.toMatch(/mira|velin|1988|8812345/i);
  expect(local.text).toContain("17/03/2026");
  const source = local.text.match(/\[PATIENT_\d+\] reported pain on 17\/03\/2026/)![0];
  const at = local.text.indexOf(source);
  const row = {source, value:source, sources:[source], spans:[[at,at+source.length]]} as MappedField;
  local.restoreClaim({fields:[row]} as ClaimResponse);
  expect(row.value).toBe(quote);
  expect(row.sources).toEqual([quote]);
  expect(row.spans).toEqual([[note.indexOf(quote),note.indexOf(quote)+quote.length]]);
});

test.each([
  header + "\nName: Other Person",
  header + "\nDate of birth: 01/03/1990",
  header + "\nNRIC: S1234567Z",
  header + "\nDOB: invalid",
  header.replace("Mira Velin", "Mira Velin | Other Person"),
  header.replace("S8812345D", ""),
  header + "\n[PATIENT_1]",
])("ambiguous or incomplete structured notes fail locally", input => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch",fetch);
  expect(() => prepareNote(input)).toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test("a clinical PDF read failure has no upload fallback", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(extractNote(new File(["invalid"],"Mira Velin.pdf"))).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test("structured export formats keep other clinical dates and institution names", () => {
  const clinical = "Seen 04/11/2026 at Mira General Hospital.";
  for (const header of [
    "Name: Mira Velin\nNRIC S8812345D  DOB 14/02/1988",
    "Patient: Mira Velin · S8812345D · 14/02/1988 · 91234567 ·",
    "Name – Mira Velin\nDate of birth - 14 February 1988\nNRIC: S8812345D",
  ]) {
    const prepared = prepareNote(header + "\n" + clinical);
    expect(prepared.text).toContain(clinical);
    expect(prepared.text.split("\n" + clinical)[0]).not.toMatch(/mira|velin|1988|8812345/i);
  }
});
