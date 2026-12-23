/**
 * Which credential goes where. The account routes answer only to the session;
 * a licence key sent there is a 401, which signs the doctor out.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { getAccount, getDetails, getSession } from "./api";

beforeEach(() => {
  const data = new Map<string, string>([
    ["breezefill.session", JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 })],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("a paid doctor stays signed in when the account is read again", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    // As the server does it: the licence is no session.
    if (new Headers(init?.headers).get("Authorization") !== "Bearer at") {
      return new Response(JSON.stringify({ detail: "Sign in first." }), { status: 401 });
    }
    const body = String(input).endsWith("/account/details")
      ? null
      : { email: "d@example.com", username: "drtan", paid: true, licence: "LICENCE", trial_used: 0, trial_limit: 3 };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  expect((await getAccount())?.paid).toBe(true);
  expect((await getAccount())?.paid).toBe(true);
  expect(await getDetails()).toBeNull();
  expect(getSession()).not.toBeNull();
});
