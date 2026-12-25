import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DemoGate, InstallPage, recoveryTokenOf } from "./Account";
import { DOWNLOAD_URL, STORE_URL } from "./landing/config";
import { mapClaim } from "./api";
import ClaimApp from "./ClaimApp";

const store = vi.hoisted(() => ({ ready: false }));
vi.mock("./landing/config", async (real) => ({
  ...(await real<typeof import("./landing/config")>()),
  get STORE_READY() {
    return store.ready;
  },
}));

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

const REFUSED = {
  detail: { code: "demo_code", message: "That code was not recognised. Check it and try again." },
};

describe("the demo code", () => {
  const type = (value: string) => {
    fireEvent.change(screen.getByLabelText(/demo code/i), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: /open the demo/i }));
  };

  test("the right code opens the demo and is remembered", async () => {
    const storage = stubStorage();
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => reply(204, null));
    const onOpen = vi.fn();
    render(<DemoGate onOpen={onOpen} />);
    // A phone's long dash cannot travel in a header, so it must not be kept.
    type(" 7k4m\u2013q2xp");
    await waitFor(() => expect(onOpen).toHaveBeenCalled());
    expect(String(fetched.mock.calls[0][0])).toMatch(/\/demo\/check$/);
    expect(JSON.parse(String(fetched.mock.calls[0][1]?.body))).toEqual({ code: "7K4M-Q2XP" });
    expect(storage.get("breezefill.demo")).toBe("7K4M-Q2XP");
  });

  test("a wrong code says so, opens nothing and is not kept", async () => {
    const storage = stubStorage();
    vi.spyOn(globalThis, "fetch").mockImplementation(() => reply(403, REFUSED));
    const onOpen = vi.fn();
    render(<DemoGate onOpen={onOpen} />);
    type("AAAA-AAAA");
    expect((await screen.findByRole("alert")).textContent).toMatch(/not recognised/i);
    expect(onOpen).not.toHaveBeenCalled();
    expect(storage.has("breezefill.demo")).toBe(false);
  });

  test("the claim form opens on a code, with no count and no push to pay", async () => {
    stubStorage().set("breezefill.demo", "7K4M-Q2XP");
    vi.spyOn(globalThis, "fetch").mockImplementation(() => reply(204, null));
    render(<ClaimApp />);
    expect(await screen.findByRole("heading", { level: 1, name: /consultation notes/i })).toBeDefined();
    expect(document.body.textContent).not.toMatch(/forms left|subscribe/i);
    // Nothing is saved in the demo, so the logo must not lead away from it.
    expect(screen.queryByRole("link", { name: "BreezeFill" })).toBeNull();
  });

  test("a code that ran out is forgotten, and the claim form says why it is shut", async () => {
    const storage = stubStorage();
    storage.set("breezefill.demo", "7K4M-Q2XP");
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      reply(403, { detail: { code: "demo_code", message: "This demo code has expired. Ask us for a new one." } }),
    );
    render(<ClaimApp />);
    expect(await screen.findByText(/has expired/i)).toBeDefined();
    expect(screen.queryByRole("heading", { name: /consultation notes/i })).toBeNull();
    expect(storage.has("breezefill.demo")).toBe(false);
  });

  test("the code travels with the mapping", async () => {
    stubStorage().set("breezefill.demo", "7K4M-Q2XP");
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => reply(200, { form_id: "x", fields: [] }));
    await mapClaim("x", "Dx: URTI.");
    expect(new Headers(fetched.mock.calls[0][1]?.headers).get("X-Demo-Code")).toBe("7K4M-Q2XP");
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
      reply(200, { email: "doc@example.com", username: "drtan", ...account }),
    );
    window.history.replaceState(null, "", "/install");
    render(<InstallPage />);
  };

  test("a welcome, one download from the Chrome Web Store, and how to sign in", async () => {
    store.ready = true;
    signedIn({ paid: true });
    const get = await screen.findByRole("link", { name: "Download the extension" });
    expect(screen.getByRole("heading", { level: 1, name: /welcome/i })).toBeDefined();
    expect(get.getAttribute("href")).toBe(STORE_URL);
    expect(get.getAttribute("target")).toBe("_blank");
    expect(document.body.textContent).toMatch(/email and password/i);
    expect(document.body.textContent).not.toMatch(/licen[cs]e|developer mode/i);
  });

  test("while the store's copy is too old to run, the working build, with how to add it", async () => {
    store.ready = false;
    signedIn({ paid: true });
    const get = await screen.findByRole("link", { name: "Download the extension" });
    expect(get.getAttribute("href")).toBe(DOWNLOAD_URL);
    expect(document.body.textContent).toMatch(/developer mode/i);
  });

  test("an account that has not paid is not offered it", async () => {
    signedIn({ paid: false });
    await waitFor(() => expect(window.location.pathname).toBe("/account"));
    expect(screen.queryByRole("link", { name: /download/i })).toBeNull();
  });
});
