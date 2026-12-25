import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import TrialPage from "./Trial";

/** A browser holding `saved`, and a server that answers every call the same. */
function setup(saved: Record<string, string>, status: number, body: unknown = null) {
  const data = new Map(Object.entries(saved));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(
      new Response(body === null ? null : JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
  return data;
}

const CODE = { "breezefill.demo": "7K4M-Q2XP" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("with no code, the gate and not the panel; the right code opens the panel", async () => {
  setup({}, 204);
  render(<TrialPage />);
  const box = await screen.findByLabelText(/demo code/i);
  expect(screen.queryByTitle("BreezeFill panel")).toBeNull();
  fireEvent.change(box, { target: { value: "7K4M-Q2XP" } });
  fireEvent.click(screen.getByRole("button", { name: /open the demo/i }));
  expect((await screen.findByTitle("BreezeFill panel")).getAttribute("src")).toBe("/ext/panel/panel.html");
});

test("coming back with a saved code goes straight to the panel, with no count and no push to pay", async () => {
  setup(CODE, 204);
  render(<TrialPage />);
  expect(await screen.findByTitle("BreezeFill panel")).toBeDefined();
  expect(document.body.textContent).not.toMatch(/subscribe|forms left|trial/i);
});

test("a saved code that has ended says so at the gate", async () => {
  const data = setup(CODE, 403, { detail: { code: "demo_code", message: "This demo code has expired." } });
  render(<TrialPage />);
  expect((await screen.findByRole("alert")).textContent).toMatch(/expired/i);
  expect(screen.queryByTitle("BreezeFill panel")).toBeNull();
  expect(data.has("breezefill.demo")).toBe(false);
});

test("in the demo, the insurer-website option explains itself and leads back", async () => {
  setup(CODE, 204);
  render(<TrialPage />);
  await screen.findByTitle("BreezeFill panel");
  act(() => window.__breezefillTrial!.install());
  expect(screen.getByRole("heading", { name: /happens in chrome/i })).toBeDefined();
  expect(screen.queryByRole("link", { name: /download breezefill/i })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /back to the panel/i }));
  expect(screen.queryByRole("heading", { name: /happens in chrome/i })).toBeNull();
});

test("the demo offers signing in and creating an account, each on its own page", async () => {
  setup(CODE, 204);
  render(<TrialPage />);
  await screen.findByTitle("BreezeFill panel");
  expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/signin");
  expect(screen.getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe("/get");
  expect(document.body.textContent).not.toMatch(/unlimited|signed in as/i);
});
