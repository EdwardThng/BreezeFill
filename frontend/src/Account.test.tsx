import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { InstallPage, recoveryTokenOf, TrialBanner, TryPage } from "./Account";
import { STORE_URL } from "./landing/config";
import ClaimApp from "./ClaimApp";

/** jsdom here has no localStorage; the session code only needs these four. */
function stubStorage() {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  });
  return data;
}

function reply(status: number, body: unknown) {
  return Promise.resolve(
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the free trial", () => {
  test("email, then code, then signed in and on to the claim form", async () => {
    const storage = stubStorage();
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/trial/code")) return reply(204, null);
      if (url.endsWith("/auth/verify"))
        return reply(200, { access_token: "at", refresh_token: "rt", expires_in: 3600 });
      return reply(404, { detail: "unexpected" });
    });

    render(<TryPage />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "doc@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /send my code/i }));
    const codeBox = await screen.findByLabelText("Code");
    fireEvent.change(codeBox, { target: { value: "12a34 56" } });
    expect((codeBox as HTMLInputElement).value).toBe("123456");
    fireEvent.click(screen.getByRole("button", { name: /start my free trial/i }));

    await waitFor(() => expect(window.location.pathname).toBe("/app"));
    expect(JSON.parse(storage.get("breezefill.session") || "{}").access_token).toBe("at");
    expect(calls.some((u) => u.endsWith("/trial/code"))).toBe(true);
  });

  test("a wrong code says so and stays on the page", async () => {
    stubStorage();
    vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
      String(input).endsWith("/trial/code")
        ? reply(204, null)
        : reply(401, { detail: "That code is wrong or has expired." }),
    );
    render(<TryPage />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "doc@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: /send my code/i }));
    fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: /start my free trial/i }));
    expect(await screen.findByText(/wrong or has expired/i)).toBeDefined();
    expect(window.location.pathname).toBe("/");
  });

  test("the banner counts down", () => {
    render(<TrialBanner used={1} limit={3} />);
    expect(screen.getByRole("status").textContent).toMatch(/2 of 3 forms left/);
  });

  test("a used-up trial is shown the subscribe screen, not the form", async () => {
    const storage = stubStorage();
    storage.set(
      "breezefill.session",
      JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 }),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      reply(200, {
        email: "doc@example.com", username: null, paid: false, licence: null,
        trial_used: 3, trial_limit: 3,
      }),
    );
    render(<ClaimApp />);
    expect(await screen.findByRole("heading", { name: /that was your free trial/i })).toBeDefined();
    expect(screen.getByRole("link", { name: /^subscribe$/i }).getAttribute("href")).toBe("/get");
  });

  test("a trial with forms left sees the form and its count", async () => {
    const storage = stubStorage();
    storage.set(
      "breezefill.session",
      JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 }),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      reply(200, {
        email: "doc@example.com", username: null, paid: false, licence: null,
        trial_used: 2, trial_limit: 3,
      }),
    );
    render(<ClaimApp />);
    expect((await screen.findByRole("status")).textContent).toMatch(/1 of 3 forms left/);
  });
});

describe("password reset", () => {
  test("the token is read from a recovery link only", () => {
    expect(recoveryTokenOf("#access_token=abc&type=recovery&expires_in=3600")).toBe("abc");
    expect(recoveryTokenOf("#access_token=abc&type=signup")).toBe("");
    expect(recoveryTokenOf("")).toBe("");
  });
});

describe("the install page, straight after onboarding", () => {
  const signedIn = (account: object) => {
    stubStorage().set(
      "breezefill.session",
      JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 }),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      reply(200, { email: "doc@example.com", username: "drtan", trial_used: 0, trial_limit: 3, ...account }),
    );
    window.history.replaceState(null, "", "/install");
    render(<InstallPage />);
  };

  test("the Chrome Web Store and the licence key, and nothing else to do", async () => {
    signedIn({ paid: true, licence: "bf_synthetic" });
    expect(await screen.findByText("bf_synthetic")).toBeDefined();
    const store = screen.getByRole("link", { name: /chrome web store/i });
    expect(store.getAttribute("href")).toBe(STORE_URL);
    // A new tab, so the key stays open to copy.
    expect(store.getAttribute("target")).toBe("_blank");
    expect(screen.queryByText(/PDF/)).toBeNull();
    expect(screen.queryByRole("button", { name: /sign out/i })).toBeNull();
  });

  test("an account that has not paid is not offered it", async () => {
    signedIn({ paid: false, licence: null });
    await waitFor(() => expect(window.location.pathname).toBe("/account"));
    expect(screen.queryByRole("link", { name: /chrome web store/i })).toBeNull();
  });
});
