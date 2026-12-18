import { describe, expect, it } from "vitest";
import { alignItems, itemRun, locateDocs, segmentRanges } from "./notePages";

// Synthetic text only. The server's extractor and pdf.js read the same
// characters in the same order, but disagree about whitespace: the server
// strips each page and joins pages with a blank line.
const SERVER = "Clinic note\nPatient: Tan Ah Kow\n\nPage two line";
const ITEMS = [
  { str: "Clinic note", hasEOL: true },
  { str: "Patient: Tan  Ah Kow", hasEOL: true },
  { str: "Page two line", hasEOL: false },
];

describe("alignItems", () => {
  it("maps every visible character of every item to its place in the server's text", () => {
    const map = alignItems(SERVER, ITEMS)!;
    expect(map).not.toBeNull();
    expect(SERVER[map[1][9]]).toBe("T");
    expect(SERVER.slice(map[2][0], map[2][12] + 1)).toBe("Page two line");
  });

  it("leaves whitespace unmapped, so extra spaces on either side never shift anything", () => {
    const map = alignItems(SERVER, ITEMS)!;
    expect(map[1][8]).toBe(-1);
    expect(map[1][12]).toBe(-1);
    expect(map[1][13]).toBe(-1);
    expect(SERVER[map[1][14]]).toBe("A");
  });

  it("refuses when the characters disagree, rather than drawing a highlight in the wrong place", () => {
    expect(alignItems(SERVER, [{ str: "Clinic note Patient: Tan Ah Kew Page two line" }])).toBeNull();
  });

  it("refuses when either side has characters the other lacks", () => {
    expect(alignItems(SERVER, ITEMS.slice(0, 2))).toBeNull();
    expect(alignItems(SERVER, [...ITEMS, { str: "footer" }])).toBeNull();
  });
});

describe("locateDocs", () => {
  const a = { text: "First document text" };
  const b = { text: "Second document text" };

  it("finds each document where it sits in the notes, with pasted text around it kept as text", () => {
    const notes = `Typed by hand\n\n${a.text}\n\n${b.text}`;
    const parts = locateDocs(notes, [a, b]);
    expect(parts.map((p) => [p.doc ?? null, notes.slice(p.from, p.to)])).toEqual([
      [null, "Typed by hand\n\n"],
      [0, a.text],
      [null, "\n\n"],
      [1, b.text],
    ]);
  });

  it("shows a document the doctor edited as text, because its pages no longer say what is sent", () => {
    const notes = `${a.text.replace("First", "1st")}\n\n${b.text}`;
    const parts = locateDocs(notes, [a, b]);
    expect(parts.filter((p) => p.doc !== undefined).map((p) => p.doc)).toEqual([1]);
    // Nothing in the notes is left out of the parts.
    expect(parts.map((p) => notes.slice(p.from, p.to)).join("")).toBe(notes);
  });

  it("returns the notes as one text part when there are no documents", () => {
    expect(locateDocs("Pasted only", [])).toEqual([{ from: 0, to: 11 }]);
  });

  it("returns nothing for empty notes", () => {
    expect(locateDocs("", [a])).toEqual([]);
  });
});

describe("itemRun", () => {
  // An item reading "BP 118/76" at notes offsets 100..108.
  const offsets = [100, 101, -1, 103, 104, 105, 106, 107, 108];

  it("covers exactly the characters a highlight owns", () => {
    expect(itemRun(offsets, 103, 109)).toEqual([3, 9]);
    expect(itemRun(offsets, 100, 102)).toEqual([0, 2]);
  });

  it("is null for an item the highlight does not reach", () => {
    expect(itemRun(offsets, 0, 100)).toBeNull();
    expect(itemRun(offsets, 109, 200)).toBeNull();
  });

  it("is null when the highlight falls only on unmapped whitespace", () => {
    expect(itemRun(offsets, 102, 103)).toBeNull();
  });
});

describe("segmentRanges", () => {
  it("gives each highlighted segment its place in the notes", () => {
    expect(
      segmentRanges([
        { text: "abc", keys: [] },
        { text: "de", keys: ["k"] },
        { text: "f", keys: [] },
      ]),
    ).toEqual([{ from: 3, to: 5, keys: ["k"] }]);
  });
});
