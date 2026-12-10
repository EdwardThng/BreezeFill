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

describe("splitNotes", () => {
  test("cuts out each quoted source, case-insensitively", () => {
    const segs = splitNotes("Seen today. DX: acute tonsillitis. Review.", [box({ source: "Dx: Acute tonsillitis" })]);
    expect(segs).toEqual([
      { text: "Seen today. ", source: null },
      { text: "DX: acute tonsillitis", source: "Dx: Acute tonsillitis" },
      { text: ". Review.", source: null },
    ]);
  });

  test("a source the notes do not contain highlights nothing", () => {
    expect(splitNotes("Seen today.", [box({ source: "not in there" })])).toEqual([
      { text: "Seen today.", source: null },
    ]);
  });
});
