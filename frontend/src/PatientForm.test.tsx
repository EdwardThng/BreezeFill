/**
 * The PDF claim flow, one question per screen: how the notes arrive, the
 * notes, the patient's name and date of birth beside the notes, the blank form.
 *
 * The properties worth pinning are the ones that would be invisible if they
 * broke — a wait that claims to be finished before it is, an attached document
 * that silently replaced a pasted note, one unreadable scan costing the other
 * three, Enter in the notes box skipping the question, or a patient detail
 * sent that nobody typed.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("./api", () => ({
  uploadForm: vi.fn(),
  extractNote: vi.fn(),
  formProof: vi.fn(),
}));

import { extractNote, formProof, uploadForm } from "./api";
import PatientForm, { estimateText } from "./PatientForm";

const pdf = (name = "blank_form.pdf") =>
  new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], name, {
    type: "application/pdf",
  });

function uploaded(over = {}) {
  return {
    form_id: `upload_${"a".repeat(32)}`,
    display_name: "GHS claim form",
    known: false,
    fill_mode: "acroform",
    schema: { form_id: `upload_${"a".repeat(32)}`, fill_mode: "acroform", fields: [] },
    fields: [
      {
        id: "diagnosis",
        label: "Diagnosis",
        description: null,
        type: "text",
        options: [],
        source: "llm",
      },
    ],
    ...over,
  };
}

type User = ReturnType<typeof userEvent.setup>;

const HEADER = "Name: Synthetic Patient\nDOB: 14/03/1978\nNRIC: S7812345D";
const NOTE = HEADER + "\nSynthetic Patient seen 03/07/2026, acute tonsillitis.";
const formInput = () => screen.getByLabelText(/^blank form \(pdf\)/i);
const ok = () => screen.getAllByRole("button", { name: /^(ok|fill the form)$/i })[0];
const title = (re: RegExp) => screen.findByRole("heading", { name: re });

beforeEach(() => {
  vi.mocked(uploadForm).mockReset();
  vi.mocked(extractNote).mockReset();
  vi.mocked(formProof).mockReset();
});

async function pasteNotes(user: User, text = NOTE) {
  await user.click(screen.getByRole("radio", { name: /paste/i }));
  const textarea = await screen.findByRole("textbox", { name: /clinical notes/i });
  if (text.includes("{Enter}")) await user.type(textarea, text);
  else fireEvent.change(textarea, { target: { value: text } });
}

/** Notes pasted, name and date of birth typed: on the blank-form screen. */
async function toFormScreen(user: User) {
  await pasteNotes(user);
  await user.click(ok());
  expect((await screen.findByLabelText(/patient name/i) as HTMLInputElement).value).toBe("Synthetic Patient");
  await user.click(ok());
  expect((await screen.findByLabelText(/date of birth/i) as HTMLInputElement).value).toBe("14/03/1978");
  await user.click(ok());
  await title(/upload the insurance form/i);
}

async function sendForm(user: User, over = {}, file = pdf()) {
  vi.mocked(uploadForm).mockResolvedValue(uploaded(over) as never);
  await user.upload(formInput(), file);
  // A known form's steps are held long enough to read: allow for them.
  return screen.findByText(/questions found/i, {}, { timeout: 3000 });
}

