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

test("the real panel sits beside the practice portal, with the forms left", async () => {
  status(1);
  render(<TrialPage />);
  expect((await screen.findByText(/2/, { selector: ".trial-count strong" })).textContent).toBe("2");
  expect(screen.getByTitle("BreezeFill panel").getAttribute("src")).toBe("/ext/panel/panel.html");
  expect(screen.getByTitle("Sample claim portal").getAttribute("src")).toBe("/trial/portal.html");
  expect(screen.queryByRole("dialog")).toBeNull();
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
