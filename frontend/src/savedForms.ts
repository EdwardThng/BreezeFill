import { sessionFetch, ensureOk } from "./api";
import type { NoteDoc } from "./NotesPane";
import type { ClaimResponse, MappedField, UploadedForm } from "./types";

/**
 * Forms saved to the doctor's account: carried on from any computer, and kept
 * until they delete them.
 *
 * EVERYTHING ABOUT A PATIENT IS ENCRYPTED HERE, before it is sent: the note,
 * the answers, the PDFs and the line the dashboard shows. The server gets
 * ciphertext, and hands the key only to the signed-in account
 * (backend/saved_forms.py). Nothing readable may be added to a request in this
 * file, and nothing here is written to this computer.
 */

/** What the question screens hold. */
export interface InputState {
  screen: number;
  mode: "paste" | "upload" | null;
  text: string;
  name: string;
  dobText: string;
  form: UploadedForm | null;
}

/**
 * What the doctor has done on the review page. Signatures are left out on
 * purpose: one goes on only by a click made while looking at the form.
 */
export interface ReviewState {
  vals: Record<string, string>;
  conf: Record<string, boolean>;
  blank: Record<string, boolean>;
  reopened: Record<string, boolean>;
  /** The answer each confirmation was given to; a different one is asked again. */
  shown: Record<string, string>;
}

export type ReviewRow = MappedField & { confirmed: boolean };

export interface Snapshot {
  input: InputState;
  blank: File | null;
  docs: NoteDoc[];
  claim: ClaimResponse | null;
  review: ReviewState | null;
  /** Set when the form's pages could not be drawn and it is reviewed as a list. */
  rows: ReviewRow[] | null;
  /** The last PDF downloaded. Having one is what makes a form finished. */
  filled: File | null;
}

export interface Summary {
  patient: string;
  form: string;
  /** Where the doctor had got to. */
  at: string;
}

export interface SavedForm extends Summary {
  id: string;
  status: "draft" | "done";
  updated: string;
}

type FileRef = { id: string; name: string; parts: number };
type Body = Omit<Snapshot, "blank" | "docs" | "filled"> & {
  v: 1;
  blank: FileRef | null;
  docs: (FileRef & { text: string })[];
  filled: FileRef | null;
};

type Bytes = Uint8Array<ArrayBuffer>;

/** The account's key, and whose it is. */
export interface Vault {
  owner: string;
  key: CryptoKey;
}

// Under the server's part limit, with room for the encryption's 28 bytes.
const PART = 3_000_000;
const SAVE_AFTER_MS = 1_200;
const RETRY_MS = 10_000;

const path = (id: string, rest = "") => `/saved-forms/${encodeURIComponent(id)}${rest}`;

// ---------------------------------------------------------------------------
// Encryption: AES-256-GCM, a fresh 12-byte iv in front of every message
// ---------------------------------------------------------------------------
// `label` ties a message to its place, so one form's text cannot be passed off
// as another's.

async function seal(vault: Vault, label: string, data: Bytes): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode(label);
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, vault.key, data);
  const sealed = new Uint8Array(12 + out.byteLength);
  sealed.set(iv);
  sealed.set(new Uint8Array(out), 12);
  return sealed;
}

async function open(vault: Vault, label: string, sealed: Bytes): Promise<Bytes> {
  const additionalData = new TextEncoder().encode(label);
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(0, 12), additionalData }, vault.key, sealed.slice(12)),
  );
}

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const sealJson = async (vault: Vault, label: string, value: unknown) =>
  toBase64(await seal(vault, label, new TextEncoder().encode(JSON.stringify(value))));
const openJson = async <T>(vault: Vault, label: string, text: string): Promise<T> =>
  JSON.parse(new TextDecoder().decode(await open(vault, label, fromBase64(text))));

/** Bytes of a File. FileReader, because jsdom's File has no arrayBuffer(). */
function bytesOf(file: File): Promise<Bytes> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(new Error("That file could not be read."));
    reader.readAsArrayBuffer(file);
  });
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export async function openVault(): Promise<Vault> {
  const { owner, key } = await (await ensureOk(await sessionFetch("/saved-forms/key"))).json();
  const raw = fromBase64(key);
  return { owner, key: await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]) };
}