describe("one question per screen, notes first", () => {
  test("it opens on how the notes arrive, and only that", () => {
    render(<PatientForm onSubmit={vi.fn()} />);
    expect(screen.getByRole("heading", { name: /how do you have/i })).toBeTruthy();
    expect(screen.queryByLabelText(/patient name/i)).toBeNull();
    expect(screen.queryByLabelText(/^blank form/i)).toBeNull();
  });

  test("moving on without an answer says what is missing", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(ok());
    expect(screen.getByRole("alert").textContent).toMatch(/choose one/i);
  });

  test("picking a way moves on by itself", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /paste/i }));
    expect(await title(/paste the consultation notes/i)).toBeTruthy();
  });

  test("the letter keys pick", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.keyboard("b");
    expect(await title(/upload the notes/i)).toBeTruthy();
  });

  test("Enter in the notes box is a new line, not the next question", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user, "Line one{Enter}Line two");
    await new Promise((r) => setTimeout(r, 400));
    expect(screen.getByRole("heading", { name: /paste the consultation notes/i })).toBeTruthy();
    const box = screen.getByRole("textbox", { name: /clinical notes/i });
    expect((box as HTMLTextAreaElement).value).toBe("Line one\nLine two");
  });

  test("Enter moves on from a typed answer", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user);
    await user.click(ok());
    await user.type(await screen.findByLabelText(/patient name/i), "Synthetic Patient{Enter}");
    expect(await title(/date of birth/i)).toBeTruthy();
  });

  test("Back returns to the previous question with its answer kept", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user);
    await user.click(ok());
    await screen.findByLabelText(/patient name/i);

    await user.click(screen.getAllByRole("button", { name: /previous question/i })[0]);
    const box = await screen.findByRole("textbox", { name: /clinical notes/i });
    expect((box as HTMLTextAreaElement).value).toBe(NOTE);
  });
});

describe("how far along", () => {
  test("it says which question of how many, and the percentage done", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    expect(screen.getByText("Question 1 of 5")).toBeTruthy();
    expect(screen.getByText("0%")).toBeTruthy();

    await user.click(screen.getByRole("radio", { name: /paste/i }));
    expect(await screen.findByText("Question 2 of 5")).toBeTruthy();
    expect(screen.getByText("20%")).toBeTruthy();
  });

  test("while filling, everything is answered", () => {
    render(<PatientForm onSubmit={vi.fn()} busy />);
    expect(screen.getByText("100%")).toBeTruthy();
  });
});

describe("the notes", () => {
  test("uploading says more than one PDF is fine", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);
    expect(screen.getByText(/more than one pdf/i)).toBeTruthy();
    expect((screen.getByLabelText(/documents \(pdf\)/i) as HTMLInputElement).multiple).toBe(true);
  });

  test("changing the way keeps what was already entered", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user);
    await user.click(screen.getByRole("button", { name: /a different way/i }));
    await title(/how do you have/i);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    const box = await screen.findByRole("textbox", { name: /what was read/i });
    expect((box as HTMLTextAreaElement).value).toBe(NOTE);
  });

  test("several documents are read, appended, and listed by name", async () => {
    vi.mocked(extractNote)
      .mockResolvedValueOnce("Discharge summary text.")
      .mockResolvedValueOnce("Operation record text.");
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);

    await user.upload(screen.getByLabelText(/documents \(pdf\)/i), [
      pdf("discharge.pdf"),
      pdf("op.pdf"),
    ]);
    const box = await screen.findByRole("textbox", { name: /what was read/i });
    await waitFor(() =>
      expect((box as HTMLTextAreaElement).value).toBe(
        "Discharge summary text.\n\nOperation record text.",
      ),
    );
    expect(screen.getByText("discharge.pdf")).toBeTruthy();
    expect(screen.getByText("op.pdf")).toBeTruthy();
  });

  test("one unreadable document does not cost the others", async () => {
    vi.mocked(extractNote)
      .mockRejectedValueOnce(new Error("no text layer"))
      .mockResolvedValueOnce("Referral text.");
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);

    await user.upload(screen.getByLabelText(/documents \(pdf\)/i), [
      pdf("scan.pdf"),
      pdf("referral.pdf"),
    ]);
    expect(await screen.findByText(/scan\.pdf: no text layer/)).toBeTruthy();
    const box = await screen.findByRole("textbox", { name: /what was read/i });
    expect((box as HTMLTextAreaElement).value).toBe("Referral text.");
  });
});

