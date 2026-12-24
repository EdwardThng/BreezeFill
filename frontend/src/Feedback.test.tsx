import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";

vi.mock("./api", () => ({
  extractNote: vi.fn(),
  formProof: vi.fn(),
  uploadForm: vi.fn(),
}));

import PatientForm from "./PatientForm";

// Synthetic only.
const NAME = "Synthetic Patient";
const NOTE = "Name: Synthetic Patient\nDOB: 14/03/1978\nNRIC: S7812345D\nSynthetic Patient seen 03/07/2026, acute tonsillitis.";

async function onNameScreen() {
  const user = userEvent.setup();
  render(<PatientForm onSubmit={vi.fn()} />);
  await user.click(screen.getByRole("radio", { name: /paste/i }));
  fireEvent.change(await screen.findByRole("textbox", { name: /clinical notes/i }), {target: {value: NOTE}});
  await user.click(screen.getAllByRole("button", { name: /^ok$/i })[0]);
  await screen.findByLabelText(/patient name/i);
  return user;
}

function shotOf(dialog: HTMLElement) {
  const shot = dialog.querySelector(".tf-shot") as HTMLElement;
  expect(shot).toBeTruthy();
  return shot;
}

function everythingIn(shot: HTMLElement) {
  const values = [...shot.querySelectorAll("input, textarea")].map(
    (el) => (el as HTMLInputElement).value,
  );
  return `${shot.textContent} ${shot.innerHTML} ${values.join(" ")}`;
}

describe("Help", () => {
  test("is always one click away", () => {
    render(<PatientForm onSubmit={vi.fn()} />);
    expect(screen.getByRole("button", { name: /help/i })).toBeTruthy();
  });

  test("opens a form with a picture of the screen and one question", async () => {
    const user = await onNameScreen();
    await user.click(screen.getByRole("button", { name: /help/i }));
    const dialog = screen.getByRole("dialog", { name: /what's wrong/i });
    expect(screen.getByRole("textbox", { name: /what's wrong/i })).toBeTruthy();
    // The positive case: the page itself is in the picture.
    expect(shotOf(dialog).textContent).toMatch(/what is the patient's name/i);
  });

  test("the picture has no patient name, note or date in it", async () => {
    const user = await onNameScreen();
    await user.click(screen.getByRole("button", { name: /help/i }));
    const all = everythingIn(shotOf(screen.getByRole("dialog")));
    expect(all).not.toContain("Synthetic");
    expect(all).not.toContain("tonsillitis");
    expect(all).not.toContain("S7812345D");
    expect(all).not.toContain("14/03/1978");
    expect(all).not.toContain("03/07/2026");
  });

  test("the picture does not take over the page's labels", async () => {
    const user = await onNameScreen();
    await user.click(screen.getByRole("button", { name: /help/i }));
    expect(screen.getAllByLabelText(/patient name/i)).toHaveLength(1);
  });

  test("Send waits for an answer, then thanks", async () => {
    const user = await onNameScreen();
    await user.click(screen.getByRole("button", { name: /help/i }));
    const send = screen.getByRole("button", { name: /^send$/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await user.type(screen.getByRole("textbox", { name: /what's wrong/i }), "The name box is cut off");
    await user.click(send);
    expect(screen.getByRole("heading", { name: /we'll fix it/i })).toBeTruthy();
  });

  test("closing keeps everything typed", async () => {
    const user = await onNameScreen();
    await user.click(screen.getByRole("button", { name: /help/i }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByLabelText(/patient name/i) as HTMLInputElement).value).toBe(NAME);
  });

  test("typing A or B in the Help box does not pick a notes option", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: /help/i }));
    await user.type(screen.getByRole("textbox", { name: /what's wrong/i }), "a b");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("heading", { name: /how do you have/i })).toBeTruthy();
  });
});
