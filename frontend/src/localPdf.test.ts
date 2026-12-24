// @vitest-environment node
import { expect, test, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { fillPdf } from "./localPdf";
import type { ClaimResponse, MappedField } from "./types";

test.each(["acroform", "overlay"] as const)("exports edited values locally in %s mode", async mode => {
  const blank = await PDFDocument.create();
  const page = blank.addPage([500,700]);
  if (mode === "acroform") {
    blank.getForm().createTextField("Insured.Name").addToPage(page);
  }
  page.drawText("Original mark", {x:42,y:580});
  const reviewed = "Changed Patient";
  const claim: ClaimResponse = {
    form_id:"synthetic", fill_mode:mode,
    already_filled:{signed:"Signature"},
    fields:[{field_id:"signed"} as MappedField,{field_id:"insured",pdf_field_name:"Insured.Name"} as MappedField],
    placements:{insured:{box:{page:1,x:35,y:40,w:180,h:12},comb:null,option_boxes:{}}},
  };
  const original = new Blob([new Uint8Array(await blank.save())]);
  const fetch = vi.spyOn(globalThis,"fetch");
  try {
    const result = await fillPdf(claim,{insured:reviewed,signed:"Overwrite"},original);
    const bytes = await result.arrayBuffer();
    if (mode === "acroform") {
      const doc = await PDFDocument.load(bytes);
      expect(doc.getForm().getTextField("Insured.Name").getText()).toBe(reviewed);
    } else {
      const doc = await getDocument({data:bytes, useSystemFonts:true}).promise;
      try {
        const page = await doc.getPage(1);
        const items = (await page.getTextContent()).items;
        expect(items).toContainEqual(expect.objectContaining({str:"Original mark",transform:expect.arrayContaining([42,580])}));
        expect(items).toContainEqual(expect.objectContaining({str:reviewed,transform:expect.arrayContaining([35])}));
      } finally {
        await doc.destroy();
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

// A 1x1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const blob = async (doc: PDFDocument) => new Blob([new Uint8Array(await doc.save())]);
const box = (over = {}) => ({ page: 1, x: 35, y: 40, w: 180, h: 12, ...over });

test("a radio answer selects its own button, by the PDF's name for it", async () => {
  const blank = await PDFDocument.create();
  const page = blank.addPage([500, 700]);
  const group = blank.getForm().createRadioGroup("Referred");
  group.addOptionToPage("Choice1", page, { x: 10, y: 10 });
  group.addOptionToPage("Choice2", page, { x: 40, y: 10 });
  const states = group.acroField.getOnValues().map(String);
  const claim: ClaimResponse = {
    form_id: "synthetic", fill_mode: "acroform",
    fields: [{ field_id: "referred", pdf_field_name: "Referred" } as MappedField],
    placements: { referred: { box: null, option_boxes: {}, comb: null, option_states: { Yes: states[0], No: states[1] } } },
  };
  const filled = await PDFDocument.load(await (await fillPdf(claim, { referred: "No" }, await blob(blank))).arrayBuffer());
  expect(String(filled.getForm().getRadioGroup("Referred").acroField.getValue())).toBe(states[1]);
});

test("words never tick a lone box, and a removed detail never reaches the PDF", async () => {
  const blank = await PDFDocument.create();
  blank.getForm().createCheckBox("Smoker").addToPage(blank.addPage([500, 700]));
  const claim: ClaimResponse = {
    form_id: "synthetic", fill_mode: "acroform",
    fields: [{ field_id: "smoker", pdf_field_name: "Smoker" } as MappedField],
  };
  await expect(fillPdf(claim, { smoker: "No" }, await blob(blank))).rejects.toThrow(/tick box/);
  await expect(fillPdf(claim, { smoker: "[PATIENT_1]" }, await blob(blank))).rejects.toThrow(/removed detail/);
});

test("a date in six printed squares is DDMMYY", async () => {
  const blank = await PDFDocument.create();
  blank.addPage([500, 700]);
  const claim: ClaimResponse = {
    form_id: "synthetic", fill_mode: "overlay",
    fields: [{ field_id: "seen", pdf_field_name: "" } as MappedField],
    placements: { seen: { box: box(), option_boxes: {}, comb: 6 } },
  };
  const bytes = await (await fillPdf(claim, { seen: "1/4/1972" }, await blob(blank))).arrayBuffer();
  const doc = await getDocument({ data: bytes, useSystemFonts: true }).promise;
  try {
    const items = (await (await doc.getPage(1)).getTextContent()).items as { str: string }[];
    expect(items.map((i) => i.str).join("").replace(/\s/g, "")).toBe("010472");
  } finally {
    await doc.destroy();
  }
});

test("a signature goes only on the box that was clicked", async () => {
  const blank = await PDFDocument.create();
  blank.addPage([500, 700]);
  const claim: ClaimResponse = {
    form_id: "synthetic", fill_mode: "overlay", fields: [],
    placements: { sign: { box: box({ h: 40 }), option_boxes: {}, comb: null } },
  };
  const images = async (signed: string[]) => {
    const out = await fillPdf(claim, {}, await blob(blank), { signed, signature: PNG });
    const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await getDocument({ data: await out.arrayBuffer() }).promise;
    try {
      const ops = await (await doc.getPage(1)).getOperatorList();
      return ops.fnArray.filter((f) => f === OPS.paintImageXObject).length;
    } finally {
      await doc.destroy();
    }
  };
  expect(await images(["sign"])).toBe(1);
  expect(await images([])).toBe(0);
  await expect(images(["elsewhere"])).rejects.toThrow(/no place/);
});

test("an answer too long for its box says which box", async () => {
  const blank = await PDFDocument.create();
  const day = blank.getForm().createTextField("Day");
  day.setMaxLength(2);
  day.addToPage(blank.addPage([500, 700]));
  const claim: ClaimResponse = {
    form_id: "synthetic", fill_mode: "acroform",
    fields: [{ field_id: "day", pdf_field_name: "Day", label: "Date of birth (Day)" } as MappedField],
  };
  await expect(fillPdf(claim, { day: "14/03/1978" }, await blob(blank))).rejects.toThrow(/Date of birth \(Day\).*2 characters/);
});
