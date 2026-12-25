/**
 * Saved forms, against a small in-memory server: closing BreezeFill halfway
 * loses nothing, finished forms can be opened again, and nothing readable
 * about the patient ever leaves the browser.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import App from "./App";
import FormReview, { type ReviewBox } from "./FormReview";
import { filledPdf, FormSaver, loadForm, openVault, type ReviewState, type Snapshot } from "./savedForms";

// Synthetic, as everywhere in this repo.
const NOTE = "Name: Synthetic Patient\nDOB: 01/02/1980\nNRIC: S0000000A\nSeen for cough.";
const KEY = btoa("k".repeat(32));

type Row = { id: string; status: string; summary: string; body: string; version: number; updated_at: string };
let rows: Map<string, Row>;
let files: Map<string, Uint8Array>;
let sent: string[];
let down: boolean;

beforeEach(() => {
  rows = new Map();
  files = new Map();
  sent = [];
  down = false;
  const storage = new Map([
    ["breezefill.session", JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 })],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const method = init?.method ?? "GET";
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (url === "/account") return json(200, { email: "d@example.com", username: "dr", paid: true, saves_forms: true });
    if (url === "/account/details") return json(200, null);
    if (!url.startsWith("/saved-forms")) return json(404, { detail: "unexpected" });
    if (down) return json(503, { detail: "Saved forms are unavailable just now." });
    if (url === "/saved-forms/key") return json(200, { owner: "u1", key: KEY });
    if (url === "/saved-forms") return json(200, [...rows.values()]);
    const [, , id, , name] = url.split("/");
    if (name) {
      const at = `${id}/${name}`;
      if (method === "PUT") {
        if (!rows.has(id)) return json(409, {});
        const data = new Uint8Array(init!.body as Uint8Array<ArrayBuffer>);
        sent.push(new TextDecoder("latin1").decode(data));
        files.set(at, data);
      } else if (method === "DELETE") files.delete(at);
      else return new Response(files.get(at) as Uint8Array<ArrayBuffer>);
      return new Response(null, { status: 204 });
    }
    if (method === "PUT") {
      sent.push(String(init!.body));
      const body = JSON.parse(String(init!.body));
      if ((rows.get(id)?.version ?? 0) !== body.version) return json(409, {});
      rows.set(id, { ...body, id, version: body.version + 1, updated_at: "2026-12-24T10:00:00Z" });
      return json(200, { version: body.version + 1 });
    }
    if (method === "DELETE") {
      rows.delete(id);
      for (const k of [...files.keys()]) if (k.startsWith(id)) files.delete(k);
      return new Response(null, { status: 204 });
    }
    return rows.has(id) ? json(200, rows.get(id)) : json(404, { detail: "That form is not in your account." });
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pdf = (text: string, name = "blank.pdf") => new File([text], name, { type: "application/pdf" });
const snapshot = (more: Partial<Snapshot> = {}): Snapshot => ({
  input: { screen: 4, mode: "paste", text: NOTE, name: "Synthetic Patient", dobText: "01/02/1980", form: null },
  blank: pdf("BLANK FORM"),
  docs: [{ name: "note.pdf", text: "Seen for cough.", file: pdf("NOTE PDF", "note.pdf") }],
  claim: null, review: null, rows: null, filled: null, ...more,
});
async function save(s: Snapshot, saver = new FormSaver()) {
  saver.update(s);
  await saver.flush();
  return saver;
}
const text = (f: File) =>
  new Promise((done) => {
    const r = new FileReader();
    r.onload = () => done(r.result);
    r.readAsText(f);
  });

test("closed halfway, then opened again: the same question, with the notes still there", async () => {
  const user = userEvent.setup();
  window.history.replaceState(null, "", "/app?new=1");
  const first = render(<App />);
  await user.click(await screen.findByRole("radio", { name: /Paste them/ }));
  fireEvent.change(await screen.findByLabelText("Clinical notes"), { target: { value: NOTE } });
  await user.click(screen.getAllByRole("button", { name: "OK" })[0]);
  await screen.findByLabelText("Patient name");
  // The logo leads to the forms: this one is saved, so nothing is lost.
  expect(screen.getByRole("link", { name: "BreezeFill" }).getAttribute("href")).toBe("/my-forms");
  await waitFor(() => expect(screen.getByText("Saved")).toBeDefined(), { timeout: 4000 });
  first.unmount(); // the tab is closed

  window.history.replaceState(null, "", "/app"); // and BreezeFill opened from scratch
  render(<App />);
  await screen.findByRole("heading", { name: "Unfinished" });
  expect(screen.getByText("Synthetic Patient")).toBeDefined();
  await user.click(screen.getByRole("link", { name: "Continue Synthetic Patient" }));
  expect(((await screen.findByLabelText("Patient name")) as HTMLInputElement).value).toBe("Synthetic Patient");
  await user.click(screen.getAllByRole("button", { name: "Previous question" })[0]);
  expect(((await screen.findByLabelText("Clinical notes")) as HTMLTextAreaElement).value).toBe(NOTE);
}, 20_000);

test("the PDFs come back too, and a file is uploaded once", async () => {
  const saver = await save(snapshot());
  expect(saver.status).toBe("saved");
  expect(files.size).toBe(2);
  const { snapshot: back, saver: again } = await loadForm(saver.id);
  expect(await text(back.blank!)).toBe("BLANK FORM");
  expect(await text(back.docs[0].file)).toBe("NOTE PDF");
  const names = [...files.keys()];
  await save({ ...back, docs: [] }, again);
  expect([...files.keys()]).toEqual([names[0]]); // the note taken out is gone from the server
});

test("nothing readable about the patient is sent", async () => {
  await save(snapshot({ filled: pdf("FILLED FOR Synthetic Patient", "AIA_Synthetic Patient.pdf") }));
  expect(sent.length).toBeGreaterThan(3);
  for (const body of sent) {
    for (const secret of ["Synthetic", "S0000000A", "cough", "1980", "BLANK FORM", "NOTE PDF", "note.pdf"]) {
      expect(body).not.toContain(secret);
      expect(body).not.toContain(btoa(secret).slice(0, 6));
    }
  }
});

test("a finished form is listed, downloads as it was, and is deleted only after a second click", async () => {
  const user = userEvent.setup();
  const saver = await save(snapshot({ filled: pdf("FILLED", "AIA_Synthetic Patient.pdf") }));
  const got = await filledPdf(await openVault(), saver.id);
  expect([got.name, await text(got)]).toEqual(["AIA_Synthetic Patient.pdf", "FILLED"]);

  window.history.replaceState(null, "", "/my-forms");
  render(<App />);
  const finished = await screen.findByRole("region", { name: "Finished" });
  expect(within(finished).getByRole("link", { name: "Open Synthetic Patient" }).getAttribute("href")).toBe(`/app?form=${saver.id}`);
  await user.click(within(finished).getByRole("button", { name: "Delete Synthetic Patient" }));
  expect(rows.size).toBe(1);
  await user.click(within(finished).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByText("Synthetic Patient")).toBeNull());
  expect([rows.size, files.size]).toEqual([0, 0]);
});

test("an older tab stops saving rather than undo newer work or a deletion", async () => {
  const saver = await save(snapshot());
  const { snapshot: back, saver: other } = await loadForm(saver.id);
  await save({ ...back, input: { ...back.input, name: "Newer" } }, other);
  await save(snapshot(), saver);
  expect(saver.status).toBe("conflict");
  expect((await loadForm(saver.id)).snapshot.input.name).toBe("Newer");
  rows.clear();
  await save(back, other);
  expect([other.status, rows.size]).toEqual(["conflict", 0]);
});

test("a save that fails says so and is tried again", async () => {
  down = true;
  const saver = await save(snapshot());
  expect([saver.status, saver.pending]).toEqual(["failed", true]);
  down = false;
  await saver.flush();
  expect([saver.status, saver.pending, rows.size]).toEqual(["saved", false, 1]);
});

const BOXES: ReviewBox[] = [
  { id: "dx", page: 0, rect: [0, 0, 10, 10], label: "Diagnosis", kind: "answer", value: "URTI" },
  { id: "addr", page: 0, rect: [0, 20, 10, 30], label: "Clinic address", kind: "answer", value: "1 Sample Road" },
  { id: "sig", page: 0, rect: [0, 40, 10, 50], label: "Signature", kind: "sign", signable: true },
];
const review = (boxes: ReviewBox[], initial: ReviewState | null, onChange?: (r: ReviewState) => void) =>
  render(
    <FormReview pages={[{ src: "", width: 100, height: 100 }]} boxes={boxes} notes="" signature="UE5H"
      onDownload={vi.fn()} initial={initial} onChange={onChange} />,
  );

test("confirmed answers come back confirmed; changed ones and signatures are asked for again", async () => {
  const user = userEvent.setup();
  let kept: ReviewState | null = null;
  const first = review(BOXES, null, (r) => (kept = r));
  await user.click(screen.getByRole("button", { name: /^Diagnosis/ }));
  await user.click(screen.getByRole("button", { name: /^Clinic address/ }));
  await user.click(screen.getByRole("button", { name: /^Signature/ }));
  expect(JSON.stringify(kept)).not.toContain("sig\":true");
  first.unmount();

  const pressed = (name: RegExp) => screen.getByRole("button", { name }).getAttribute("aria-pressed");
  review(BOXES.map((b) => (b.id === "addr" ? { ...b, value: "2 New Road" } : b)), kept);
  expect(pressed(/^Diagnosis/)).toBe("true");
  expect(pressed(/^Clinic address/)).toBe("false");
  expect(pressed(/^Signature/)).toBe("false");
});

test("an answer closed while half-typed is not taken as confirmed", async () => {
  const user = userEvent.setup();
  let kept: ReviewState | null = null;
  const first = review([{ ...BOXES[0], confident: true }], null, (r) => (kept = r));
  await user.dblClick(screen.getByRole("button", { name: /^Diagnosis/ }));
  await user.type(screen.getByLabelText("Answer for Diagnosis"), " and");
  const midway = kept; // before leaving the box commits it
  first.unmount();
  review([{ ...BOXES[0], confident: true }], midway);
  expect(screen.getByRole("button", { name: /^Diagnosis: URTI and/ }).getAttribute("aria-pressed")).toBe("false");
});
