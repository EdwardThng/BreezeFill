import {
  breakTextIntoLines, PDFCheckBox, PDFDocument, PDFDropdown, PDFOptionList,
  PDFRadioGroup, PDFTextField, StandardFonts,
} from "pdf-lib";
import type { ClaimResponse } from "./types";

// Standard PDF fonts cover Western text. Use the browser's installed fonts for
// other scripts, keeping every glyph local. A named field retains its Unicode
// value underneath this appearance, just as it does for a PDF font appearance.
async function unicodeAppearance(doc: PDFDocument, text: string, width: number, height: number) {
  const canvas = document.createElement("canvas");
  const scale = 3;
  canvas.width = Math.max(1, Math.ceil(width * scale));
  canvas.height = Math.max(1, Math.ceil(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot draw the reviewed text.");
  ctx.scale(scale, scale);
  const lines = text.split(/\r?\n/);
  ctx.font = "12px sans-serif";
  const widest = lines.reduce((max, line) => Math.max(max, ctx.measureText(line).width), 1);
  const size = Math.min(12, height / (1.2 * lines.length), 12 * width / widest);
  ctx.font = `${size}px sans-serif`;
  ctx.textBaseline = "top";
  lines.forEach((line, i) => ctx.fillText(line, 0, i * 1.2 * size));
  return doc.embedPng(canvas.toDataURL("image/png"));
}

export async function fillPdf(claim: ClaimResponse, values: Record<string, string | boolean | null>, blank: Blob) {
  const doc = await PDFDocument.load(await blank.arrayBuffer());
  const form = doc.getForm();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const supported = new Set(font.getCharacterSet());
  const needsLocalFont = (text: string) =>
    Array.from(text).some(ch => !/\s/.test(ch) && !supported.has(ch.codePointAt(0)!));
  for (const row of claim.fields) {
    if (Object.prototype.hasOwnProperty.call(claim.already_filled ?? {}, row.field_id)) continue;
    const value = values[row.field_id];
    if (value == null || value === "" || value === false) continue;
    if (claim.fill_mode === "acroform") {
      const field = form.getField(row.pdf_field_name);
      if (field instanceof PDFTextField) {
        const answer = String(value);
        field.setText(answer);
        if (needsLocalFont(answer)) {
          const {width, height} = field.acroField.getWidgets()[0].getRectangle();
          field.setImage(await unicodeAppearance(doc, answer, width, height));
        }
      } else if (field instanceof PDFCheckBox) field.check();
      else if (field instanceof PDFRadioGroup || field instanceof PDFDropdown || field instanceof PDFOptionList) field.select(String(value));
      else throw new Error("This PDF field cannot be filled.");
      continue;
    }
    const placement = claim.placements?.[row.field_id];
    const option = placement?.option_boxes[String(value)];
    const box = option ?? placement?.box;
    if (!box) throw new Error("A reviewed answer has no PDF position.");
    const page = doc.getPage(box.page - 1);
    const text = option || value === true ? "X" : value;
    const cells = placement?.comb;
    const chars = Array.from(text.replace(/[^\p{L}\p{N}]/gu, ""));
    const baseline = page.getHeight() - box.y;
    if (needsLocalFont(text)) {
      const image = await unicodeAppearance(doc, text, box.w, box.h);
      page.drawImage(image, {x: box.x, y: baseline - box.h, width: box.w, height: box.h});
      continue;
    }
    if (!option && cells && chars.length && chars.length <= cells) {
      const width = box.w / cells;
      const size = Math.min(11, box.h * 0.75, width);
      chars.forEach((ch, i) => {
        const centre = box.x + width * (i + 0.5);
        page.drawText(ch, {
          font, size, x: centre - font.widthOfTextAtSize(ch, size) / 2,
          y: baseline - (box.h + size * 0.7) / 2,
        });
      });
    } else {
      // Shrink until all reviewed text fits, including long unbroken codes.
      let size = Math.min(box.size ?? 11, box.h / 1.2);
      let lines: string[];
      for (;;) {
        const width = (line: string) => font.widthOfTextAtSize(line, size);
        lines = breakTextIntoLines(text, [" "], box.w, width);
        if (lines.length * size * 1.2 <= box.h && lines.every(line => width(line) <= box.w)) break;
        size *= 0.9;
      }
      lines.forEach((line, i) => page.drawText(line, {
        font, size, x: box.x, y: baseline - size * (1 + 1.2 * i),
      }));
    }
  }
  const bytes = await doc.save();
  return new Blob([new Uint8Array(bytes)], {type:"application/pdf"});
}
