/**
 * Joining the mapped rows to the form's boxes. The colour each box starts in
 * is decided here, so the tests are about that: what starts green, what is
 * held, what is grey, and that the download sends every field back.
 */

import { describe, expect, test, vi } from "vitest";
import { claimToReview, reviewToValues } from "./claimToReview";
import { TICKED } from "./FormReview";
import type { ClaimResponse, FormLayout, MappedField } from "./types";

const row = (over: Partial<MappedField> & { field_id: string }): MappedField => ({
  pdf_field_name: "",
  field_type: "text",
  label: over.field_id,
  help: null,
  value: null,
  status: "missing",
  source: null,
  needs_review: true,
  recheck: null,
  options: [],
  ...over,
});

const box = (page = 1, x = 10, y = 10) => ({ page, x, y, w: 100, h: 20 });

const field = (id: string, over: Partial<FormLayout["fields"][number]> = {}): FormLayout["fields"][number] => ({
  id,
  label: id,
  boxes: [box()],
  option_boxes: {},
  filled_by: "doctor",
  signature: false,
  comb: null,
  multiline: false,
  hint: null,
  depends_on: null,
  practitioner: [],
  practitioner_by_label: false,
  ...over,
});

const layout = (fields: FormLayout["fields"]): FormLayout => ({
  form_id: "f",
  pages: [{ page: 1, width: 595, height: 842, image: "data:image/jpeg;base64,AA" }],
  fields,
});

const claim = (fields: MappedField[]): ClaimResponse => ({ form_id: "f", fields });

const only = (c: ClaimResponse, l: FormLayout) => claimToReview(c, l).boxes;

describe("claimToReview", () => {
  test("the typed name starts green; a held date starts yellow with both readings offered", () => {
    const boxes = only(
      claim([
        row({ field_id: "name", value: "Lim Wei Ling", status: "demographic", needs_review: false }),
        row({
          field_id: "seen",
          field_type: "date",
          value: "04/03/26",
          status: "extracted",
          recheck: "Check the day and month.",
          spans: [[0, 8]],
        }),
      ]),
      layout([field("name"), field("seen")]),
    );
    const [name, seen] = boxes;
    expect(name.confident).toBe(true);
    expect(seen.confident).toBe(false);
    expect(seen.choices?.map((c) => c.label)).toEqual(["4 Mar 26", "3 Apr 26", "Leave blank"]);
    expect(seen.choices?.[1].value).toBe("03/04/26");
  });

  test("a tick question settled from the notes still offers its choices", () => {
    const [q] = only(
      claim([row({ field_id: "q", field_type: "checkbox", value: "No", status: "extracted", needs_review: false, options: ["Yes", "No"] })]),
      layout([field("q", { option_boxes: { Yes: box(1, 10, 10), No: box(1, 60, 10) } })]),
    );
    expect(q.confident).toBe(true);
    expect(q.choices?.map((c) => c.label)).toEqual(["Yes", "No", "Leave blank"]);
  });

  test("questions set to their usual answer share a group, others do not", () => {
    const [a, b, c] = only(
      claim([
        row({ field_id: "a", field_type: "checkbox", value: "No", status: "default", recheck: "Usual.", options: ["Yes", "No"] }),
        row({ field_id: "b", field_type: "checkbox", value: "No", status: "default", recheck: "Usual.", options: ["Yes", "No"] }),
        row({ field_id: "c", field_type: "checkbox", value: "No", status: "inferred", options: ["Yes", "No"] }),
      ]),
      layout([field("a"), field("b"), field("c")]),
    );
    expect(a.group?.id).toBe("usual");
    expect(b.group).toEqual(a.group);
    expect(c.group).toBeUndefined();
  });

  test("a follow-up carries the answer that opens it, on every one of its boxes", () => {
    const [p, d1, d2] = only(
      claim([row({ field_id: "rel" }), row({ field_id: "rel_detail" })]),
      layout([
        field("rel"),
        field("rel_detail", { boxes: [box(), box(1, 10, 40)], depends_on: { field: "rel", equals: "Yes" } }),
      ]),
    );
    expect(p.dependsOn).toBeUndefined();
    expect(d1.dependsOn).toEqual({ field: "rel", equals: "Yes" });
    expect(d2.dependsOn).toEqual({ field: "rel", equals: "Yes" });
  });

  test("a patient's box is grey, and a signature is never a control", () => {
    const [bank, sig] = only(
      claim([row({ field_id: "bank" }), row({ field_id: "sig" })]),
      layout([field("bank", { filled_by: "patient" }), field("sig", { signature: true, practitioner: ["signature"] })]),
    );
    expect(bank.kind).toBe("other");
    expect(bank.who).toBe("Patient");
    expect(sig.kind).toBe("sign");
    expect(sig.who).toBe("You sign here");
  });

  test("a default answer is a tick in its option's square, held, with the options to change it", () => {
    const [q] = only(
      claim([
        row({
          field_id: "other",
          field_type: "checkbox",
          options: ["Yes", "No"],
          value: "No",
          status: "default",
          recheck: "Your notes don't mention this.",
        }),
      ]),
      layout([
        field("other", { option_boxes: { Yes: { page: 1, x: 200, y: 40, w: 10, h: 10 }, No: { page: 1, x: 240, y: 40, w: 10, h: 10 } } }),
      ]),
    );
    expect(q.confident).toBe(false);
    expect(q.tickAt?.No).toEqual([245, 45]);
    expect(q.choices?.map((c) => c.label)).toEqual(["Yes", "No", "Leave blank"]);
  });

  test("an answer printed on two pages is two boxes sharing one field", () => {
    const boxes = only(
      claim([row({ field_id: "pol", value: "GHS-1", status: "demographic", needs_review: false })]),
      layout([field("pol", { boxes: [box(1), box(2)] })]),
    );
    expect(boxes.map((b) => [b.id, b.field, b.page])).toEqual([
      ["pol", "pol", 0],
      ["pol@2", "pol", 1],
    ]);
  });

  test("a radio group's buttons all know where its tick goes, so none prints the answer as text", () => {
    const yes = { page: 1, x: 160, y: 40, w: 12, h: 12 };
    const no = { page: 1, x: 60, y: 40, w: 12, h: 12 };
    const boxes = only(
      claim([row({ field_id: "ref", field_type: "checkbox", value: "Yes", status: "extracted", options: ["No", "Yes"] })]),
      layout([field("ref", { boxes: [no, yes], option_boxes: { No: no, Yes: yes } })]),
    );
    expect(boxes).toHaveLength(2);
    for (const b of boxes) expect(b.tickAt?.Yes).toEqual([166, 46]);
  });

  test("an extracted answer the server held stays yellow", () => {
    // The server holds an extracted answer whose quote it could not find.
    const [dx] = only(
      claim([row({ field_id: "dx", value: "Tonsillitis", status: "extracted", needs_review: true, recheck: "Couldn't find it." })]),
      layout([field("dx")]),
    );
    expect(dx.confident).toBe(false);
    expect(dx.note).toBe("Couldn't find it.");
  });

  test("a hinted empty box offers to be left blank", () => {
    const [dn] = only(claim([row({ field_id: "dn" })]), layout([field("dn", { hint: "Only for a dependant." })]));
    expect(dn.note).toBe("Only for a dependant.");
    expect(dn.choices).toEqual([{ label: "Leave blank", value: null }]);
  });
});

