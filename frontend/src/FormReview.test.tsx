/**
 * The form view's status model. What matters is the gate, not the paint:
 * nothing downloads while an answer is yellow, one click confirms and a
 * second undoes, grey boxes stay fillable, and a signature never is.
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import FormReview, { splitNotes, type ReviewBox } from "./FormReview";

const page = { src: "page.jpg", width: 1000, height: 1400 };
const box = (over: Partial<ReviewBox>): ReviewBox => ({
  id: "b",
  page: 0,
  rect: [0, 0, 100, 40],
  label: "A box",
  kind: "answer",
  ...over,
});

const setup = (boxes: ReviewBox[], notes = "") => {
  const onDownload = vi.fn();
  render(<FormReview pages={[page]} boxes={boxes} notes={notes} onDownload={onDownload} />);
  return { onDownload, user: userEvent.setup() };
};

describe("FormReview", () => {
  test("download is shut while an answer is yellow, and opens once it is confirmed", async () => {
    const { onDownload, user } = setup([
      box({ id: "dx", label: "Diagnosis", value: "Tonsillitis", confident: true }),
      box({ id: "date", label: "Date first treated", value: "07/03/26" }),
    ]);
    const download = screen.getByRole("button", { name: /download/i });
    expect((download as HTMLButtonElement).disabled).toBe(true);
    expect(download.textContent).toContain("1 to check");

    await user.click(screen.getByRole("button", { name: /^Date first treated/ }));
    expect((download as HTMLButtonElement).disabled).toBe(false);

    await user.click(download);
    expect(onDownload).toHaveBeenCalledWith({ dx: "Tonsillitis", date: "07/03/26" });
  });

  test("a second click undoes a confirmation", async () => {
    const { user } = setup([box({ id: "dx", label: "Diagnosis", value: "Tonsillitis", confident: true })]);
    const dx = screen.getByRole("button", { name: /^Diagnosis/ });
    expect(dx.getAttribute("aria-pressed")).toBe("true");
    await user.click(dx);
    expect(dx.getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByRole("button", { name: /download/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("a grey box can still be filled in, and counts as answered once it is", async () => {
    const { onDownload, user } = setup([box({ id: "occ", label: "Occupation", kind: "other", who: "Patient" })]);
    await user.click(screen.getByRole("button", { name: /^Occupation/ }));
    await user.type(screen.getByRole("textbox", { name: "Answer for Occupation" }), "Engineer{Enter}");
    expect(screen.getByRole("button", { name: /^Occupation: Engineer/ }).getAttribute("aria-pressed")).toBe("true");
    await user.click(screen.getByRole("button", { name: /download/i }));
    expect(onDownload).toHaveBeenCalledWith({ occ: "Engineer" });
  });

  test("an empty grey box does not hold up the download", () => {
    setup([box({ id: "occ", label: "Occupation", kind: "other", who: "Patient" })]);
    expect((screen.getByRole("button", { name: /download/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("a signature is not a control", () => {
    setup([box({ id: "sig", label: "You sign here", kind: "sign", who: "You sign here" })]);
    expect(screen.queryByRole("button", { name: /You sign here/ })).toBeNull();
    expect(screen.getByText("You sign here")).toBeTruthy();
  });

  test("a side-note choice sets the date and confirms it", async () => {
    const { user } = setup([
      box({
        id: "d",
        label: "Date",
        value: "04/03/26",
        note: "Day and month could be swapped.",
        choices: [
          { label: "4 Mar 2026", value: "04/03/26" },
          { label: "3 Apr 2026", value: "03/04/26" },
        ],
      }),
    ]);
    await user.click(screen.getByRole("button", { name: "3 Apr 2026" }));
    expect(screen.getByRole("button", { name: /^Date: 03\/04\/26/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("Day and month could be swapped.")).toBeNull();
  });
});

describe("FormReview, wired to a real claim", () => {
  test("leave blank turns a box grey, lets the download through, and a click undoes it", async () => {
    const { onDownload, user } = setup([
      box({
        id: "dn",
        label: "Name of dependant",
        note: "Only for a dependant.",
        value: "Tan Mei",
        choices: [{ label: "Leave blank", value: null }],
      }),
    ]);
    const download = screen.getByRole("button", { name: /download/i }) as HTMLButtonElement;
    expect(download.disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Leave blank" }));
    const dn = screen.getByRole("button", { name: /^Name of dependant: left blank/ });
    expect(download.disabled).toBe(false);
    await user.click(download);
    expect(onDownload).toHaveBeenCalledWith({});
    await user.click(dn);
    expect(screen.getByRole("button", { name: /^Name of dependant: Tan Mei/ })).toBeTruthy();
  });

  test("two boxes for one answer share it: one click confirms both, one download key", async () => {
    const { onDownload, user } = setup([
      box({ id: "pol", field: "pol", label: "Policy (p1)", value: "GHS-1" }),
      box({ id: "pol@2", field: "pol", label: "Policy (p2)", value: "GHS-1", rect: [0, 50, 100, 90] }),
    ]);
    const download = screen.getByRole("button", { name: /download/i });
    expect(download.textContent).toContain("1 to check");
    await user.click(screen.getByRole("button", { name: /^Policy \(p1\)/ }));
    expect(screen.getByRole("button", { name: /^Policy \(p2\)/ }).getAttribute("aria-pressed")).toBe("true");
    await user.click(download);
    expect(onDownload).toHaveBeenCalledWith({ pol: "GHS-1" });
  });

  test("a lone tick box ticks and unticks on a click", async () => {
    const { onDownload, user } = setup([box({ id: "giro", label: "Pay by GIRO", kind: "other", who: "Patient", toggle: true })]);
    await user.click(screen.getByRole("button", { name: /^Pay by GIRO/ }));
    expect(screen.getByRole("button", { name: /^Pay by GIRO: ✓/ }).getAttribute("aria-pressed")).toBe("true");
    await user.click(screen.getByRole("button", { name: /download/i }));
    expect(onDownload).toHaveBeenCalledWith({ giro: "✓" });
  });
});

describe("FormReview, follow-up questions", () => {
  // "18c) Dental?" Yes / No, and below it "If yes, elaborate".
  const parent = (over: Partial<ReviewBox> = {}) =>
    box({
      id: "rel",
      label: "Dental",
      value: "No",
      confident: true,
      choices: [
        { label: "Yes", value: "Yes" },
        { label: "No", value: "No" },
      ],
      note: "Pick one.",
      ...over,
    });
  const detail = (over: Partial<ReviewBox> = {}) =>
    box({ id: "rel_detail", label: "Elaborate", rect: [0, 60, 100, 100], dependsOn: { field: "rel", equals: "Yes" }, ...over });

  test("a follow-up whose parent says No is grey, does not hold up the download, and sends nothing", async () => {
    const { onDownload, user } = setup([parent(), detail({ value: "Abscess" })]);
    expect(screen.getByRole("button", { name: /^Elaborate: not needed/ })).toBeTruthy();
    const download = screen.getByRole("button", { name: /download/i }) as HTMLButtonElement;
    expect(download.disabled).toBe(false);
    await user.click(download);
    expect(onDownload).toHaveBeenCalledWith({ rel: "No" });
  });

  test("changing the parent to Yes opens the follow-up again, with its answer", async () => {
    const { user } = setup([parent({ confident: false }), detail({ value: "Abscess" })]);
    await user.click(screen.getByRole("button", { name: "Yes" }));
    expect(screen.getByRole("button", { name: /^Elaborate: Abscess/ })).toBeTruthy();
    // Open again means checked again: the details hold the download.
    expect((screen.getByRole("button", { name: /download/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("details under an unconfirmed No stay on show until the No is confirmed", async () => {
    // The server's contradiction: "No" from the notes, and details from them too.
    const { onDownload, user } = setup([
      parent({ confident: false, note: "Your notes give details for the follow-up." }),
      detail({ value: "Abscess" }),
    ]);
    expect(screen.getByRole("button", { name: /^Elaborate: Abscess/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Dental/ }));
    expect(screen.getByRole("button", { name: /^Elaborate: not needed/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /download/i }));
    expect(onDownload).toHaveBeenCalledWith({ rel: "No" });
  });

  test("a follow-up opened by hand closes again when the parent is answered again", async () => {
    const { user } = setup([parent({ confident: false }), detail()]);
    await user.click(screen.getByRole("button", { name: /^Elaborate: not needed/ }));
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Yes" }));
    await user.click(screen.getByRole("button", { name: /^Dental/ })); // undo the confirm
    await user.click(screen.getByRole("button", { name: "No" }));
    expect(screen.getByRole("button", { name: /^Elaborate: not needed/ })).toBeTruthy();
  });

  test("a parent with no answer leaves its follow-up open", () => {
    setup([parent({ value: undefined, confident: false }), detail()]);
    expect(screen.getByRole("button", { name: /^Elaborate: empty/ })).toBeTruthy();
  });

  test("a parent answered with the opening answer leaves its follow-up open", () => {
    setup([parent({ value: "Yes" }), detail({ value: "Abscess", confident: true })]);
    expect(screen.getByRole("button", { name: /^Elaborate: Abscess/ }).getAttribute("aria-pressed")).toBe("true");
  });

  test("a click on a greyed follow-up opens it, and what is typed is sent", async () => {
    const { onDownload, user } = setup([parent(), detail()]);
    await user.click(screen.getByRole("button", { name: /^Elaborate: not needed/ }));
    await user.type(screen.getByRole("textbox", { name: "Answer for Elaborate" }), "Extraction{Enter}");
    await user.click(screen.getByRole("button", { name: /download/i }));
    expect(onDownload).toHaveBeenCalledWith({ rel: "No", rel_detail: "Extraction" });
  });

  test("a lone tick box opens its follow-up when ticked", async () => {
    const { user } = setup([
      box({ id: "adm", label: "Admitted", toggle: true }),
      detail({ label: "Ward", dependsOn: { field: "adm", equals: true } }),
    ]);
    // Unticked is unanswered, so the follow-up stays open.
    expect(screen.getByRole("button", { name: /^Ward: empty/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Admitted/ }));
    expect(screen.getByRole("button", { name: /^Ward: empty/ })).toBeTruthy();
  });
});

describe("FormReview, picking answers", () => {
  const YES_NO = [
    { label: "Yes", value: "Yes" },
    { label: "No", value: "No" },
    { label: "Leave blank", value: null },
  ];
  const tickQ = (over: Partial<ReviewBox> = {}) =>
    box({ id: "q", label: "Cosmetic", tickAt: { Yes: [20, 20], No: [80, 20] }, choices: YES_NO, ...over });

  test("an unanswered tick question opens its choices on a click, never a typing box", async () => {
    const { user } = setup([tickQ()]);
    await user.click(screen.getByRole("button", { name: /^Cosmetic/ }));
    expect(screen.queryByRole("textbox")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Yes" }));
    expect(screen.getByRole("button", { name: /^Cosmetic: Yes/ })).toBeTruthy();
  });

  test("a double-click on a tick question opens its choices, never a typing box", async () => {
    const { user } = setup([tickQ({ value: "No" })]);
    await user.dblClick(screen.getByRole("button", { name: /^Cosmetic/ }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Yes" })).toBeTruthy();
  });

  test("the patient's tick question opens choices too", async () => {
    const { user } = setup([tickQ({ kind: "other", who: "Patient" })]);
    await user.click(screen.getByRole("button", { name: /^Cosmetic/ }));
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "No" })).toBeTruthy();
  });

  test("a confirmed tick question with no note can still be changed", async () => {
    const { onDownload, user } = setup([tickQ({ value: "Yes", confident: true })]);
    expect(screen.queryByRole("button", { name: "No" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Cosmetic: Yes/ }));
    await user.click(screen.getByRole("button", { name: "No" }));
    expect(screen.getByRole("button", { name: /^Cosmetic: No/ }).getAttribute("aria-pressed")).toBe("true");
    await user.click(screen.getByRole("button", { name: /download/i }));
    expect(onDownload).toHaveBeenCalledWith({ q: "No" });
  });

  test("after a pick, a click on the box brings the choices back, with the pick marked", async () => {
    const { user } = setup([
      box({
        id: "seen",
        label: "Seen",
        value: "04/03/26",
        note: "Which did you mean?",
        choices: [
          { label: "4 Mar 26", value: "04/03/26" },
          { label: "3 Apr 26", value: "03/04/26" },
        ],
      }),
    ]);
    await user.click(screen.getByRole("button", { name: "3 Apr 26" }));
    expect(screen.queryByRole("button", { name: "3 Apr 26" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Seen: 03\/04\/26/ }));
    const picked = screen.getByRole("button", { name: "3 Apr 26" });
    expect(picked.getAttribute("aria-pressed")).toBe("true");
  });

  test("a double-click on a lone tick box leaves it ticked", async () => {
    const { user } = setup([box({ id: "giro", label: "GIRO", toggle: true })]);
    await user.dblClick(screen.getByRole("button", { name: /^GIRO/ }));
    expect(screen.getByRole("button", { name: /^GIRO: ✓/ })).toBeTruthy();
  });

  test("Escape puts the old answer back", async () => {
    const { user } = setup([box({ id: "dx", label: "Diagnosis", value: "Tonsillitis", confident: true })]);
    await user.dblClick(screen.getByRole("button", { name: /^Diagnosis/ }));
    await user.type(screen.getByRole("textbox"), " typo{Escape}");
    expect(screen.getByRole("button", { name: /^Diagnosis: Tonsillitis\./ })).toBeTruthy();
  });

  test("a date in eight squares shows as padded digits, one per square, as it will print", () => {
    setup([box({ id: "dob", label: "DOB", value: "1/4/1972", comb: 8, confident: true })]);
    expect([...document.querySelectorAll(".fr-char")].map((c) => c.textContent).join("")).toBe("01041972");
  });

  test("a date in six squares drops the century", () => {
    setup([box({ id: "dob", label: "DOB", value: "11/04/1972", comb: 6, confident: true })]);
    expect([...document.querySelectorAll(".fr-char")].map((c) => c.textContent).join("")).toBe("110472");
  });

  test("an answer too long for its squares shows as plain text, as it will print", () => {
    setup([box({ id: "icd", label: "ICD", value: "J0390123", comb: 4, confident: true })]);
    expect(screen.getByText("J0390123")).toBeTruthy();
  });
});

describe("FormReview, questions with the usual answer", () => {
  const USUAL = { id: "usual", note: "Your notes don't mention these, so each is set to the usual answer." };
  const q = (id: string, y: number) =>
    box({
      id,
      label: `Q ${id}`,
      value: "No",
      rect: [0, y, 100, y + 30],
      tickAt: { Yes: [20, y + 15], No: [80, y + 15] },
      note: "Your notes don't mention this, so it's set to the usual answer.",
      choices: [
        { label: "Yes", value: "Yes" },
        { label: "No", value: "No" },
      ],
      group: USUAL,
    });

  test("several of them share one note", () => {
    setup([q("a", 0), q("b", 40), q("c", 80)]);
    expect(screen.getAllByText(USUAL.note)).toHaveLength(1);
    expect(screen.queryByText("Your notes don't mention this, so it's set to the usual answer.")).toBeNull();
  });

  test("one click confirms them all as shown", async () => {
    const { onDownload, user } = setup([q("a", 0), q("b", 40), q("c", 80)]);
    await user.click(screen.getByRole("button", { name: /confirm all/i }));
    const download = screen.getByRole("button", { name: /download/i }) as HTMLButtonElement;
    expect(download.disabled).toBe(false);
    await user.click(download);
    expect(onDownload).toHaveBeenCalledWith({ a: "No", b: "No", c: "No" });
  });

  test("each can still be answered on its own from the shared note", async () => {
    const { user } = setup([q("a", 0), q("b", 40)]);
    await user.click(screen.getAllByRole("button", { name: "Yes" })[1]);
    expect(screen.getByRole("button", { name: /^Q b: Yes/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Q a: No/ }).getAttribute("aria-pressed")).toBe("false");
  });

  test("a lone one keeps its own note", () => {
    setup([q("a", 0)]);
    expect(screen.getByText("Your notes don't mention this, so it's set to the usual answer.")).toBeTruthy();
  });
});

describe("FormReview, notes past the end of the form", () => {
  test("a shared note under the page spreads across the width, not down it", () => {
    const short = { src: "p.jpg", width: 1000, height: 300 };
    const many = Array.from({ length: 7 }, (_, i) =>
      box({
        id: `u${i}`,
        label: `U${i}`,
        rect: [0, 250, 100, 280],
        value: "No",
        tickAt: { Yes: [20, 265], No: [80, 265] },
        note: "Usual.",
        choices: [
          { label: "Yes", value: "Yes" },
          { label: "No", value: "No" },
        ],
        group: { id: "usual", note: "Your notes don't mention these." },
      }),
    );
    const { container } = render(<FormReview pages={[short]} boxes={many} notes="" onDownload={vi.fn()} />);
    const note = container.querySelector<HTMLElement>(".fr-note")!;
    expect(parseFloat(note.style.top)).toBeGreaterThanOrEqual(324);
    expect(parseFloat(note.style.width)).toBeGreaterThan(600);
    expect(note.classList.contains("is-wide")).toBe(true);
  });

  test("go under the page instead of running down the margin", () => {
    const short = { src: "p.jpg", width: 1000, height: 300 };
    const many = Array.from({ length: 8 }, (_, i) =>
      box({ id: `n${i}`, label: `N${i}`, rect: [0, 250, 100, 280], value: "x", note: "Check it." }),
    );
    const { container } = render(<FormReview pages={[short]} boxes={many} notes="" onDownload={vi.fn()} />);
    const tops = [...container.querySelectorAll<HTMLElement>(".fr-note")].map((n) => ({
      top: parseFloat(n.style.top),
      left: parseFloat(n.style.left),
    }));
    const pageBottom = 300 + 24;
    const under = tops.filter((t) => t.top >= pageBottom);
    expect(under.length).toBeGreaterThan(0);
    // Laid out across the width under the page, not one long column.
    expect(new Set(under.map((t) => t.left)).size).toBeGreaterThan(1);
    // The margin column stops at the page.
    expect(tops.filter((t) => t.top < pageBottom).every((t) => t.top < 300)).toBe(true);
  });
});

describe("splitNotes", () => {
  test("cuts out each quoted source, case-insensitively", () => {
    const segs = splitNotes("Seen today. DX: acute tonsillitis. Review.", [box({ source: "Dx: Acute tonsillitis" })]);
    expect(segs).toEqual([
      { text: "Seen today. ", keys: [] },
      { text: "DX: acute tonsillitis", keys: ["Dx: Acute tonsillitis"] },
      { text: ". Review.", keys: [] },
    ]);
  });

  test("a source the notes do not contain highlights nothing", () => {
    expect(splitNotes("Seen today.", [box({ source: "not in there" })])).toEqual([
      { text: "Seen today.", keys: [] },
    ]);
  });

  test("an answer from two sentences marks both, at the server's spans", () => {
    const notes = "Admitted 02/08. Seen daily. Discharged 04/08.";
    const segs = splitNotes(notes, [box({ id: "adm", spans: [[0, 14], [28, 44]] })]);
    expect(segs.filter((s) => s.keys.length).map((s) => s.text)).toEqual(["Admitted 02/08", "Discharged 04/08"]);
  });

  test("words two answers share name both", () => {
    const segs = splitNotes("Dx: tonsillitis.", [
      box({ id: "dx1", spans: [[0, 15]] }),
      box({ id: "dx2", spans: [[4, 15]] }),
    ]);
    expect(segs).toEqual([
      { text: "Dx: ", keys: ["#dx1"] },
      { text: "tonsillitis", keys: ["#dx1", "#dx2"] },
      { text: ".", keys: [] },
    ]);
  });
});

describe("signing", () => {
  const sign = box({ id: "sig", label: "Signature of physician", kind: "sign", who: "You sign here", signable: true });

  test("one click signs, a second takes it off, and nothing is signed without a click", async () => {
    const onDownload = vi.fn();
    const user = userEvent.setup();
    render(<FormReview pages={[page]} boxes={[sign]} notes="" signature="UE5H" onDownload={onDownload} />);
    const download = screen.getByRole("button", { name: /download/i });
    await user.click(download);
    expect(onDownload).toHaveBeenLastCalledWith({});

    const target = screen.getByRole("button", { name: /^Signature of physician/ });
    expect(target.querySelector("img")).toBeNull();
    await user.click(target);
    expect(target.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,UE5H");
    await user.click(download);
    expect(onDownload).toHaveBeenLastCalledWith({}, ["sig"]);

    await user.click(target);
    await user.click(download);
    expect(onDownload).toHaveBeenLastCalledWith({});
  });

  test("without a saved signature, or on anyone else's line, there is nothing to click", () => {
    render(<FormReview pages={[page]} boxes={[sign]} notes="" onDownload={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /^Signature of physician/ })).toBeNull();
    render(<FormReview pages={[page]} boxes={[box({ id: "p", label: "Patient line", kind: "sign", who: "Patient signs" })]} notes="" signature="UE5H" onDownload={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /^Patient line/ })).toBeNull();
  });
});
