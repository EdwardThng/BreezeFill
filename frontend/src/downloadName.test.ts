import { describe, expect, test } from "vitest";
import { downloadName } from "./downloadName";

describe("downloadName: <insurer>_<patient>.pdf (owner, 2026-12-23)", () => {
  test("the insurer and the patient's name, as typed", () => {
    expect(downloadName("AIA", "Goh Tek Nooi")).toBe("AIA_Goh Tek Nooi.pdf");
    expect(downloadName("Great Eastern", "  Tan  Ah Kow ")).toBe("Great Eastern_Tan Ah Kow.pdf");
  });

  test("characters a file name cannot hold are dropped", () => {
    expect(downloadName("AIA", 'Tan/Ah: Kow*?"<>|')).toBe("AIA_Tan Ah Kow.pdf");
  });

  test("a form that names no insurer still gets a tidy name", () => {
    expect(downloadName(null, "Goh Tek Nooi")).toBe("Form_Goh Tek Nooi.pdf");
    expect(downloadName("", "Goh Tek Nooi")).toBe("Form_Goh Tek Nooi.pdf");
  });

  test("no name typed leaves just the insurer", () => {
    expect(downloadName("AIA", "   ")).toBe("AIA.pdf");
  });
});
