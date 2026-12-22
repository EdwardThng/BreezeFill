import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import TrialPage from "./Trial";

function status(used: number) {
  vi.spyOn(globalThis, "fetch").mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify({ used, limit: 3 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

afterEach(() => vi.restoreAllMocks());

test("the real panel, alone, with the forms left", async () => {
  status(1);
  render(<TrialPage />);
  expect((await screen.findByText(/2/, { selector: ".trial-count strong" })).textContent).toBe("2");
  expect(screen.getByTitle("BreezeFill panel").getAttribute("src")).toBe("/ext/panel/panel.html");
  expect(screen.queryByTitle("Sample claim portal")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("on the free trial, the insurer-website option is for subscribers only", async () => {
  status(0);
  render(<TrialPage />);
  await screen.findByText(/3/, { selector: ".trial-count strong" });
  act(() => window.__breezefillTrial!.install());
  expect(screen.getByRole("heading", { name: /available after you subscribe/i })).toBeDefined();
  expect(screen.getAllByRole("link", { name: /^subscribe$/i }).length).toBe(2);
  expect(screen.queryByRole("link", { name: /download breezefill/i })).toBeNull();
});

test("the third form counts but does not end the trial mid-fill; a refusal does", async () => {
  status(2);
  render(<TrialPage />);
  await screen.findByText(/1/, { selector: ".trial-count strong" });
  act(() => window.__breezefillTrial!.counted(3));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => window.__breezefillTrial!.exhausted());
  expect(screen.getByRole("dialog").textContent).toMatch(/that was your free trial/i);
});

test("arriving with no forms left shows the end of the trial", async () => {
  status(3);
  render(<TrialPage />);
  expect((await screen.findByRole("dialog")).textContent).toMatch(/subscribe/i);
});

test("signed in with master access, the trial is unlimited and never ends", async () => {
  const data = new Map<string, string>([
    [
      "breezefill.session",
      JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 }),
    ],
  ]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  });
  vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
    Promise.resolve(
      new Response(
        JSON.stringify(
          String(input).endsWith("/account")
            ? { email: "owner@example.com", username: "owner", paid: true, licence: "key", trial_used: 0, trial_limit: 3 }
            : { used: 3, limit: 3 },
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
  render(<TrialPage />);
  expect(await screen.findByText(/unlimited/i)).toBeDefined();
  expect(window.__breezefillTrial!.licence).toBe("key");
  act(() => window.__breezefillTrial!.exhausted());
  expect(screen.queryByRole("dialog")).toBeNull();
  vi.unstubAllGlobals();
});