describe("getting the notes in", () => {
  test("pasting on the first screen takes the notes and moves on", async () => {
    render(<PatientForm onSubmit={vi.fn()} />);
    fireEvent.paste(document.body, { clipboardData: { getData: () => NOTE } });
    const box = await screen.findByRole("textbox", { name: /clinical notes/i });
    expect((box as HTMLTextAreaElement).value).toBe(NOTE);
  });

  test("a paste while the Help box is open is not taken as notes", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: /help/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.paste(dialog, { clipboardData: { getData: () => NOTE } });
    await new Promise((r) => setTimeout(r, 600));
    expect(screen.queryByRole("textbox", { name: /clinical notes/i })).toBeNull();
  });

  test("pasting on the upload screen adds the text to what is read", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);
    fireEvent.paste(document.body, { clipboardData: { getData: () => NOTE } });
    const box = await screen.findByRole("textbox", { name: /what was read/i });
    expect((box as HTMLTextAreaElement).value).toBe(NOTE);
  });

  test("the upload screen has one button until a document is read", async () => {
    vi.mocked(extractNote).mockResolvedValueOnce("Discharge summary text.");
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);
    expect(screen.queryByRole("button", { name: /^ok$/i })).toBeNull();
    await user.upload(screen.getByLabelText(/documents \(pdf\)/i), pdf("discharge.pdf"));
    expect((await screen.findAllByRole("button", { name: /^ok$/i })).length).toBeGreaterThan(0);
  });

  test("a document can be taken out again, with its text", async () => {
    vi.mocked(extractNote)
      .mockResolvedValueOnce("Discharge summary text.")
      .mockResolvedValueOnce("Wrong patient text.");
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);
    await user.upload(screen.getByLabelText(/documents \(pdf\)/i), [
      pdf("discharge.pdf"),
      pdf("wrong.pdf"),
    ]);
    await user.click(await screen.findByRole("button", { name: /remove wrong\.pdf/i }));
    const box = screen.getByRole("textbox", { name: /what was read/i });
    expect((box as HTMLTextAreaElement).value).toBe("Discharge summary text.");
    expect(screen.queryByText("wrong.pdf")).toBeNull();
    expect(screen.getByText("discharge.pdf")).toBeTruthy();
  });

  test("the same document twice is read once", async () => {
    vi.mocked(extractNote).mockResolvedValue("Discharge summary text.");
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);
    await user.upload(screen.getByLabelText(/documents \(pdf\)/i), pdf("discharge.pdf"));
    await screen.findByText("discharge.pdf");
    await user.upload(screen.getByLabelText(/documents \(pdf\)/i), pdf("discharge.pdf"));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    const box = screen.getByRole("textbox", { name: /what was read/i });
    expect((box as HTMLTextAreaElement).value).toBe("Discharge summary text.");
    expect(screen.getAllByText("discharge.pdf")).toHaveLength(1);
  });
});

describe("an uploaded document's own pages", () => {
  async function uploadThenName(user: User, onSubmit = vi.fn()) {
    vi.mocked(extractNote).mockResolvedValueOnce(HEADER + "\nDischarge summary text.");
    render(<PatientForm onSubmit={onSubmit} />);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    await title(/upload the notes/i);
    await user.upload(screen.getByLabelText(/documents \(pdf\)/i), pdf("discharge.pdf"));
    await screen.findByText("discharge.pdf");
    await user.click(ok());
    await screen.findByLabelText(/patient name/i);
  }

  test("the notes beside the name still carry the words where pages cannot be drawn", async () => {
    const user = userEvent.setup();
    await uploadThenName(user);
    const panel = screen.getByRole("complementary", { name: /the notes/i });
    expect(panel.textContent).toContain("Discharge summary text.");
  });

  test("the notes beside the name are blanked in a Help screenshot", async () => {
    const user = userEvent.setup();
    await uploadThenName(user);
    const panel = screen.getByRole("complementary", { name: /the notes/i });
    expect(panel.querySelector("[data-phi]")).toBeTruthy();
  });

  test("the file itself goes on to the review, so its pages can be shown there", async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    await uploadThenName(user, onSubmit);
    expect((screen.getByLabelText(/patient name/i) as HTMLInputElement).value).toBe("Synthetic Patient");
    await user.click(ok());
    expect((await screen.findByLabelText(/date of birth/i) as HTMLInputElement).value).toBe("14/03/1978");
    await user.click(ok());
    await title(/upload the insurance form/i);
    await sendForm(user);
    await user.click(ok());
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const docs = onSubmit.mock.calls[0][3];
    expect(docs).toHaveLength(1);
    expect(docs[0].name).toBe("discharge.pdf");
    expect(docs[0].text).toBe(HEADER + "\nDischarge summary text.");
    expect(docs[0].file).toBeInstanceOf(File);
  });
});

