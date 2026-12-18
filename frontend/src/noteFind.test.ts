import { describe, expect, it } from "vitest";
import { dobSpans, nameSpans } from "./noteFind";

// Synthetic notes only.
const NOTES = "Patient: Tan  Ah Kow   DOB: 03/07/1961\nSeen 05/02/2026. tan ah kow reports cough.\nD.O.B 3-7-61";
const at = (spans: [number, number][]) => spans.map(([a, b]) => NOTES.slice(a, b));

describe("nameSpans", () => {
  it("finds every place the typed name is written, whatever the case or spacing", () => {
    expect(at(nameSpans(NOTES, "Tan Ah Kow"))).toEqual(["Tan  Ah Kow", "tan ah kow"]);
  });

  it("points at the name's label until something is typed", () => {
    expect(at(nameSpans(NOTES, ""))).toEqual(["Patient:"]);
  });

  it("falls back to the label when the typed name is not in the notes", () => {
    expect(at(nameSpans(NOTES, "Lee Mei"))).toEqual(["Patient:"]);
  });

  it("does not match a name inside a longer word", () => {
    expect(nameSpans("Tanah Merah clinic", "Tan")).toEqual([]);
  });

  it("treats the typed name as text, not a pattern", () => {
    expect(() => nameSpans(NOTES, "Tan (Ah) Kow+")).not.toThrow();
  });
});

describe("dobSpans", () => {
  it("finds the typed date written any of the usual ways", () => {
    expect(at(dobSpans(NOTES, "1961-07-03"))).toEqual(["03/07/1961", "3-7-61"]);
  });

  it("never matches a different date that shares digits", () => {
    expect(at(dobSpans(NOTES, "1961-07-03"))).not.toContain("05/02/2026");
  });

  it("finds a date written with the month in words", () => {
    expect(dobSpans("born 3 Jul 1961", "1961-07-03")).toEqual([[5, 15]]);
    expect(dobSpans("born 03 July 1961", "1961-07-03")).toEqual([[5, 17]]);
  });

  it("points at the date-of-birth labels until a date is typed", () => {
    expect(at(dobSpans(NOTES, ""))).toEqual(["DOB:", "D.O.B"]);
  });

  it("falls back to the labels when the typed date is not in the notes", () => {
    expect(at(dobSpans(NOTES, "1970-01-01"))).toEqual(["DOB:", "D.O.B"]);
  });
});
