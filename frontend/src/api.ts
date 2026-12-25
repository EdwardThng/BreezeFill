import { givePanelSession } from "./extension";
import { loadPdfJs } from "./pdfReader";
import type { ClaimResponse, FormInfo, FormLayout, UploadedForm } from "./types";

// Empty means "same origin", which is right when the backend serves this
// bundle. Set VITE_API_URL at build time when the site is hosted separately —
// the backend's FORMFILL_ALLOWED_ORIGINS is the other half of that. In dev,
// Vite serves this on :5173 while uvicorn runs on :8000.
const API_BASE: string =
  (import.meta.env.VITE_API_URL as string | undefined) ??
  (import.meta.env.DEV ? "http://localhost:8000" : "");

/** A demo code that does not work: wrong, expired, used up or switched off (403). */
export class DemoCodeError extends Error {}
/** No credential, or one that no longer works (401). */
export class SignInRequiredError extends Error {}

export async function ensureOk(res: Response): Promise<Response> {
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    let code = "";
    try {
      const body = await res.json();
      if (body?.detail) {
        if (typeof body.detail === "string") {
          detail = body.detail;
        } else if (typeof body.detail?.message === "string") {
          detail = body.detail.message;
          code = String(body.detail.code || "");
        } else {
          detail = JSON.stringify(body.detail);
        }
      }
    } catch {
      // non-JSON error body; keep the status line
    }
    if (code === "demo_code") throw new DemoCodeError(detail);
    if (res.status === 401) throw new SignInRequiredError(detail);
    throw new Error(detail);
  }
  return res;
}

// ---------------------------------------------------------------------------
// The signed-in doctor
// ---------------------------------------------------------------------------
//
// The Supabase session lives in localStorage so a doctor stays signed in
// between visits; it names a doctor, never a patient. It is the one credential
// every route takes.

type StoredSession = { access_token: string; refresh_token: string; expires_at: number };
type SessionBody = { access_token: string; refresh_token: string; expires_in: number };

const SESSION_KEY = "breezefill.session";

export function getSession(): StoredSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed?.access_token && parsed?.refresh_token ? parsed : null;
  } catch {
    return null;
  }
}

function saveSession(body: SessionBody): void {
  const stored: StoredSession = {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Date.now() + body.expires_in * 1000,
  };
  window.localStorage.setItem(SESSION_KEY, JSON.stringify(stored));
}

export function clearSession(): void {
  window.localStorage.removeItem(SESSION_KEY);
}

// ---------------------------------------------------------------------------
// The demo code
// ---------------------------------------------------------------------------
//
// Given to a doctor by the owner; it opens BreezeFill here with no account.
// Kept in this browser so they can come back to it. It names nobody, and the
// server checks it again on every form.

const DEMO_KEY = "breezefill.demo";

export function getDemoCode(): string {
  try {
    return window.localStorage.getItem(DEMO_KEY) || "";
  } catch {
    return "";
  }
}

/** Check a code with the server and keep it. DemoCodeError if it does not work. */
export async function openDemo(typed: string): Promise<void> {
  // Plain letters and digits only: it travels in a header, which refuses the
  // long dash a phone keyboard may type.
  const code = typed.toUpperCase().replace(/[^A-Z0-9]+/g, "").replace(/^(.{4})(.+)$/, "$1-$2");
  await ensureOk(await postJson("/demo/check", { code }));
  try {
    window.localStorage.setItem(DEMO_KEY, code);
  } catch {
    throw new Error("This browser is blocking storage, which the demo needs. Try a normal window.");
  }
}

/**
 * Whether this browser's saved code still opens the demo. One the server
 * refuses is forgotten and thrown; a server that cannot be reached counts as
 * yes, because the next form is checked anyway.
 */
export async function demoIsOpen(): Promise<boolean> {
  const code = getDemoCode();
  if (!code) return false;
  try {
    await ensureOk(await postJson("/demo/check", { code }));
  } catch (error) {
    if (error instanceof DemoCodeError) {
      window.localStorage.removeItem(DEMO_KEY);
      throw error;
    }
  }
  return true;
}

