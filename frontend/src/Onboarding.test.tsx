/**
 * After paying: one question per screen, each saying why it is asked. What
 * matters: the account exists before the clinic questions start (a doctor who
 * stops halfway has not lost what they paid for), and the signature can be
 * skipped.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DetailsPage, SignUpPage } from "./Onboarding";
import { inkOnly } from "./signature";

vi.mock("./signature", async (real) => ({
  ...(await real<typeof import("./signature")>()),
  readSignature: vi.fn(async () => "UE5H"),
}));

// As it will be once the store has a working copy.
vi.mock("./landing/config", async (real) => ({
  ...(await real<typeof import("./landing/config")>()),
  STORE_READY: true,
}));

type Call = { url: string; method: string; body: Record<string, unknown> | null };
let calls: Call[];
let storage: Map<string, string>;
let detailsStatus: number;
let saved: Record<string, unknown> | null;

beforeEach(() => {
  calls = [];
  detailsStatus = 204;
  saved = null;
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  // Reduced motion: screens change at once, so nothing here waits on a timer.
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input).replace(/^https?:\/\/[^/]+/, "");
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (url.startsWith("/account/checkout-email")) return json(200, { email: "doc@example.com" });
    if (url === "/account/create") return json(200, { access_token: "at", refresh_token: "rt", expires_in: 3600 });
    if (url === "/account/sign-in") return json(200, { access_token: "at2", refresh_token: "rt2", expires_in: 3600 });
    if (url === "/account/details" && method === "PUT") {
      return detailsStatus === 204
        ? new Response(null, { status: 204 })
        : json(detailsStatus, { detail: "Accounts are unavailable just now." });
    }
    if (url === "/account/details") return json(200, saved);
    return json(404, { detail: "unexpected" });
  });
  window.history.replaceState(null, "", "/signup?session_id=cs_test_1");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const puts = () => calls.filter((c) => c.method === "PUT").map((c) => c.body);
const heading = () => screen.getByRole("heading", { level: 1 }).textContent ?? "";

async function answer(user: ReturnType<typeof userEvent.setup>, label: string, value: string) {
  const input = await screen.findByLabelText(label);
  await user.clear(input);
  await user.type(input, `${value}{Enter}`);
}

async function toSignature(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("doc@example.com"));
  await user.keyboard("{Enter}");
  await answer(user, "Username", "drtan");
  await answer(user, "Password", "correct-horse");
  await answer(user, "Password again", "correct-horse");
  await answer(user, "Your full name", "Dr Synthetic Tan");
  await answer(user, "MCR number", "m12345a");
  await answer(user, "Clinic name", "Sample Clinic");
  await answer(user, "Clinic address", "1 Sample Road");
  await answer(user, "Clinic phone number", "6000 0000");
  await screen.findByText(/e-signature/i, { selector: "h1" });
}

async function confirm(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("heading", { name: "Check your details" });
  await user.click(screen.getAllByRole("button", { name: "Confirm" })[0]);
}

const FULL = {
  full_name: "Dr Synthetic Tan", mcr_number: "M12345A", clinic_name: "Sample Clinic",
  clinic_address: "1 Sample Road", clinic_phone: "6000 0000",
};

test("one question at a time, each with a reason, and the signature can be skipped", async () => {
  const user = userEvent.setup();
  render(<SignUpPage />);
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(screen.getByText("Question 1 of 10")).toBeDefined();
  expect(document.querySelector(".tf-description")?.textContent).toBeTruthy();
  await toSignature(user);

  // Everything but the signature is already saved, so skipping loses nothing.
  expect(puts()).toEqual([{ ...FULL, signature: null }]);
  expect(screen.getByText(/^Optional/)).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Skip for now" }));
  await confirm(user);
  await waitFor(() => expect(window.location.pathname).toBe("/install"));
  expect(puts()).toHaveLength(1);
});

test("an uploaded signature is shown, then saved with the rest", async () => {
  const user = userEvent.setup();
  render(<SignUpPage />);
  await toSignature(user);
  await user.upload(screen.getByLabelText("Choose image"), new File(["x"], "sig.png", { type: "image/png" }));
  expect((await screen.findByAltText("Your signature")).getAttribute("src")).toBe("data:image/png;base64,UE5H");
  expect(screen.queryByRole("button", { name: "Skip for now" })).toBeNull();
  await user.click(screen.getAllByRole("button", { name: "OK" })[0]);
  await screen.findByRole("heading", { name: "Check your details" });
  expect(screen.getByAltText("Your signature")).toBeDefined();
  await confirm(user);
  await waitFor(() => expect(window.location.pathname).toBe("/install"));
  expect(puts().slice(-1)[0]).toEqual({ ...FULL, signature: "UE5H" });
});

test("the last page shows every answer, and each can be changed before confirming", async () => {
  const user = userEvent.setup();
  render(<SignUpPage />);
  await toSignature(user);
  await user.click(screen.getByRole("button", { name: "Skip for now" }));
  await screen.findByRole("heading", { name: "Check your details" });
  const page = document.querySelector(".tf-check")!.textContent!;
  for (const shown of ["doc@example.com", "drtan", ...Object.values(FULL), "None. You sign by hand."]) {
    expect(page).toContain(shown);
  }
  expect(document.body.textContent).not.toContain("correct-horse");
  expect(window.location.pathname).toBe("/details"); // nothing has moved on by itself

  // One change, then straight back here, not through the questions after it.
  await user.click(screen.getByRole("button", { name: "Change Clinic name" }));
  await answer(user, "Clinic name", "Better Clinic");
  await screen.findByText("Better Clinic");
  await user.click(screen.getByRole("button", { name: "Change Username" }));
  await answer(user, "Username", "drtan2");
  await user.click(await screen.findByRole("button", { name: "Change Password" }));
  await answer(user, "Password", "better-horse");
  await answer(user, "Password again", "better-horse");
  await confirm(user);

  await waitFor(() => expect(window.location.pathname).toBe("/install"));
  expect(calls.filter((c) => c.url === "/account/create")).toHaveLength(1);
  expect(calls.find((c) => c.url === "/account/sign-in")?.body).toEqual({
    password: "correct-horse", email: "doc@example.com", username: "drtan2", new_password: "better-horse",
  });
  expect(puts().slice(-1)[0]).toEqual({ ...FULL, clinic_name: "Better Clinic", signature: null });
});

test("the account is made before the clinic questions, once, and a reload carries on from there", async () => {
  const user = userEvent.setup();
  render(<SignUpPage />);
  await screen.findByDisplayValue("doc@example.com");
  await user.keyboard("{Enter}");
  await answer(user, "Username", "drtan");
  await answer(user, "Password", "correct-horse");
  await answer(user, "Password again", "something-else");
  expect(screen.getByRole("alert").textContent).toMatch(/do not match/);
  expect(calls.some((c) => c.url === "/account/create")).toBe(false);
  await answer(user, "Password again", "correct-horse");
  await screen.findByLabelText("Your full name");
  expect(calls.filter((c) => c.url === "/account/create")).toHaveLength(1);
  expect(window.location.pathname).toBe("/details");
  // No way back into making the account a second time.
  expect((screen.getAllByRole("button", { name: "Previous question" })[0] as HTMLButtonElement).disabled).toBe(true);
});

test("an empty answer is refused in place", async () => {
  const user = userEvent.setup();
  render(<SignUpPage />);
  await screen.findByDisplayValue("doc@example.com");
  await user.keyboard("{Enter}");
  await screen.findByLabelText("Username");
  await user.keyboard("{Enter}");
  expect(screen.getByRole("alert")).toBeDefined();
  expect(heading()).toMatch(/username/i);
});

test("if the details cannot be saved the doctor can retry or go on to the install page", async () => {
  const user = userEvent.setup();
  detailsStatus = 503;
  render(<SignUpPage />);
  await toSignature(user).catch(() => undefined);
  expect((await screen.findByRole("alert")).textContent).toMatch(/unavailable/);
  expect(screen.getByRole("link", { name: "Continue" }).getAttribute("href")).toBe("/install");
});

test("/details opens on what was saved, and a saved signature can be removed", async () => {
  const user = userEvent.setup();
  storage.set("breezefill.session", JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 }));
  saved = { ...FULL, signature: "UE5H" };
  window.history.replaceState(null, "", "/details");
  render(<DetailsPage />);
  await screen.findByDisplayValue("Dr Synthetic Tan");
  expect(screen.getByText("Question 1 of 6")).toBeDefined();
  for (const label of ["MCR number", "Clinic name", "Clinic address", "Clinic phone number"]) {
    await user.keyboard("{Enter}");
    await screen.findByLabelText(label);
  }
  await user.keyboard("{Enter}");
  await screen.findByAltText("Your signature");
  await user.click(screen.getByRole("button", { name: "Remove" }));
  await user.click(screen.getByRole("button", { name: "Continue without a signature" }));
  await confirm(user);
  await waitFor(() => expect(window.location.pathname).toBe("/account"));
  expect(puts().slice(-1)[0]).toEqual({ ...FULL, signature: null });
});

test("inkOnly keeps the ink, clears the paper and crops to it", () => {
  // 5x4 grey paper with two dark pixels at (1,1) and (3,2).
  const px = new Uint8ClampedArray(5 * 4 * 4).fill(200);
  for (let i = 3; i < px.length; i += 4) px[i] = 255;
  for (const [x, y] of [[1, 1], [3, 2]]) px.set([10, 10, 60, 255], (y * 5 + x) * 4);
  const box = inkOnly(px, 5, 4);
  expect(box).toEqual({ x: 1, y: 1, w: 3, h: 2 });
  expect(px[(1 * 5 + 1) * 4 + 3]).toBe(255);
  expect(px[3]).toBe(0);
  const blank = new Uint8ClampedArray(5 * 4 * 4).fill(255);
  expect(inkOnly(blank, 5, 4)).toBeNull();
});

test("typing while a question slides away does not change the answer just given", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false })); // the slide is on
  const user = userEvent.setup();
  render(<SignUpPage />);
  await waitFor(() => expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("doc@example.com"));
  await user.keyboard("{Enter}");
  const email = screen.getByLabelText("Email") as HTMLInputElement; // still on screen, leaving
  fireEvent.change(email, { target: { value: "doc@example.comdrtan" } });
  expect(email.value).toBe("doc@example.com");
  // The next question takes typing as usual.
  const username = (await screen.findByLabelText("Username")) as HTMLInputElement;
  await user.type(username, "drtan");
  expect(username.value).toBe("drtan");
});
