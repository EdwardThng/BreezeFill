/** The signed-in site: where a doctor lands, and the account summary. */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import App from "./App";
import { STORE_ID } from "./landing/config";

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

const signInForPanel = async (chrome: unknown) => {
  vi.stubGlobal("chrome", chrome);
  const posts: [string, string | null][] = [];
  let n = 0;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    posts.push([url, new Headers(init?.headers).get("Authorization")]);
    if (url === "/auth/logout") return new Response(null, { status: 204 });
    n += 1;
    return new Response(JSON.stringify({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 }));
  });
  const user = userEvent.setup();
  // Signed in on the site already, and the form is still shown: the extension
  // needs a sign-in of its own.
  at("/signin?for=extension");
  await user.type(screen.getByLabelText("Username or email"), "drtan");
  await user.type(screen.getByLabelText("Password"), "correct-horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return posts;
};

test("signing in for the extension gives the panel a session of its own, never the password", async () => {
  const sent = vi.fn((_id: string, _message: unknown, reply: (r: unknown) => void) => reply({ signedIn: true }));
  const posts = await signInForPanel({ runtime: { sendMessage: sent } });
  expect(await screen.findByRole("heading", { name: "The extension is ready" })).toBeDefined();
  expect(sent.mock.calls[0].slice(0, 2)).toEqual([
    STORE_ID,
    { type: "signed-in", session: { access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 } },
  ]);
  expect(JSON.parse(storage.get("breezefill.session")!).refresh_token).toBe("rt-1");
  expect(posts.map(([url]) => url)).toEqual(["/auth/login", "/auth/login"]);
});

test("a panel that doesn't answer is reported, and its unused session ended", async () => {
  const posts = await signInForPanel(undefined);
  expect(await screen.findByRole("heading", { name: "The extension isn't signed in yet" })).toBeDefined();
  expect(posts[posts.length - 1]).toEqual(["/auth/logout", "Bearer at-2"]);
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
  expect(screen.queryByRole("button", { name: /fill a new form/i })).toBeNull();
  expect(document.body.textContent).not.toMatch(/free/i);
});

test("a new form asks where the form is before opening anything", async () => {
  const user = userEvent.setup();
  at("/my-forms");
  const start = await screen.findByRole("button", { name: "Fill a new form" });
  expect(screen.queryByRole("region", { name: "Where is the form?" })).toBeNull();
  await user.click(start);
  const choice = screen.getByRole("region", { name: "Where is the form?" });
  expect(window.location.pathname).toBe("/my-forms");
  expect(document.activeElement).toBe(within(choice).getByRole("heading", { name: "Where is the form?" }));
  expect(within(choice).getByRole("link", { name: /it's a pdf/i }).getAttribute("href")).toBe("/app?new=1");
  await user.click(start);
  expect(screen.queryByRole("region", { name: "Where is the form?" })).toBeNull();
});

const chooseWebsite = async () => {
  const user = userEvent.setup();
  at("/my-forms");
  await user.click(await screen.findByRole("button", { name: "Fill a new form" }));
  await user.click(screen.getByRole("button", { name: /on the insurer's website/i }));
};

test("a form on the insurer's website opens the extension, and says how to carry on", async () => {
  const sent = vi.fn((_id: string, _message: unknown, reply: (r: unknown) => void) => reply({ opened: true }));
  vi.stubGlobal("chrome", { runtime: { sendMessage: sent } });
  await chooseWebsite();
  expect(await screen.findByText(/breezefill is open beside this page/i)).toBeDefined();
  expect(sent).toHaveBeenCalledTimes(1);
  // Only a request to open: nothing about a doctor or a patient goes with it.
  expect(sent.mock.calls[0].slice(0, 2)).toEqual([STORE_ID, { type: "open-panel" }]);
  expect(screen.getByText(/click the breezefill icon/i)).toBeDefined();
  expect(screen.queryByRole("link", { name: /chrome/i })).toBeNull();
  expect(window.location.pathname).toBe("/my-forms");
});

test.each([
  ["no extension", undefined],
  ["an extension too old to listen", { runtime: { lastError: {}, sendMessage: (_i: string, _m: unknown, r: (x?: unknown) => void) => r() } }],
  ["a panel Chrome refused", { runtime: { sendMessage: (_i: string, _m: unknown, r: (x?: unknown) => void) => r({ opened: false }) } }],
  ["an extension that never answers", { runtime: { sendMessage: () => undefined } }],
])("with %s, the doctor is told it didn't open and what to do", async (_name, chrome) => {
  vi.stubGlobal("chrome", chrome);
  await chooseWebsite();
  expect(await screen.findByText(/breezefill didn't open/i, undefined, { timeout: 4000 })).toBeDefined();
  expect(screen.getByRole("link", { name: "Get the latest version" }).getAttribute("href")).toBe("/install");
  expect(screen.getByText(/click the breezefill icon/i)).toBeDefined();
});

test("signing out goes back to the landing page", async () => {
  const user = userEvent.setup();
  at("/account");
  await user.click(await screen.findByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(window.location.pathname).toBe("/"));
  expect(screen.queryByRole("heading", { name: "My forms" })).toBeNull();
});