async function postJson(path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${API_BASE}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

/** A live access token, refreshed first if it is within a minute of expiry. */
export async function accessToken(force = false): Promise<string | null> {
  const session = getSession();
  if (!session) return null;
  if (!force && session.expires_at - Date.now() > 60_000) return session.access_token;
  const res = await postJson("/auth/refresh", { refresh_token: session.refresh_token });
  if (!res.ok) {
    clearSession();
    return null;
  }
  const body = (await res.json()) as SessionBody;
  saveSession(body);
  return body.access_token;
}

/**
 * fetch with the doctor's session and demo code, if there are any. One retry after a refresh,
 * for a token that expired in flight.
 */
export async function sessionFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const send = async (token: string | null) => {
    const headers = new Headers(init.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const demo = getDemoCode();
    if (demo) headers.set("X-Demo-Code", demo);
    return fetch(`${API_BASE}${path}`, { ...init, headers });
  };
  const res = await send(await accessToken());
  return res.status === 401 && getSession() ? send(await accessToken(true)) : res;
}

/** The doctor's own details, asked once and copied onto PDF forms. */
export type DoctorDetails = {
  full_name: string;
  mcr_number: string;
  clinic_name: string;
  clinic_address: string;
  clinic_phone: string;
  /** A PNG in base64, no data: prefix. Null if they skipped it. */
  signature: string | null;
};

/** The signed-in doctor's details, or null if they have given none. */
export async function getDetails(): Promise<DoctorDetails | null> {
  if (!getSession()) return null;
  return (await ensureOk(await sessionFetch("/account/details"))).json();
}

/** Replace the doctor's details; a null signature removes a saved one. */
export async function saveDetails(details: DoctorDetails): Promise<void> {
  await ensureOk(
    await sessionFetch("/account/details", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(details),
    }),
  );
}

export type Account = {
  email: string;
  username: string | null;
  paid: boolean;
  /** Master access: no subscription behind it. */
  unlimited?: boolean;
  /** Forms are saved to this account (savedForms.ts). */
  saves_forms?: boolean;
};

/** Who is signed in, or null. */
export async function getAccount(): Promise<Account | null> {
  if (!getSession()) return null;
  const res = await sessionFetch("/account");
  if (res.status === 401) {
    clearSession();
    return null;
  }
  return (await ensureOk(res)).json();
}

export async function signIn(login: string, password: string): Promise<void> {
  const res = await ensureOk(await postJson("/auth/login", { login, password }));
  saveSession(await res.json());
}

/**
 * Sign the extension in too, for the panel that sent the doctor here. It gets a
 * session of its own: renewing one spends it, so sharing this site's would have
 * each end signing the other out. False if no panel took it.
 */
export async function signInExtension(login: string, password: string): Promise<boolean> {
  try {
    const { access_token, refresh_token, expires_in }: SessionBody = await (
      await ensureOk(await postJson("/auth/login", { login, password }))
    ).json();
    if (await givePanelSession({ access_token, refresh_token, expires_in })) return true;
    // Nobody holds it, so end it.
    await postJson("/auth/logout", {}, access_token);
  } catch {
    /* the doctor is told it did not reach the panel */
  }
  return false;
}

export async function signOut(): Promise<void> {
  const session = getSession();
  clearSession();
  if (session) await postJson("/auth/logout", {}, session.access_token).catch(() => undefined);
}

export async function requestPasswordReset(email: string): Promise<void> {
  await ensureOk(await postJson("/auth/reset", { email }));
}

/** Set a new password with the token from the reset email's link. */
export async function setNewPassword(recoveryToken: string, password: string): Promise<void> {
  await ensureOk(await postJson("/auth/password", { password }, recoveryToken));
}

/** The email the doctor paid with, to prefill the account form. */
export async function checkoutEmail(sessionId: string): Promise<string> {
  const res = await ensureOk(
    await fetch(`${API_BASE}/account/checkout-email?session_id=${encodeURIComponent(sessionId)}`),
  );
  return ((await res.json()).email as string) || "";
}

/** Create the paid account for a checkout, and sign straight in. */
export async function createAccount(input: {
  sessionId: string;
  username: string;
  email: string;
  password: string;
}): Promise<void> {
  const res = await ensureOk(
    await postJson("/account/create", {
      session_id: input.sessionId,
      username: input.username,
      email: input.email,
      password: input.password,
    }),
  );
  saveSession(await res.json());
}

/** Correct what the doctor signs in with, using their current password. */
export async function changeSignIn(input: {
  password: string;
  email: string;
  username: string;
  newPassword: string;
}): Promise<void> {
  const res = await ensureOk(
    await sessionFetch("/account/sign-in", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        password: input.password,
        email: input.email,
        username: input.username,
        new_password: input.newPassword,
      }),
    }),
  );
  saveSession(await res.json());
}

export async function getForms(): Promise<FormInfo[]> {
  const res = await ensureOk(await fetch(`${API_BASE}/forms`));
  return res.json();
}

/**
 * Map an already redacted note onto the form's fields.
 *
 * Returns the review rows and nothing else — no id, because the server keeps
 * no copy. From here until the PDF is generated, the only place these values
 * exist is this browser tab.
 */
