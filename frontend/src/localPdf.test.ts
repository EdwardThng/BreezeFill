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
