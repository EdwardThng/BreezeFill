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