/** Whether there is a form to carry on with. Needs no key. */
export async function hasUnfinished(): Promise<boolean> {
  const rows: { status: string }[] = await (await ensureOk(await sessionFetch("/saved-forms"))).json();
  return rows.some((r) => r.status === "draft");
}

/** Every saved form, newest first. */
export async function listForms(vault: Vault): Promise<SavedForm[]> {
  const rows: { id: string; status: "draft" | "done"; summary: string; updated_at: string }[] = await (
    await ensureOk(await sessionFetch("/saved-forms"))
  ).json();
  return Promise.all(
    rows.map(async (r) => {
      // One that cannot be read is still listed, so it can be deleted.
      const summary = await openJson<Summary>(vault, `${r.id}:summary`, r.summary).catch(() => ({
        patient: "This form can't be read",
        form: "",
        at: "",
      }));
      return { ...summary, id: r.id, status: r.status, updated: r.updated_at };
    }),
  );
}

async function readFile(vault: Vault, id: string, ref: FileRef): Promise<File> {
  const parts = await Promise.all(
    Array.from({ length: ref.parts }, async (_, i) => {
      const name = `${ref.id}.${i}`;
      const res = await ensureOk(await sessionFetch(path(id, `/files/${name}`)));
      return open(vault, `${id}:${name}`, new Uint8Array(await res.arrayBuffer()));
    }),
  );
  return new File(parts, ref.name, { type: "application/pdf" });
}

async function readBody(vault: Vault, id: string): Promise<{ body: Body; version: number }> {
  const row = await (await ensureOk(await sessionFetch(path(id)))).json();
  return { body: await openJson<Body>(vault, `${id}:body`, row.body), version: row.version };
}

/** The PDF of a finished form, exactly as it was last downloaded. */
export async function filledPdf(vault: Vault, id: string): Promise<File> {
  const { body } = await readBody(vault, id);
  if (!body.filled) throw new Error("This form has no finished PDF yet.");
  return readFile(vault, id, body.filled);
}

export async function deleteForm(id: string): Promise<void> {
  await ensureOk(await sessionFetch(path(id), { method: "DELETE" }));
}