describe("name and date of birth, beside the notes", () => {
  test("the notes are on screen while the name is typed", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user);
    await user.click(ok());
    await screen.findByLabelText(/patient name/i);
    const panel = screen.getByRole("complementary", { name: /the notes/i });
    expect(panel.textContent).toContain("acute tonsillitis");
  });

  test("the notes light up the name as it is typed, and its label before", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user, "Patient: Synthetic Person\nDOB: 14/03/1978\nNRIC: S7812345D\nSynthetic Person seen today.");
    await user.click(ok());
    await screen.findByLabelText(/patient name/i);
    const lit = () =>
      [...screen.getByRole("complementary", { name: /the notes/i }).querySelectorAll("mark.is-on")].map(
        (m) => m.textContent,
      );
    await user.clear(screen.getByLabelText(/patient name/i));
    expect(lit()).toEqual(["Patient:"]);
    await user.type(screen.getByLabelText(/patient name/i), "synthetic person");
    expect(lit()).toEqual(["Synthetic Person", "Synthetic Person"]);
  });

  test("the notes stay on screen for the date of birth", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user);
    await user.click(ok());
    expect((await screen.findByLabelText(/patient name/i) as HTMLInputElement).value).toBe("Synthetic Patient");
    await user.click(ok());
    await screen.findByLabelText(/date of birth/i);
    expect(screen.getByRole("complementary", { name: /the notes/i })).toBeTruthy();
  });

  test("name is required", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user);
    await user.click(ok());
    await user.clear(await screen.findByLabelText(/patient name/i));
    await user.click(ok());
    expect(screen.getByRole("alert").textContent).toMatch(/fill this in/i);
  });

  async function typeDob(user: User, value: string) {
    await pasteNotes(user);
    await user.click(ok());
    expect((await screen.findByLabelText(/patient name/i) as HTMLInputElement).value).toBe("Synthetic Patient");
    await user.click(ok());
    fireEvent.change(await screen.findByLabelText(/date of birth/i), {target:{value}});
    await user.click(ok());
  }

  test("a year with a digit missing does not pass", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await typeDob(user, "21/09/0197");
    expect(screen.getByRole("alert").textContent).toMatch(/check the year/i);
    expect(screen.queryByRole("heading", { name: /upload the insurance form/i })).toBeNull();
  });

  test("a date of birth in the future does not pass", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await typeDob(user, "01/01/2999");
    expect(screen.getByRole("alert").textContent).toMatch(/future/i);
  });

  test("a real date of birth passes", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await typeDob(user, "21/09/1987");
    expect(await title(/upload the insurance form/i)).toBeTruthy();
  });

  test("the date of birth is typed day first, and the slashes come by themselves", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await pasteNotes(user);
    await user.click(ok());
    await screen.findByLabelText(/patient name/i);
    await user.click(ok());
    const box = (await screen.findByLabelText(/date of birth/i)) as HTMLInputElement;
    expect(box.type).toBe("text");
    expect(box.placeholder).toBe("DD/MM/YYYY");
    await user.clear(box);
    await user.type(box, "21091987");
    expect(box.value).toBe("21/09/1987");
  });

  test("a day that does not exist does not pass", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await typeDob(user, "31/02/1987");
    expect(screen.getByRole("alert").textContent).toMatch(/isn't a real date/i);
  });

  test("a date with digits missing does not pass", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await typeDob(user, "21/09/19");
    expect(screen.getByRole("alert").textContent).toMatch(/DD\/MM\/YYYY/);
  });

  test("nothing else about the patient is asked for", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    for (const label of [/nric/i, /phone/i, /address/i, /policy/i, /insurer/i]) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
  });
});

