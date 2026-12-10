/**
 * The PDF claim flow, one question per screen: the blank form, how the notes
 * arrive, the notes, the patient's name, their date of birth.
 *
 * The properties worth pinning are the ones that would be invisible if they
 * broke — a wait that claims to be finished before it is, an attached document
 * that silently replaced a pasted note, one unreadable scan costing the other
 * three, Enter in the notes box skipping the question, or a patient detail
 * sent that nobody typed.
 */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("./api", () => ({
  uploadForm: vi.fn(),
  extractNote: vi.fn(),
  formProof: vi.fn(),
}));

import { extractNote, formProof, uploadForm } from "./api";
import PatientForm from "./PatientForm";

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

const formInput = () => screen.getByLabelText(/blank form \(pdf\)/i);
const ok = () => screen.getAllByRole("button", { name: /^ok$/i })[0];
const title = (re: RegExp) => screen.findByRole("heading", { name: re });

beforeEach(() => {
  vi.mocked(uploadForm).mockReset();
  vi.mocked(extractNote).mockReset();
  vi.mocked(formProof).mockReset();
});

async function sendForm(user: User, over = {}, file = pdf()) {
  vi.mocked(uploadForm).mockResolvedValue(uploaded(over) as never);
  await user.upload(formInput(), file);
  // A known form's steps are held long enough to read: allow for them.
  return screen.findByText(/questions found/i, {}, { timeout: 3000 });
}

/** Form uploaded, notes pasted, name and date of birth typed; not submitted. */
async function toLastQuestion(user: User, over = {}) {
  await sendForm(user, over);
  await user.click(ok());
  await title(/how do you have/i);
  await user.click(screen.getByRole("radio", { name: /paste/i }));
  await user.type(
    await screen.findByRole("textbox", { name: /clinical notes/i }),
    "Seen 03/07/2026, acute tonsillitis.",
  );
  await user.click(ok());
  await user.type(await screen.findByLabelText(/patient name/i), "Synthetic Patient");
  await user.click(ok());
  await user.type(await screen.findByLabelText(/date of birth/i), "1978-03-14");
}

describe("one question per screen", () => {
  test("it opens on the blank form, and only that", () => {
    render(<PatientForm onSubmit={vi.fn()} />);
    expect(screen.getByRole("heading", { name: /blank insurance form/i })).toBeTruthy();
    expect(formInput()).toBeTruthy();
    expect(screen.queryByLabelText(/patient name/i)).toBeNull();
  });

  test("moving on without an answer says what is missing", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.click(ok());
    expect(screen.getByRole("alert").textContent).toMatch(/upload the blank form/i);
  });

  test("Back returns to the previous question with its answer kept", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user);
    await user.click(ok());
    await title(/how do you have/i);

    await user.click(screen.getAllByRole("button", { name: /previous question/i })[0]);
    await title(/blank insurance form/i);
    expect(screen.getByText(/GHS claim form/)).toBeTruthy();
  });

  test("Enter moves on from a text answer", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user);
    await user.keyboard("{Enter}");
    expect(await title(/how do you have/i)).toBeTruthy();
  });

  test("Enter in the notes box is a new line, not the next question", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user);
    await user.click(ok());
    await title(/how do you have/i);
    await user.click(screen.getByRole("radio", { name: /paste/i }));
    const box = await screen.findByRole("textbox", { name: /clinical notes/i });

    await user.type(box, "Line one{Enter}Line two");
    await new Promise((r) => setTimeout(r, 400));
    expect(screen.getByRole("heading", { name: /paste the consultation notes/i })).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe("Line one\nLine two");
  });
});

