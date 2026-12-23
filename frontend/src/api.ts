import type { ClaimResponse, FormInfo, FormLayout, PatientInput, UploadedForm } from "./types";

// Empty means "same origin", which is right when the backend serves this
// bundle. Set VITE_API_URL at build time when the site is hosted separately —
// the backend's FORMFILL_ALLOWED_ORIGINS is the other half of that. In dev,
// Vite serves this on :5173 while uvicorn runs on :8000.
const API_BASE: string =
  (import.meta.env.VITE_API_URL as string | undefined) ??
  (import.meta.env.DEV ? "http://localhost:8000" : "");

/** The free trial is used up (402 trial_exhausted). */
export class TrialExhaustedError extends Error {}
/** No credential, or one that no longer works (401). */
export class SignInRequiredError extends Error {}

async function ensureOk(res: Response): Promise<Response> {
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
    if (code === "trial_exhausted") throw new TrialExhaustedError(detail);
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
// between visits; it names a doctor, never a patient. The licence a paid
// account is issued lives in memory only, like the one /get shows: it is a
// credential, re-fetched from /account on each visit rather than written down.

type StoredSession = { access_token: string; refresh_token: string; expires_at: number };
type SessionBody = { access_token: string; refresh_token: string; expires_in: number };

const SESSION_KEY = "breezefill.session";
let licenceInMemory: string | null = null;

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
  licenceInMemory = null;
}

async function postJson(path: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${API_BASE}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

/** A live access token, refreshed first if it is within a minute of expiry. */
async function accessToken(force = false): Promise<string | null> {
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
 * fetch with the doctor's credential: the licence for a paid account, else the
 * session token (a trial). One retry after a refresh, for a token that expired
 * in flight.
 */
async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const send = async (token: string | null) => {
    const headers = new Headers(init.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return fetch(`${API_BASE}${path}`, { ...init, headers });
  };
  const res = await send(licenceInMemory ?? (await accessToken()));
  if (res.status !== 401 || licenceInMemory || !getSession()) return res;
  return send(await accessToken(true));
}

/**
 * fetch with the session, never the licence: for the routes about the doctor.
 *
 * They ask "which doctor is this?", and a licence cannot answer that — sent
 * here it is a 401, which reads as "signed out". getAccount used to go through
 * authedFetch and signed a paid doctor out on its second call of a visit.
 */
async function sessionFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const send = async (token: string | null) => {
    const headers = new Headers(init.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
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
  licence: string | null;
  trial_used: number;
  trial_limit: number;
};

/**
 * The anonymous free trial: how many of the free forms this network has used.
 * No account and no sign-up — the server counts by a keyed hash of the IP.
 */
export async function getTrialStatus(): Promise<{ used: number; limit: number }> {
  const res = await ensureOk(await fetch(`${API_BASE}/trial/status`));
  return res.json();
}

/** Who is signed in, or null. Also arms the licence for a paid account. */
export async function getAccount(): Promise<Account | null> {
  if (!getSession()) return null;
  const res = await sessionFetch("/account");
  if (res.status === 401) {
    clearSession();
    return null;
  }
  const account = (await (await ensureOk(res)).json()) as Account;
  licenceInMemory = account.licence;
  return account;
}

/** Step one of the trial: email a six-digit code. */
export async function sendTrialCode(email: string): Promise<void> {
  await ensureOk(await postJson("/trial/code", { email }));
}

/** Step two: the code, for a signed-in trial session. */
export async function verifyTrialCode(email: string, code: string): Promise<void> {
  const res = await ensureOk(await postJson("/auth/verify", { email, code }));
  saveSession(await res.json());
}

export async function signIn(login: string, password: string): Promise<void> {
  const res = await ensureOk(await postJson("/auth/login", { login, password }));
  saveSession(await res.json());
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

export async function getForms(): Promise<FormInfo[]> {
  const res = await ensureOk(await fetch(`${API_BASE}/forms`));
  return res.json();
}

/**
 * Redact the note and map it onto the form's fields.
 *
 * Returns the review rows and nothing else — no id, because the server keeps
 * no copy. From here until the PDF is generated, the only place these values
 * exist is this browser tab.
 */
export async function mapClaim(
  formId: string,
  patient: PatientInput,
  schema?: unknown | null,
): Promise<ClaimResponse> {
  const res = await ensureOk(
    await authedFetch("/map", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The schema goes back with the claim for an uploaded form. The server
      // keeps no copy between requests unless a bank is provisioned, and a
      // doctor should not lose a typed-in claim to a storage decision.
      body: JSON.stringify({ form_id: formId, patient, schema: schema ?? null }),
    }),
  );
  return res.json();
}

/**
 * The blank form's pages as images, and where every field's box is on them.
 *
 * Carries no patient data and makes no model call, so it runs beside mapClaim
 * rather than after it. An uploaded form needs its schema and file sent back,
 * exactly as fillPdf does; a form this repo describes needs neither.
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
 * Final values in, filled PDF out.
 *
 * Send every field: the server has nothing to fall back on, so anything
 * omitted comes back blank. Discarding a claim needs no call at all now —
 * dropping the values on this side is the whole of it.
 */
export async function fillPdf(
  formId: string,
  values: Record<string, string | boolean | null>,
  schema?: unknown | null,
  blankForm?: File | null,
  /** The signature boxes the doctor clicked, and their signature. */
  signing?: { signed: string[]; signature: string } | null,
): Promise<Blob> {
  const res = await ensureOk(
    await fetch(`${API_BASE}/forms/${encodeURIComponent(formId)}/pdf`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        values,
        ...(signing?.signed.length ? signing : {}),
        schema: schema ?? null,
        // The blank form itself, for an uploaded one. The server checks it
        // hashes to the form these answers were mapped against before it
        // writes a single value into it.
        pdf_base64: blankForm ? await fileToBase64(blankForm) : null,
      }),
    }),
  );
  return res.blob();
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
 * A paid checkout session, in; the clinic's licence key, out.
 *
 * The server asks Stripe whether the session was really paid before it signs
 * anything, so this is safe to call with whatever came back in the URL.
 */
export async function claimLicence(sessionId: string): Promise<string> {
  const res = await ensureOk(
    await fetch(`${API_BASE}/licence/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: sessionId }),
    }),
  );
  return (await res.json()).licence as string;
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
 * A blank insurer form, read into a mappable schema.
 *
 * **Asks before it uploads.** Reading a form nobody has sent in before costs a
 * model call per page and takes a while; reading one that has been sent in
 * before costs nothing and should feel like nothing. So the file is hashed
 * here and the server is asked whether it already knows it — a few hundred
 * bytes — and the PDF itself only travels on a miss. A doctor re-using the
 * same insurer's form, which is the normal case, never uploads it twice.
 *
 * The PDF must be BLANK. The server refuses one that already has answers in
 * it — that is a patient's completed claim, and this is the one route in the
 * product that keeps what it is given.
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
      `${API_BASE}/forms/known?filename=${encodeURIComponent(file.name)}`,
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
    await authedFetch("/forms/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pdf_base64: await fileToBase64(file),
        filename: file.name,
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
  const res = await ensureOk(
    await fetch(`${API_BASE}/notes/extract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pdf_base64: await fileToBase64(file) }),
    }),
  );
  return (await res.json()).text as string;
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