describe("the blank form, last", () => {
  test("one button until a form is chosen", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    expect(screen.queryByRole("button", { name: /fill the form/i })).toBeNull();
    await sendForm(user);
    expect(screen.getAllByRole("button", { name: /fill the form/i }).length).toBeGreaterThan(0);
  });

  test("what came back is reported, with how many questions", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await sendForm(user);
    expect(screen.getByText(/GHS claim form/)).toBeTruthy();
    expect(screen.getByText(/1 questions found/)).toBeTruthy();
  });

  test("a form the server already knew says so", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await sendForm(user, { known: true });
    expect(screen.getByText(/already in our bank/i)).toBeTruthy();
  });

  test("the card itself swaps in a different form", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await sendForm(user);
    vi.mocked(uploadForm).mockResolvedValue(uploaded({ display_name: "Second form" }) as never);
    await user.upload(screen.getByLabelText(/change the blank form/i), pdf("second.pdf"));
    expect(await screen.findByText(/second form/i, {}, { timeout: 3000 })).toBeTruthy();
  });

  test("no insurer is asked for, and none is guessed from the filename", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await sendForm(user, {}, pdf("great_eastern_claim.pdf"));
    expect(vi.mocked(uploadForm).mock.calls[0][1]).toBe("");
  });

  test("a refusal from the server is shown rather than swallowed", async () => {
    vi.mocked(uploadForm).mockRejectedValue(new Error("That PDF is password-protected."));
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await user.upload(formInput(), pdf());
    expect(await screen.findByText(/password-protected/i)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(formInput()).toBeTruthy();
  });
});

describe("what the doctor sees while the form is being read", () => {
  test("a new form shows the server's stages, not a bare spinner", async () => {
    vi.mocked(uploadForm).mockImplementation((_f, _i, onPhase) => {
      onPhase?.("checking");
      onPhase?.("new");
      return new Promise(() => {});
    });
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await user.upload(formInput(), pdf());
    expect(await screen.findByText(/reading every page/i)).toBeTruthy();
    expect(screen.getByText(/finding the boxes/i)).toBeTruthy();
  });

  test("a known form shows the short sequence instead", async () => {
    vi.mocked(uploadForm).mockImplementation((_f, _i, onPhase) => {
      onPhase?.("checking");
      onPhase?.("known");
      return new Promise(() => {});
    });
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await user.upload(formInput(), pdf());
    expect(await screen.findByText(/found it/i)).toBeTruthy();
    expect(screen.queryByText(/finding the boxes/i)).toBeNull();
  });

  test("the last step is never shown done before the answer arrives", async () => {
    vi.mocked(uploadForm).mockImplementation((_f, _i, onPhase) => {
      onPhase?.("new");
      return new Promise(() => {});
    });
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await user.upload(formInput(), pdf());
    const lastStep = await screen.findByText(/checking everything lines up/i);
    expect(lastStep.className).not.toContain("is-done");
  });

  test("you cannot finish while it reads", async () => {
    vi.mocked(uploadForm).mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await user.upload(formInput(), pdf());
    // No form is read yet, so there is no button to finish with at all.
    expect(screen.queryByRole("button", { name: /fill the form/i })).toBeNull();
  });
});