describe("question 1 — the blank form", () => {
  test("what came back is reported, with how many questions", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user);
    expect(screen.getByText(/GHS claim form/)).toBeTruthy();
    expect(screen.getByText(/1 questions found/)).toBeTruthy();
  });

  test("a form the server already knew says so", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user, { known: true });
    expect(screen.getByText(/already in our bank/i)).toBeTruthy();
  });

  test("the wrong form can be backed out of", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user);
    await user.click(screen.getByRole("button", { name: /use a different form/i }));
    expect(formInput()).toBeTruthy();
    expect(screen.queryByText(/questions found/i)).toBeNull();
  });

  test("no insurer is asked for, and none is guessed from the filename", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    expect(screen.queryByLabelText(/insurer/i)).toBeNull();
    await sendForm(user, {}, pdf("great_eastern_claim.pdf"));
    expect(vi.mocked(uploadForm).mock.calls[0][1]).toBe("");
  });

  test("the doctor is told to send the empty form", () => {
    render(<PatientForm onSubmit={vi.fn()} />);
    expect(screen.getByText(/not one you've filled in/i)).toBeTruthy();
  });

  test("a refusal from the server is shown rather than swallowed", async () => {
    vi.mocked(uploadForm).mockRejectedValue(new Error("That PDF is password-protected."));
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.upload(formInput(), pdf());
    expect(await screen.findByText(/password-protected/i)).toBeTruthy();
    // The steps are cleared and the picker is back for another try.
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
    await user.upload(formInput(), pdf());

    expect(await screen.findByText(/reading every page/i)).toBeTruthy();
    expect(screen.getByText(/finding the boxes/i)).toBeTruthy();
    expect(screen.getByText(/what each box asks/i)).toBeTruthy();
  });

  test("a known form shows the short sequence instead", async () => {
    vi.mocked(uploadForm).mockImplementation((_f, _i, onPhase) => {
      onPhase?.("checking");
      onPhase?.("known");
      return new Promise(() => {});
    });
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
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
    await user.upload(formInput(), pdf());

    const lastStep = await screen.findByText(/checking everything lines up/i);
    expect(lastStep.className).not.toContain("is-done");
    expect(screen.queryByText(/questions found/i)).toBeNull();
  });

  test("you cannot move on while it reads", async () => {
    vi.mocked(uploadForm).mockImplementation(() => new Promise(() => {}));
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await user.upload(formInput(), pdf());
    expect((ok() as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("questions 2 and 3 — the notes", () => {
  async function toChoice(user: User) {
    await sendForm(user);
    await user.click(ok());
    await title(/how do you have/i);
  }

  test("picking a way moves on by itself", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toChoice(user);
    await user.click(screen.getByRole("radio", { name: /paste/i }));
    expect(await title(/paste the consultation notes/i)).toBeTruthy();
  });

  test("the letter keys pick", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toChoice(user);
    await user.keyboard("b");
    expect(await title(/upload the notes/i)).toBeTruthy();
  });

  test("changing the way keeps what was already entered", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toChoice(user);
    await user.click(screen.getByRole("radio", { name: /paste/i }));
    await user.type(
      await screen.findByRole("textbox", { name: /clinical notes/i }),
      "Seen 03/07/2026.",
    );

    await user.click(screen.getByRole("button", { name: /a different way/i }));
    await title(/how do you have/i);
    await user.click(screen.getByRole("radio", { name: /upload/i }));
    const box = await screen.findByRole("textbox", { name: /what was read/i });
    expect((box as HTMLTextAreaElement).value).toBe("Seen 03/07/2026.");
  });

  test("several documents are read, appended, and listed by name", async () => {
    vi.mocked(extractNote)
      .mockResolvedValueOnce("Discharge summary text.")
      .mockResolvedValueOnce("Operation record text.");
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toChoice(user);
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
    await toChoice(user);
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

describe("checking where the boxes are, on a form read from a scan", () => {
  test("a scanned form offers the check", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user, { fill_mode: "overlay" });
    expect(screen.getByText(/this form is a scan/i)).toBeTruthy();
  });

  test("a fillable form does not offer it", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user, { fill_mode: "acroform" });
    expect(screen.queryByText(/this form is a scan/i)).toBeNull();
  });

  test("the proof sheet opens in a tab, for the form that was uploaded", async () => {
    vi.mocked(formProof).mockResolvedValue(new Blob(["%PDF-"], { type: "application/pdf" }));
    globalThis.URL.createObjectURL = vi.fn(() => "blob:proof");
    globalThis.URL.revokeObjectURL = vi.fn();
    const open = vi.fn();
    vi.stubGlobal("open", open);

    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user, { fill_mode: "overlay" });
    await user.click(screen.getByRole("button", { name: /where the answers will go/i }));

    await waitFor(() => expect(formProof).toHaveBeenCalledWith(uploaded().form_id));
    expect(open).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("questions 4 and 5 — who the claim is for", () => {
  test("name and date of birth are both required", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await sendForm(user);
    await user.click(ok());
    await title(/how do you have/i);
    await user.click(screen.getByRole("radio", { name: /paste/i }));
    await user.type(await screen.findByRole("textbox", { name: /clinical notes/i }), "Note.");
    await user.click(ok());
    await screen.findByLabelText(/patient name/i);

    await user.click(ok());
    expect(screen.getByRole("alert").textContent).toMatch(/fill this in/i);
  });

  test("nothing else about the patient is asked for", async () => {
    const user = userEvent.setup();
    render(<PatientForm onSubmit={vi.fn()} />);
    await toLastQuestion(user);
    for (const label of [/nric/i, /phone/i, /address/i, /policy/i, /insurer/i]) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
  });

  test("a complete claim reaches onSubmit with only what was typed", async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<PatientForm onSubmit={onSubmit} />);
    await toLastQuestion(user);
    await user.click(screen.getAllByRole("button", { name: /fill the form/i })[0]);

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

  test("while mapping, timed steps replace the question", () => {
    render(<PatientForm onSubmit={vi.fn()} busy />);
    expect(screen.getByRole("heading", { name: /filling in the form/i })).toBeTruthy();
    expect(screen.getByText(/removing the patient's name/i)).toBeTruthy();
  });

  test("a mapping failure is shown on the last question, answers kept", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PatientForm onSubmit={vi.fn()} />);
    await toLastQuestion(user);

    rerender(<PatientForm onSubmit={vi.fn()} busy />);
    rerender(<PatientForm onSubmit={vi.fn()} error="LLM call failed" />);
    expect(screen.getByRole("alert").textContent).toContain("LLM call failed");
    // It can be retried with the mouse, not only with Enter.
    expect(screen.getAllByRole("button", { name: /fill the form/i }).length).toBeGreaterThan(0);
    expect((screen.getByLabelText(/date of birth/i) as HTMLInputElement).value).toBe(
      "1978-03-14",
    );
  });
});

describe("what has to travel with the claim", () => {
  test("an uploaded form sends its schema and the file back", async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<PatientForm onSubmit={onSubmit} />);
    await toLastQuestion(user);
    await user.click(screen.getAllByRole("button", { name: /fill the form/i })[0]);

    const carried = onSubmit.mock.calls[0][2];
    expect(carried.schema).toEqual(uploaded().schema);
    expect(carried.blankForm).toBeInstanceOf(File);
    expect(carried.blankForm.name).toBe("blank_form.pdf");
  });

  test("a form the repo already describes sends neither", async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<PatientForm onSubmit={onSubmit} />);
    await toLastQuestion(user, { schema: null });
    await user.click(screen.getAllByRole("button", { name: /fill the form/i })[0]);

    const carried = onSubmit.mock.calls[0][2];
    expect(carried.schema).toBeNull();
    expect(carried.blankForm).toBeNull();
  });
});
