/**
 * The worker's two ways to open the panel: the toolbar icon, and a click on
 * breezefill.com. The second is a door from a website into the extension, so
 * what it refuses is asserted beside what it does.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, test, vi } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (path) => readFileSync(resolve(HERE, path), "utf8");
const MANIFEST = JSON.parse(read("manifest.json"));

let onIcon;
let onExternal;
let onPanel;
let open;

beforeEach(() => {
  open = vi.fn(() => Promise.resolve());
  const chrome = {
    action: { onClicked: { addListener: (f) => (onIcon = f) } },
    runtime: {
      onMessageExternal: { addListener: (f) => (onExternal = f) },
      onMessage: { addListener: (f) => (onPanel = f) },
    },
    sidePanel: { open },
  };
  new Function("chrome", read("background.js"))(chrome);
});

const SITE = { origin: "https://breezefill.com", tab: { id: 7, windowId: 3 } };

test("the icon still opens the panel on its own tab", () => {
  onIcon({ id: 7 });
  expect(open).toHaveBeenCalledWith({ tabId: 7 });
});

test("the site's click opens the panel for the window, before anything is awaited", async () => {
  const reply = vi.fn();
  // true keeps the channel open for the reply.
  expect(onExternal({ type: "open-panel" }, SITE, reply)).toBe(true);
  expect(open).toHaveBeenCalledWith({ windowId: 3 });
  await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ opened: true }));
});

/** What the panel is told when it loads and asks whether the site opened it. */
const askedBy = (windowId) => {
  const reply = vi.fn();
  onPanel({ target: "breezefill-worker", action: "opened-from-site", windowId }, {}, reply);
  return reply.mock.calls[0][0];
};

test("a panel the site opened is told so once, in that window only", () => {
  expect(askedBy(3)).toBe(false);
  onExternal({ type: "open-panel" }, SITE, vi.fn());
  expect(askedBy(4)).toBe(false);
  expect(askedBy(3)).toBe(true);
  expect(askedBy(3)).toBe(false);
});

test("a panel opened from the icon, or long after the site's click, is not", () => {
  onExternal({ type: "open-panel" }, SITE, vi.fn());
  onIcon({ id: 7 });
  expect(askedBy(3)).toBe(false);

  vi.useFakeTimers();
  onExternal({ type: "open-panel" }, SITE, vi.fn());
  vi.advanceTimersByTime(60_000);
  expect(askedBy(3)).toBe(false);
  vi.useRealTimers();
});

test("a message meant for the panel is not answered by the worker", () => {
  const reply = vi.fn();
  onPanel({ target: "breezefill-panel", action: "page-changed" }, {}, reply);
  expect(reply).not.toHaveBeenCalled();
});

test("a panel Chrome would not open is reported, not claimed", async () => {
  open.mockImplementation(() => Promise.reject(new Error("no gesture")));
  const reply = vi.fn();
  onExternal({ type: "open-panel" }, SITE, reply);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ opened: false }));
});

test.each([
  ["another site", { type: "open-panel" }, { ...SITE, origin: "https://example.com" }],
  ["a lookalike", { type: "open-panel" }, { ...SITE, origin: "https://breezefill.com.example.com" }],
  ["no tab", { type: "open-panel" }, { origin: SITE.origin }],
  ["another request", { type: "fill" }, SITE],
  ["nothing", undefined, SITE],
])("%s opens nothing", (_name, message, sender) => {
  const reply = vi.fn();
  expect(onExternal(message, sender, reply)).toBeFalsy();
  expect(open).not.toHaveBeenCalled();
  expect(reply).not.toHaveBeenCalled();
});

test("only breezefill.com may send a message, and no page access came with it", () => {
  expect(MANIFEST.externally_connectable).toEqual({ matches: ["https://breezefill.com/*"] });
  expect(MANIFEST.permissions).toEqual(["activeTab", "scripting", "sidePanel", "storage"]);
  expect(MANIFEST.host_permissions).toBeUndefined();
  expect(MANIFEST.content_scripts).toBeUndefined();
});

test("a copy installed by hand has the id the site sends to", () => {
  const hash = createHash("sha256").update(Buffer.from(MANIFEST.key, "base64")).digest("hex");
  const id = [...hash.slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
  expect(read("../frontend/src/landing/config.ts")).toContain(`STORE_ID = "${id}"`);
});