/** A saved form and the saver that carries on from it. */
export async function loadForm(id: string): Promise<{ snapshot: Snapshot; saver: FormSaver }> {
  const vault = await openVault();
  const { body, version } = await readBody(vault, id);
  const saver = new FormSaver(id, version, vault);
  const file = async (ref: FileRef | null) => {
    if (!ref) return null;
    const got = await readFile(vault, id, ref);
    saver.known(got, ref);
    return got;
  };
  const [blank, filled, docs] = await Promise.all([
    file(body.blank),
    file(body.filled),
    Promise.all(body.docs.map(async (d) => ({ name: d.name, text: d.text, file: (await file(d))! }))),
  ]);
  const { input, claim, review, rows } = body;
  return { snapshot: { input, claim, review, rows, blank, filled, docs }, saver };
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

export type SaveStatus = "idle" | "saving" | "saved" | "failed" | "conflict";

export function summaryOf(s: Snapshot): Summary {
  const { form, name } = s.input;
  const insurer = form?.insurer ?? "";
  const called = form?.display_name ?? "";
  const title = called.includes(insurer) ? called : `${insurer} · ${called}`;
  const at = s.filled ? "Finished" : s.claim ? "Checking the answers" : ["Notes", "Notes", "Patient's name", "Date of birth", "Uploading the form"][s.input.screen] ?? "Notes";
  return { patient: name.trim(), form: title, at };
}

/**
 * Saves one form as it is worked on, a moment after each change, one save at
 * a time. It never throws at the page: a failed save is shown and retried, and
 * the doctor keeps working.
 */
export class FormSaver {
  private files = new Map<File, FileRef>();
  private latest: Snapshot | null = null;
  private dirty = false;
  private running: Promise<void> | null = null;
  private timer = 0;
  private stopped = false;
  status: SaveStatus = "idle";
  onStatus: (status: SaveStatus) => void = () => undefined;

  /** The key is fetched on the first save, so typing never waits for it. */
  constructor(readonly id: string = crypto.randomUUID(), private version = 0, private vault: Vault | null = null) {}

  /** A file the server already has. */
  known(file: File, ref: FileRef): void {
    this.files.set(file, { id: ref.id, name: ref.name, parts: ref.parts });
  }

  get pending(): boolean {
    return !this.stopped && (this.dirty || this.running !== null);
  }

  update(snapshot: Snapshot): void {
    if (this.stopped) return;
    this.latest = snapshot;
    this.dirty = true;
    this.schedule(SAVE_AFTER_MS);
  }

  /** Save now rather than in a moment. */
  flush(): Promise<void> {
    window.clearTimeout(this.timer);
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Stop saving and delete what was saved. */
  async discard(): Promise<void> {
    this.stopped = true;
    window.clearTimeout(this.timer);
    await this.running;
    if (this.version > 0) await deleteForm(this.id);
  }

  private schedule(ms: number): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush(), ms);
  }

  private set(status: SaveStatus): void {
    this.status = status;
    this.onStatus(status);
  }

  private async run(): Promise<void> {
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      this.set("saving");
      try {
        await this.write(this.latest!);
        if (!this.dirty) this.set("saved");
      } catch (error) {
        if (error instanceof Conflict) {
          // Changed or deleted elsewhere. Saving on would undo that.
          this.stopped = true;
          return this.set("conflict");
        }
        this.dirty = true;
        this.set("failed");
        return this.schedule(RETRY_MS);
      }
    }
  }

  private async write(s: Snapshot): Promise<void> {
    const vault = (this.vault ??= await openVault());
    const live = [s.blank, s.filled, ...s.docs.map((d) => d.file)].filter((f): f is File => f !== null);
    // The form first: the server takes no file for a form it does not have,
    // and the typed notes are safe before a large PDF starts uploading.
    if (this.version === 0) await this.put(vault, s);
    for (const file of live) if (!this.files.has(file)) await this.upload(vault, file);
    await this.put(vault, s);
    // Only once nothing saved points at them. Left behind on a failure, they
    // go when the form is deleted.
    for (const [file, ref] of [...this.files]) {
      if (live.includes(file)) continue;
      this.files.delete(file);
      for (let i = 0; i < ref.parts; i++) {
        await sessionFetch(path(this.id, `/files/${ref.id}.${i}`), { method: "DELETE" }).catch(() => undefined);
      }
    }
  }

  private async put(vault: Vault, s: Snapshot): Promise<void> {
    const ref = (file: File | null) => (file && this.files.get(file)) ?? null;
    const body: Body = {
      v: 1,
      input: s.input,
      claim: s.claim,
      review: s.review,
      rows: s.rows,
      blank: ref(s.blank),
      filled: ref(s.filled),
      docs: s.docs.flatMap((d) => {
        const at = ref(d.file);
        return at ? [{ ...at, name: d.name, text: d.text }] : [];
      }),
    };
    const res = await sessionFetch(path(this.id), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        owner: vault.owner,
        version: this.version,
        status: body.filled ? "done" : "draft",
        summary: await sealJson(vault, `${this.id}:summary`, summaryOf(s)),
        body: await sealJson(vault, `${this.id}:body`, body),
      }),
    });
    if (res.status === 409) throw new Conflict();
    this.version = (await (await ensureOk(res)).json()).version;
  }

  private async upload(vault: Vault, file: File): Promise<void> {
    const bytes = await bytesOf(file);
    const ref: FileRef = { id: crypto.randomUUID(), name: file.name, parts: Math.max(1, Math.ceil(bytes.length / PART)) };
    for (let i = 0; i < ref.parts; i++) {
      const name = `${ref.id}.${i}`;
      const sealed = await seal(vault, `${this.id}:${name}`, bytes.slice(i * PART, (i + 1) * PART));
      const res = await sessionFetch(path(this.id, `/files/${name}`), {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: sealed,
      });
      if (res.status === 409) throw new Conflict();
      await ensureOk(res);
    }
    this.files.set(file, ref);
  }
}

class Conflict extends Error {}