describe("reviewToValues", () => {
  test("every field goes back: answers as given, ticks as booleans, the rest null", () => {
    const c = claim([
      row({ field_id: "dx" }),
      row({ field_id: "giro", field_type: "checkbox" }),
      row({ field_id: "other", field_type: "checkbox", options: ["Yes", "No"] }),
      row({ field_id: "bank" }),
    ]);
    expect(reviewToValues(c, { dx: "Tonsillitis", giro: TICKED, other: "No" })).toEqual({
      dx: "Tonsillitis",
      giro: true,
      other: "No",
      bank: null,
    });
  });
});

describe("the doctor's own details", () => {
  const details = {
    full_name: "Dr Synthetic Tan", mcr_number: "M12345A", clinic_name: "Sample Clinic",
    clinic_address: "1 Sample Road", clinic_phone: "6000 0000", signature: "UE5H",
  };
  const boxOf = (over: Partial<FormLayout["fields"][number]>, d: typeof details | null = details) =>
    claimToReview(claim([row({ field_id: "x", value: "Dr Notes", status: "extracted", needs_review: false, source: "Dr Notes" })]), layout([field("x", over)]), d).boxes[0];

  test("fill their box from the account, not from the notes", () => {
    const b = boxOf({ practitioner: ["clinic_name", "clinic_address"] });
    expect(b.value).toBe("Sample Clinic, 1 Sample Road");
    expect(b.confident).toBe(true);
    expect(b.source).toBeNull();
  });

  test("a box known only by its label is held for a click", () => {
    const b = boxOf({ practitioner: ["full_name"], practitioner_by_label: true });
    expect(b.confident).toBe(false);
    expect(b.note).toMatch(/your account/i);
  });

  test("a box that also wants something the account lacks is held, and says what", () => {
    const b = boxOf({ practitioner: ["full_name"], hint: "Include your designation." });
    expect([b.confident, b.note]).toEqual([false, "Include your designation."]);
  });

  test("any other box, and a doctor with no details, keep what the notes said", () => {
    expect(boxOf({}).value).toBe("Dr Notes");
    expect(boxOf({ practitioner: ["full_name"] }, null).value).toBe("Dr Notes");
  });

  test("the date beside the signature is today, for anyone, with or without saved details", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 2, 7, 0, 30)); // 7 March, local time, just after midnight
    for (const d of [details, null]) {
      const b = boxOf({ practitioner: ["sign_date"], label: "Date signed (DD/MM/YY)" }, d);
      expect([b.value, b.confident, b.kind]).toEqual(["07/03/26", true, "answer"]);
      expect(boxOf({ practitioner: ["sign_date"], label: "Date signed" }, d).value).toBe("07/03/2026");
    }
    vi.useRealTimers();
  });

  test("only the doctor's own signature line can be signed", () => {
    const own = boxOf({ signature: true, practitioner: ["signature"] });
    expect([own.signable, own.who]).toEqual([true, "You sign here"]);
    const stamp = boxOf({ signature: true, label: "Clinic stamp" });
    expect([stamp.signable, stamp.who]).toEqual([false, "Clinic stamp: by hand"]);
    expect(boxOf({ signature: true, filled_by: "patient" }).who).toBe("Patient signs");
  });
});

test("a partly completed scan keeps its page image and exposes only eligible overlays", () => {
  const original = layout([field("signature"), field("speck"), field("blank")]);
  const result = claimToReview({ ...claim([]), already_filled: {signature: "Signature"} }, original);
  expect(result.pages[0].src).toBe(original.pages[0].image);
  expect(result.boxes.map(b => b.id)).toEqual(["speck", "blank"]);
});