export async function mapClaim(
  formId: string,
  redactedText: string,
  schema?: unknown | null,
): Promise<ClaimResponse> {
  const res = await ensureOk(
    await sessionFetch(`/forms/${encodeURIComponent(formId)}/map-redacted`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The schema goes back with the claim for an uploaded form. The server
      // keeps no copy between requests unless a bank is provisioned, and a
      // doctor should not lose a typed-in claim to a storage decision.
      body: JSON.stringify({ redacted_text: redactedText, schema: schema ?? null }),
    }),
  );
  return res.json();
}

/**
 * The blank form's pages as images, and where every field's box is on them.
 *
 * Carries no patient data and makes no model call, so it runs beside mapClaim
 * rather than after it. An uploaded form needs its schema and file sent back,
 * while a form this repo describes needs neither.
 */
export async function getLayout(
  formId: string,
  schema?: unknown | null,
  blankForm?: File | null,
): Promise<FormLayout> {
  const res = await ensureOk(
    await fetch(`${API_BASE}/forms/${encodeURIComponent(formId)}/layout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema: schema ?? null,
        pdf_base64: blankForm ? await fileToBase64(blankForm) : null,
      }),
    }),
  );
  return res.json();
}

/**
 * Open a Stripe Checkout for the one plan this product sells.
 *
 * Takes no arguments, and that is the point: the price, the quantity and the
 * address Stripe returns to are all decided on the server, where a caller
 * cannot reach them.
 */
export async function openCheckout(): Promise<string> {
  const res = await ensureOk(await fetch(`${API_BASE}/checkout`, { method: "POST" }));
  return (await res.json()).url as string;
}

/**
 * A File from an <input type="file">, as base64 with no data: prefix.
 *
 * FileReader rather than `btoa(String.fromCharCode(...bytes))`: the spread
 * form blows the argument limit and throws on anything past a few hundred KB,
 * which is every real insurance form.
 */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.onerror = () => reject(new Error("That file could not be read."));
    reader.readAsDataURL(file);
  });
}

/**
 * The SHA-256 of a file, hex, computed in the browser.
 *
 * Matches `form_bank.key_for` on the server, which takes the first 32
 * characters of the same digest. Changing either without the other silently
 * turns every cache hit into a miss.
 */
async function sha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Exact copies of banked blank PDFs can be recognised by hash. Other files
 * go through intake so their occupancy reflects the selected file.
 *
 * `onPhase` says which of the two it turned out to be, as soon as that is
 * known, so the page can show a short wait for a known form and a long one for
 * a new one.
 */
export type UploadPhase = "checking" | "known" | "new";

export async function uploadForm(
  file: File,
  insurer: string,
  onPhase?: (phase: UploadPhase) => void,
): Promise<UploadedForm> {
  onPhase?.("checking");
  try {
    const known = await fetch(
      `${API_BASE}/forms/known?filename=blank.pdf`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha256: await sha256(file) }),
      },
    );
    if (known.ok) {
      onPhase?.("known");
      return known.json();
    }
    // Anything else — a 404 saying nobody has sent this form in, or a network
    // fault — falls through to the upload. This is an optimisation, and an
    // optimisation that can fail the request is a liability rather than a win.
  } catch {
    // Deliberately swallowed, same reason.
  }

  onPhase?.("new");
  const res = await ensureOk(
    await sessionFetch("/forms/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pdf_base64: await fileToBase64(file),
        filename: "blank.pdf",
        insurer: insurer.trim() || null,
      }),
    }),
  );
  return res.json();
}

/**
 * A consultation note that arrived as a PDF, as text.
 *
 * The text comes back to be shown in the notes box rather than sent onward —
 * a PDF's text layer is not always what the page looks like, and what sits in
 * that box is what redaction searches through.
 */
export async function extractNote(file: File): Promise<string> {
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({
    data: await file.arrayBuffer(),
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  try {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const text = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
      if (!text) throw new Error("This page has no readable text. Paste the clinical note instead.");
      pages.push(text);
    }
    return pages.join("\n\n");
  } finally {
    await doc.destroy();
  }
}

/**
 * The blank form with every box drawn on it, stamped with its own field id.
 *
 * Only meaningful for a form read from a SCAN, where the geometry was worked
 * out by a model looking at a picture of the page and nothing downstream can
 * check it. A box fifteen points too high produces a perfectly reasonable
 * answer printed across the question above it, and the review screen renders
 * that exactly like a correct one.
 */
export async function formProof(formId: string): Promise<Blob> {
  const res = await ensureOk(
    await fetch(`${API_BASE}/forms/${encodeURIComponent(formId)}/proof`, {
      method: "POST",
    }),
  );
  return res.blob();
}
