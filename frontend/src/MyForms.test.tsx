/** The signed-in site: where a doctor lands, and the account summary. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import App from "./App";

const DETAILS = {
  full_name: "Dr Synthetic Tan",
  mcr_number: "M00000A",
  clinic_name: "Sample Clinic",
  clinic_address: "1 Sample Road",
  clinic_phone: "60000000",
  signature: "UE5H",
};

let account: Record<string, unknown>;
let sessionEnded: boolean;
let storage: Map<string, string>;

beforeEach(() => {
  account = { email: "d@example.com", username: "drtan", paid: true, saves_forms: true };
  sessionEnded = false;
  storage = new Map([
    ["breezefill.session", JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 })],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (sessionEnded) return json(401, { detail: "Sign in first." });
    if (url === "/account") return json(200, account);
    if (url === "/account/details") return json(200, DETAILS);
    if (url === "/saved-forms/key") return json(200, { owner: "u1", key: btoa("k".repeat(32)) });
    if (url === "/saved-forms") return json(200, []);
    if (url === "/auth/logout") return new Response(null, { status: 204 });
    return json(404, { detail: "unexpected" });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const at = (path: string) => {
  window.history.replaceState(null, "", path);
  render(<App />);
};

test.each(["/", "/product/pricing", "/signin", "/try"])("signed in, %s opens the dashboard", async (path) => {
  at(path);
  expect(await screen.findByRole("heading", { level: 1, name: "My forms" })).toBeDefined();
  expect(window.location.pathname).toBe("/my-forms");
  // The extension is offered once, on the welcome page.
  expect(document.body.textContent).not.toMatch(/extension|download/i);
});

test("signed out, the landing page is still the landing page", () => {
  storage.clear();
  at("/");
  expect(screen.queryByRole("heading", { name: "My forms" })).toBeNull();
  expect(window.location.pathname).toBe("/");
});

test("a session that has ended leads to sign in, not round in circles", async () => {
  sessionEnded = true;
  at("/");
  expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeDefined();
  expect(storage.has("breezefill.session")).toBe(false);
});

test("the account button shows the plan, the sign-in and the details given at setup", async () => {
  const user = userEvent.setup();
  at("/my-forms");
  const button = await screen.findByRole("button", { name: "Account" });
  expect(screen.queryByText("d@example.com")).toBeNull();
  await user.click(button);
  const summary = screen.getByRole("region", { name: "Your account" });
  await waitFor(() => expect(summary.textContent).toContain("M00000A"));
  for (const text of ["Monthly subscription", "d@example.com", "drtan", "Dr Synthetic Tan", "Sample Clinic", "1 Sample Road", "60000000"]) {
    expect(summary.textContent).toContain(text);
  }
  expect(screen.getByAltText("Your signature").getAttribute("src")).toBe("data:image/png;base64,UE5H");
  expect(screen.getByRole("link", { name: "Edit details" }).getAttribute("href")).toBe("/details");
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("region", { name: "Your account" })).toBeNull();
});

test("an unlimited account is not described as a monthly one", async () => {
  account.unlimited = true;
  at("/account");
  const summary = await screen.findByRole("region", { name: "Your account" });
  await waitFor(() => expect(summary.textContent).toContain("Unlimited"));
  expect(summary.textContent).not.toContain("Monthly");
});

test("an account with no subscription is offered one, not a new form", async () => {
  account.paid = false;
  at("/");
  expect((await screen.findByRole("link", { name: "Subscribe" })).getAttribute("href")).toBe("/get");
  expect(screen.queryByRole("link", { name: /fill a new form/i })).toBeNull();
  expect(document.body.textContent).not.toMatch(/free/i);
});

test("signing out goes back to the landing page", async () => {
  const user = userEvent.setup();
  at("/account");
  await user.click(await screen.findByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(window.location.pathname).toBe("/"));
  expect(screen.queryByRole("heading", { name: "My forms" })).toBeNull();
});