describe("filling", () => {
  async function complete(onSubmit: ReturnType<typeof vi.fn>, over = {}) {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={onSubmit} />);
    await toFormScreen(user);
    await sendForm(user, over);
    await user.click(ok());
  }

  test("a complete claim reaches onSubmit with only what was typed", async () => {
    const onSubmit = vi.fn();
    await complete(onSubmit);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const [formId, patient] = onSubmit.mock.calls[0];
    expect(formId).toBe(uploaded().form_id);
    expect(patient).toMatchObject({
      full_name: "Synthetic Patient",
      dob: "1978-03-14",
      nric: null,
      phone: null,
      address: null,
      policy_number: null,
      insurer: "",
    });
    expect(patient.clinical_text).toContain("acute tonsillitis");
  });

  test("an uploaded form sends its schema and the file back", async () => {
    const onSubmit = vi.fn();
    await complete(onSubmit);
    const carried = onSubmit.mock.calls[0][2];
    expect(carried.schema).toEqual(uploaded().schema);
    expect(carried.blankForm.name).toBe("blank_form.pdf");
  });

  test("a curated form retains the local blank for export", async () => {
    const onSubmit = vi.fn();
    await complete(onSubmit, { schema: null });
    const carried = onSubmit.mock.calls[0][2];
    expect(carried.schema).toBeNull();
    expect(carried.blankForm.name).toBe("blank_form.pdf");
  });

  test("the insurer the form names travels with it, for the download's file name", async () => {
    const onSubmit = vi.fn();
    await complete(onSubmit, { insurer: "AIA", schema: null });
    expect(onSubmit.mock.calls[0][2].insurer).toBe("AIA");
  });

  test("while mapping, timed steps replace the question", () => {
    render(<PatientForm onSubmit={vi.fn()} busy />);
    expect(screen.getByRole("heading", { name: /filling in the form/i })).toBeTruthy();
    expect(screen.getByText(/removing the patient's name/i)).toBeTruthy();
  });

  test("the wait says how long it usually takes", () => {
    render(<PatientForm onSubmit={vi.fn()} busy />);
    expect(screen.getByText(/usually under a minute/i)).toBeTruthy();
  });

  test("past the usual time it says it is still working, not just spinning", () => {
    vi.useFakeTimers();
    try {
      render(<PatientForm onSubmit={vi.fn()} busy />);
      // A step's timer is set after the one before it renders, so step through.
      for (let i = 0; i < 60; i++) act(() => vi.advanceTimersByTime(5_000));
      expect(screen.getByText(/longer than usual.*still working/i)).toBeTruthy();
      // Every step before the last has been ticked off by then.
      expect(screen.getAllByText("✓")).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  test("estimates read in minutes past one minute", () => {
    expect(estimateText(40_000)).toBe("Usually under a minute.");
    expect(estimateText(110_000)).toBe("Usually about 2 minutes.");
  });

  test("a mapping failure is shown on the last question, and can be retried", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PatientForm onSubmit={vi.fn()} />);
    await toFormScreen(user);
    await sendForm(user);

    rerender(<PatientForm onSubmit={vi.fn()} busy />);
    rerender(<PatientForm onSubmit={vi.fn()} error="LLM call failed" />);
    expect(screen.getByRole("alert").textContent).toContain("LLM call failed");
    expect(screen.getByText(/GHS claim form/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /fill the form/i }).length).toBeGreaterThan(0);
  });
});

test("typing while a question slides away does not change the answer just given", async () => {
  // No matchMedia in jsdom, so the slide runs here.
  const user = userEvent.setup();
  render(<PatientForm onSubmit={vi.fn()} />);
  await pasteNotes(user);
  await user.click(ok());
  const notes = screen.getByRole("textbox", { name: /clinical notes/i }) as HTMLTextAreaElement;
  fireEvent.change(notes, { target: { value: NOTE + "Syn" } });
  expect(notes.value).toBe(NOTE);

  const name = (await screen.findByLabelText(/patient name/i)) as HTMLInputElement;
  await user.type(name, "{Enter}");
  fireEvent.change(name, { target: { value: "Synthetic Patient14" } });
  expect(name.value).toBe("Synthetic Patient");

  const dob = (await screen.findByLabelText(/date of birth/i)) as HTMLInputElement;
  await user.type(dob, "{Enter}");
  fireEvent.change(dob, { target: { value: "14/03/1979" } });
  expect(dob.value).toBe("14/03/1978");
});

test("conflicting patient headers stay editable before blank-form ingest or mapping", async () => {
  const user = userEvent.setup();
  const submit = vi.fn();
  render(<PatientForm onSubmit={submit} />);
  await pasteNotes(user, NOTE + "\nDOB: 12/05/1979");
  await user.click(ok());
  expect(screen.getByRole("alert").textContent).toMatch(/conflicting details/i);
  const textarea = screen.getByRole("textbox", {name:/clinical notes/i});
  expect((textarea as HTMLTextAreaElement).value).toContain("12/05/1979");
  expect(uploadForm).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(textarea, {target:{value:NOTE}});
  await user.click(ok());
  expect((await screen.findByLabelText(/patient name/i) as HTMLInputElement).value).toBe("Synthetic Patient");
});
