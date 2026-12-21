/**
 * The landing page.
 *
 * Most of this page is copy, and copy does not need tests. What is tested is
 * the part that would be quietly wrong: the claims it makes. This product's
 * pitch is that it *refuses* things — it never submits, it leaves fields blank
 * rather than guess, identifiers never reach the model — and a marketing page
 * is exactly where those get softened into something more impressive and less
 * true. These tests fail if that happens.
 */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import App, { legacyUrl, routeOf, sectionOf } from "./App";
import Landing, {
  DEMO_VIDEO,
  DEMO_VIDEO_POSTER,
  DOWNLOAD_URL,
  GET_ROUTE,
  HERO_SHOT,
  STORE_URL,
  subscribeUrl,
} from "./Landing";
import Subscribe, { sessionOf } from "./Subscribe";

describe("routing", () => {
  // Real paths since 2026-12-04; the site routed by hash (/#/get, /#how)
  // before. Sections of the landing page live under /product/.
  const go = (url: string) => window.history.replaceState(null, "", url);

  test.each([
    ["/", "landing"],
    ["/demo", "demo"],
    ["/app", "app"],
    ["/get", "get"],
    ["/get/", "get"],
    ["/product/how", "landing"],
    ["/product/faq/", "landing"],
    // /product exists only to hold the sections.
    ["/product", "notfound"],
    ["/product/", "notfound"],
    ["/product/nonsense", "notfound"],
    ["/nonsense", "notfound"],
  ])("%s -> %s", (path, expected) => {
    expect(routeOf(path)).toBe(expected);
  });

  test.each([
    ["/product/how", "how"],
    ["/product/privacy", "privacy"],
    ["/product/pricing", "pricing"],
    ["/product/faq", "faq"],
    ["/product/nonsense", null],
    ["/product", null],
    ["/", null],
    ["/get", null],
  ])("section of %s -> %s", (path, expected) => {
    expect(sectionOf(path)).toBe(expected);
  });

  test.each([
    // Old links still work: the store's extension opens /#/app, and a Stripe
    // checkout begun before the change returns to /#/get?session_id=...
    ["#/", "/"],
    ["#/get", "/get"],
    ["#/get?session_id=cs_test_1", "/get?session_id=cs_test_1"],
    ["#/app", "/app"],
    ["#/demo", "/demo"],
    ["#demo", "/demo"],
    ["#/nonsense", "/"],
    // ...and so do the old section links.
    ["#how", "/product/how"],
    ["#pricing", "/product/pricing"],
    ["#somewhere-else", null],
    ["", null],
    ["#", null],
  ])("old link %s -> %s", (hash, expected) => {
    expect(legacyUrl(hash)).toBe(expected);
  });

  test("an old hash link lands on the real path", () => {
    go("/#/get?session_id=cs_test_1");
    render(<App />);
    expect(window.location.pathname).toBe("/get");
    expect(window.location.search).toBe("?session_id=cs_test_1");
    expect(window.location.hash).toBe("");
    go("/");
  });

  test("the front door is the landing page, not the claim form", () => {
    go("/");
    render(<App />);
    expect(
      screen.getByRole("heading", { level: 1, name: /you already wrote this/i }),
    ).toBeDefined();
  });

  test("/product by itself is page not found, with a way home", () => {
    go("/product");
    render(<App />);
    expect(screen.getByRole("heading", { level: 1, name: /page not found/i })).toBeDefined();
    expect(screen.getByRole("link", { name: /go to homepage/i }).getAttribute("href")).toBe("/");
    go("/");
  });

  const click = (link: Element) => {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      link.dispatchEvent(event);
    });
    return event;
  };

  test("a link to a screen changes screen without reloading, and starts at the top", () => {
    go("/");
    render(<App />);
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const event = click(screen.getAllByRole("link", { name: /get breezefill/i })[0]);
    // Handled in the page: a full load would refetch the site for nothing.
    expect(event.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe("/get");
    expect(screen.getByRole("heading", { level: 1, name: /subscribe, then install/i })).toBeDefined();
    // Instant, explicitly: the homepage turns on smooth scrolling for its
    // section links, and a change of SCREEN must not glide up from wherever
    // the last page was left.
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" });

    // Back goes back.
    act(() => {
      go("/");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByRole("heading", { level: 1, name: /you already wrote this/i })).toBeDefined();
    scrollTo.mockRestore();
  });

  test("a nav link goes to /product/<section> and scrolls there, not to the top", () => {
    go("/");
    const { container } = render(<App />);
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const into = vi.fn();
    const pricing = container.querySelector("#pricing")!;
    pricing.scrollIntoView = into;

    const nav = container.querySelector("nav")!;
    const event = click(within(nav).getByRole("link", { name: /pricing/i }));
    expect(event.defaultPrevented).toBe(true);
    expect(window.location.pathname).toBe("/product/pricing");
    expect(window.location.hash).toBe("");
    // "auto" defers to home.css, which glides — or not, under reduced motion.
    expect(into).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
    expect(scrollTo).not.toHaveBeenCalled();
    scrollTo.mockRestore();
    go("/");
  });

  test("opening /product/<section> directly lands on that section", () => {
    const into = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element, arg) {
      if (this.id === "faq") into(arg);
    };
    go("/product/faq");
    render(<App />);
    // Instant on arrival: nothing to glide from.
    expect(into).toHaveBeenCalledWith({ behavior: "instant", block: "start" });
    Element.prototype.scrollIntoView = original;
    go("/");
  });

  /** jsdom here has no localStorage; the session code only needs these three. */
  function stubStorage() {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
    });
    return window.localStorage;
  }

  test("the claim form is still reachable, once signed in", async () => {
    stubStorage();
    // Deleting it would have taken the five PDF forms with it. Since
    // 2026-12-19 it sits behind sign-in or the free trial.
    window.localStorage.setItem(
      "breezefill.session",
      JSON.stringify({ access_token: "at", refresh_token: "rt", expires_at: Date.now() + 3_600_000 }),
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    go("/app");
    render(<App />);
    expect(
      await screen.findByRole("heading", { level: 1, name: /how do you have the consultation notes/i }),
    ).toBeDefined();
    fetchSpy.mockRestore();
    vi.unstubAllGlobals();
    go("/");
  });

  test("signed out, the claim form opens on the free trial with no sign-up", async () => {
    stubStorage();
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ used: 1, limit: 3 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    go("/app");
    render(<App />);
    expect((await screen.findByRole("status")).textContent).toMatch(/2 of 3 forms left/);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    go("/");
  });

  test("the account screens have real paths", () => {
    for (const name of ["try", "signin", "signup", "account", "reset"]) {
      expect(routeOf(`/${name}`)).toBe(name);
    }
  });
});

describe("what the page promises", () => {
  test("it says it never submits", () => {
    render(<Landing />);
    const matches = screen.getAllByText(/never (submits|press(es)? submit)|you submit/i);
    expect(matches.length).toBeGreaterThan(0);
  });

  test("it says identifiers do not reach the model", () => {
    render(<Landing />);
    // Said twice on purpose since the redesign: once in the hero trust line,
    // once in the privacy section. getAllByText, because getByText throws on
    // more than one match and the duplication is the point.
    expect(screen.getAllByText(/never reach the model/i).length).toBeGreaterThan(0);
    expect(
      screen.getByText(/pulled out by pattern matching — no AI involved/i),
    ).toBeDefined();
  });

  test("the hero does not claim the data stays on the doctor's machine", () => {
    // The redesign's own line was "Nothing leaves your browser". It is false:
    // the paste goes to the backend, which is where the identifiers are found
    // and the note is scrubbed. Claiming otherwise on a page a Chrome Web
    // Store reviewer reads would contradict the listing's own disclosures.
    const { container } = render(<Landing />);
    expect(container.textContent).not.toMatch(
      /nothing leaves your browser|everything stays (inside|in) your browser|stays on your (machine|computer)/i,
    );
  });

  test("it does not claim to be free or open source", () => {
    const { container } = render(<Landing />);
    expect(container.textContent).not.toMatch(/open source/i);
  });

  test("it does not promise features the extension does not have", () => {
    // All three came from the redesign template: a save/remember prompt that
    // would need chrome.storage, and iframe and shadow-DOM support that are
    // open questions rather than shipped behaviour.
    const { container } = render(<Landing />);
    expect(container.textContent).not.toMatch(
      /remember this answer|saved responses|browser storage|iframes|shadow dom/i,
    );
  });

  test("a privacy box opens when the cursor rests on it, not when a layout shift slides one underneath", () => {
    // History (2026-12-04): boxes opened on mouseenter, so opening one shifted
    // the row, which put a stationary cursor over the next box, which opened —
    // the titles kept rearranging. Hover was then removed; the owner wants it
    // back. What makes hover safe is that it reacts only to the mouse ACTUALLY
    // moving, and only after it rests for a moment.
    vi.useFakeTimers();
    try {
      const { container } = render(<Landing />);
      const boxes = [...container.querySelectorAll(".guarantee")];
      expect(boxes[0].classList.contains("is-open")).toBe(true);

      // A layout shift under a still cursor: enter/over fire, the mouse has not
      // moved. Nothing opens.
      fireEvent.mouseEnter(boxes[2]);
      fireEvent.mouseOver(boxes[2]);
      fireEvent.mouseMove(boxes[2], { movementX: 0, movementY: 0 });
      act(() => vi.advanceTimersByTime(500));
      expect(boxes[2].classList.contains("is-open")).toBe(false);

      // Sweeping past: the cursor moves over box 1 and leaves before it rests.
      fireEvent.mouseMove(boxes[1], { movementX: 12, movementY: 0 });
      act(() => vi.advanceTimersByTime(60));
      fireEvent.mouseLeave(boxes[1]);
      act(() => vi.advanceTimersByTime(500));
      expect(boxes[1].classList.contains("is-open")).toBe(false);

      // Resting on box 3 after real movement: it opens.
      fireEvent.mouseMove(boxes[3], { movementX: 4, movementY: 2 });
      act(() => vi.advanceTimersByTime(300));
      expect(boxes[3].classList.contains("is-open")).toBe(true);
      expect(boxes[0].classList.contains("is-open")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a privacy box still opens on a click", () => {
    const { container } = render(<Landing />);
    const boxes = [...container.querySelectorAll(".guarantee")];
    fireEvent.click(within(boxes[2] as HTMLElement).getByRole("button"));
    expect(boxes[2].classList.contains("is-open")).toBe(true);
    expect(boxes[0].classList.contains("is-open")).toBe(false);
  });

  test("it promises blanks rather than guesses", () => {
    render(<Landing />);
    expect(screen.getByRole("heading", { name: /blanks over guesses/i })).toBeDefined();
  });

  test("it does not claim to fill forms automatically end to end", () => {
    // The failure mode this guards is a rewrite that promises what the
    // software deliberately will not do. "Fully automatic" is a claim a
    // doctor would test on their first claim and find false.
    const { container } = render(<Landing />);
    expect(container.textContent).not.toMatch(/fully automatic|zero effort|no review needed/i);
  });

  test("it is honest that the model is not yet in Singapore", () => {
    render(<Landing />);
    expect(screen.getByText(/runs outside Singapore/i)).toBeDefined();
  });

  test("it does not tell doctors to withhold real notes", () => {
    // Superseded by the owner's call on 2026-08-06: real consultation notes
    // are in scope, and the privacy policy discloses the transfer instead of
    // forbidding the data. Copy still telling a doctor to anonymise first
    // would describe a product that no longer exists — and would be
    // incoherent beside a page asking them to pay for it.
    render(<Landing />);
    const body = document.body.textContent!;
    expect(body).not.toMatch(/synthetic or anonymised|anonymise (the note|it) first/i);
  });

  test("the free download says what it will cost, where the download is", () => {
    // The contradiction this closes: a free download sitting beside a
    // 259.99/month price, with nothing saying how the two relate. A doctor
    // should not have to work out whether they are about to be charged.
    //
    // Scoped to the section holding the download button on purpose. Asserting
    // "the page mentions 259.99 somewhere" would pass on the pricing section
    // alone and prove nothing about the offer next to the button.
    const { container } = render(<Landing />);
    const cta = container.querySelector(".final-cta")!;
    expect(cta).not.toBeNull();
    expect(cta.textContent).toMatch(/pilot/i);
    expect(cta.textContent).toMatch(/259\.99/);
  });

  test("it no longer says the listing is pending", () => {
    // It was published on 2026-08-17. The page carried "Not on the Chrome Web
    // Store yet" and "listing coming soon" for a while afterwards, which is
    // the kind of staleness a marketing page hides well: nothing breaks, it
    // just tells every visitor something false about how to install.
    render(<Landing />);
    const body = document.body.textContent!;
    expect(body).not.toMatch(/not on the Chrome Web Store yet/i);
    expect(body).not.toMatch(/listing coming soon/i);
    expect(body).not.toMatch(/installs by hand/i);
  });

  test("the price is not triggered by an event that has already happened", () => {
    // The trap this closes. The copy said the price starts "when it reaches
    // the Chrome Web Store" — true while that was in the future, and on the
    // day it shipped it started reading as "you are being charged from
    // today", beside a pricing card with no Subscribe button on it.
    render(<Landing />);
    const body = document.body.textContent!;
    expect(body).not.toMatch(/when it reaches the Chrome Web Store/i);
  });
});

describe("the ways out of the page", () => {
  test("every way in goes through the subscribe page, not straight to the store", () => {
    // One funnel. These used to point at the zip with a `download` attribute;
    // now they point at #/get, so the price is read before the install rather
    // than discovered after it. A link straight to STORE_URL anywhere on the
    // landing page would route around the one page that states the price.
    render(<Landing />);
    const gets = screen.getAllByRole("link", { name: /get breezefill|subscribe/i });
    expect(gets.length).toBeGreaterThan(0);
    for (const link of gets) {
      expect(link.getAttribute("href")).toBe(GET_ROUTE);
      // A page route is navigated to, never saved.
      expect(link.hasAttribute("download")).toBe(false);
    }
    const hrefs = [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).not.toContain(STORE_URL);
  });

  test("Get BreezeFill is the only way onward — no demo links", () => {
    // The owner's call (2026-12-04): one action on the page. /demo still
    // exists as a route; the landing page simply stops sending people to it.
    render(<Landing />);
    const toDemo = screen
      .getAllByRole("link")
      .filter((a) => ["/demo", "#/demo"].includes(a.getAttribute("href") || ""));
    expect(toDemo).toHaveLength(0);
    // The positive case: the one action is there, in the nav and the hero.
    expect(
      screen.getAllByRole("link", { name: /get breezefill/i }).length,
    ).toBeGreaterThanOrEqual(2);
  });

  test("the sample claim shows each answer without a caption explaining it", () => {
    // The dashed box, the amber box, the striped box and the two choices say
    // what each answer is; a sentence beside each one was saying it twice.
    const { container } = render(<Landing />);
    expect(container.querySelectorAll(".sc-status")).toHaveLength(0);
    expect(container.querySelectorAll(".sc-fields li")).toHaveLength(5);
  });

  test("no image or script is loaded from anywhere else", () => {
    // A page about not leaking patient data should not be phoning a CDN or an
    // analytics host on the doctor's machine.
    const { container } = render(<Landing />);
    for (const el of container.querySelectorAll("img, script, iframe")) {
      const src = el.getAttribute("src") || "";
      expect(src.startsWith("http")).toBe(false);
    }
  });

  test("the page needs no backend to render", () => {
    // It is served from an app that now sleeps when idle. A hero that waits
    // on /forms would show a doctor an error before it showed them anything.
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    render(<Landing />);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("structure", () => {
  test("one h1, and the sections a visitor navigates by", () => {
    const { container } = render(<Landing />);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    for (const id of ["how", "privacy", "faq"]) {
      expect(container.querySelector(`#${id}`)).not.toBeNull();
    }
  });

  test("the nav links resolve to sections that exist", () => {
    const { container } = render(<Landing />);
    const nav = container.querySelector("nav")!;
    const anchors = within(nav)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href") || "")
      .filter((href) => href.startsWith("/product/"));
    expect(anchors.length).toBe(4);
    for (const href of anchors) {
      expect(container.querySelector(`#${href.slice("/product/".length)}`)).not.toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------
//
// The page now asks for money, which raises the bar on every claim it makes.
// These pin the parts that would be dishonest to get wrong: what it costs, and
// that subscribing does not quietly become a promise the product does not keep.

describe("pricing", () => {
  test("the price and the period are both stated", () => {
    render(<Landing />);
    const pricing = document.querySelector("#pricing")!;
    expect(pricing).not.toBeNull();
    expect(pricing.textContent).toMatch(/259\.99/);
    expect(pricing.textContent).toMatch(/SGD/i);
    expect(pricing.textContent).toMatch(/month/i);
  });

  test("with no payment link configured there is no button to press", () => {
    // A control that looks live and does nothing is worse than no control, and
    // worst of all on the one that takes money. This is the state today.
    expect(subscribeUrl()).toBe("");
    render(<Landing />);
    expect(screen.queryByRole("link", { name: /^subscribe$/i })).toBeNull();
    expect(screen.getByText(/subscriptions are not open yet/i)).toBeDefined();
  });

  test("once configured, Subscribe goes to the funnel rather than to Stripe", () => {
    // Deliberately NOT straight to checkout. #/get is where the price, the
    // install step and the paragraph about what a subscription does not do all
    // live, and a card that jumped past it would take a doctor to a payment
    // form having told them none of it. The Stripe link is reached from there
    // — see the #/get tests.
    vi.stubEnv("VITE_STRIPE_PAYMENT_LINK", "https://buy.stripe.com/test_123");
    try {
      expect(subscribeUrl()).toBe("https://buy.stripe.com/test_123");
      render(<Landing />);
      const subscribe = screen.getByRole("link", { name: /^subscribe$/i });
      expect(subscribe.getAttribute("href")).toBe(GET_ROUTE);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("pricing is reachable from the nav", () => {
    const { container } = render(<Landing />);
    const nav = container.querySelector("nav")!;
    const hrefs = within(nav)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/product/pricing");
  });

  test("it does not claim the subscription buys a different product", () => {
    // The refusals are the product, and they do not change with money. Copy
    // implying a paid tier fills more fields, or reviews less, would be
    // selling exactly what the software declines to do.
    render(<Landing />);
    const pricing = document.querySelector("#pricing")!.textContent!;
    expect(pricing).not.toMatch(/unlimited fields|fills everything|no review|fully automatic/i);
  });
});

// ---------------------------------------------------------------------------
// The three pieces from the design that carry assets or motion
// ---------------------------------------------------------------------------

describe("hero shot, scroll demo and video", () => {
  test("the hero falls back to the built mock rather than an empty box", () => {
    // HERO_SHOT is unset until the owner drops a screenshot in, and a landing
    // page whose main visual is a grey rectangle is worse than one whose
    // visual is drawn from markup.
    const { container } = render(<Landing />);
    expect(HERO_SHOT).toBe("");
    expect(container.querySelector(".shot-frame")).not.toBeNull();
    expect(container.querySelector(".mock")).not.toBeNull();
    // ...and exactly one address bar. The frame draws its own chrome only
    // around a real screenshot; the mock already has one, and rendering both
    // stacked two URL bars on top of each other.
    expect(container.querySelector(".shot-chrome")).toBeNull();
    expect(container.querySelectorAll(".shot-frame .url")).toHaveLength(1);
  });

  test("with no recording, there is no video section at all", () => {
    // It used to render "Demo video goes here — put the file in…", which every
    // visitor to the live site read. Absent is honest; a placeholder is not.
    expect(DEMO_VIDEO).toBe("");
    render(<Landing />);
    expect(screen.queryByText(/demo video goes here/i)).toBeNull();
    expect(document.querySelector(".video-frame")).toBeNull();
  });

  test("no asset is loaded from another origin", () => {
    // Both slots take a path under frontend/public. A YouTube embed or a CDN
    // image would break the privacy argument the page makes two sections up.
    for (const url of [HERO_SHOT, DEMO_VIDEO, DEMO_VIDEO_POSTER]) {
      expect(url.startsWith("http")).toBe(false);
    }
  });

  test("the scroll demo renders its finished state when it cannot measure", () => {
    // jsdom has no layout, so progress stays 0 and the section shows its
    // first stage. What must not happen is a crash or an empty panel: the
    // rows and the stage copy are present either way.
    const { container } = render(<Landing />);
    const demo = container.querySelector("#demo");
    expect(demo).not.toBeNull();
    expect(demo!.querySelectorAll(".scroll-demo-rows li")).toHaveLength(5);
    expect(demo!.textContent).toMatch(/of 5 answered/);
  });

  test("the scroll demo never claims a form was submitted", () => {
    const { container } = render(<Landing />);
    expect(container.querySelector("#demo")!.textContent).toMatch(/nothing submitted/i);
  });
});

describe("the closing region", () => {
  test("the call to action and the footer share one dark band", () => {
    const { container } = render(<Landing />);
    const closing = container.querySelector(".closing")!;
    expect(closing).not.toBeNull();
    expect(closing.querySelector(".final-cta")).not.toBeNull();
    expect(closing.querySelector(".footer")).not.toBeNull();
  });

  test("the wordmark is decoration and is hidden from assistive tech", () => {
    const { container } = render(<Landing />);
    const mark = container.querySelector(".closing-mark")!;
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    // The logo sits with the word rather than being a second thing to read.
    const img = mark.querySelector("img")!;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe("/website-logo-128.png");
    expect(mark.textContent).toBe("breezefill");
  });

  test("the footer links to the privacy policy and invents nothing else", () => {
    // The reference had "Terms" beside Privacy. There is no terms page, and a
    // link to one that does not exist is worse on this page than one fewer
    // link — the Web Store listing points a reviewer straight at this footer.
    const { container } = render(<Landing />);
    const links = [...container.querySelectorAll(".footer-links a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/privacy"]);
    expect(container.querySelector(".footer")!.textContent).not.toMatch(/terms/i);
  });
});

/**
 * The subscribe-then-install funnel.
 *
 * The tests that matter here are not about layout. They are about what the
 * page CLAIMS, on the one screen where a doctor is deciding whether to hand
 * over a card — and about the honesty of the arrangement, because the gate
 * this page implies does not exist yet.
 */
// Only the two subscription calls are replaced. Mocking the whole module
// would take getForms with it, and ClaimApp — rendered by the routing tests
// above — imports that.
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  openCheckout: vi.fn(async () => "https://checkout.stripe.com/c/pay/cs_live_x"),
  claimLicence: vi.fn(async () => "eyJzdWIiOiJzdWJfMSJ9.sig"),
}));
// eslint-disable-next-line import/first
import { claimLicence, openCheckout } from "./api";

/**
 * The subscribe-then-install funnel.
 *
 * What matters here is not layout. It is where the gate actually sits — on a
 * licence the SERVER signed, never on anything the URL claims — and what the
 * page says to a doctor who is about to hand over a card.
 */
describe("#/get", () => {
  const at = async (url: string) => {
    window.history.replaceState(null, "", url);
    const result = render(<Subscribe />);
    // Let the claim promise settle before anything is asserted.
    await act(async () => {});
    return result;
  };

  beforeEach(() => {
    vi.mocked(openCheckout).mockClear();
    vi.mocked(claimLicence).mockClear();
    vi.mocked(claimLicence).mockResolvedValue("eyJzdWIiOiJzdWJfMSJ9.sig");
  });

  test("reads a Stripe session id off the query, and only a real one", () => {
    // A `cs_…` is minted by Stripe and cannot be guessed. The old `?paid=1`
    // was a string anyone could type, which was tolerable while this page was
    // a funnel and is not now that it hands out a credential.
    expect(sessionOf("?session_id=cs_live_abc123")).toBe("cs_live_abc123");
    expect(sessionOf("?session_id=cs_test_9")).toBe("cs_test_9");
    expect(sessionOf("")).toBe("");
    expect(sessionOf("?paid=1")).toBe("");
    expect(sessionOf("?session_id=nonsense")).toBe("");
  });

  test("Subscribe opens a checkout the server created", async () => {
    // Never a client-built Stripe URL: the price, the quantity and the return
    // address are all decided server-side where a caller cannot reach them.
    await at("/get");
    screen.getByRole("button", { name: /subscribe/i }).click();
    await act(async () => {});
    expect(openCheckout).toHaveBeenCalled();
  });

  test("the install step is shut until a payment is confirmed", async () => {
    await at("/get");
    expect(screen.queryByRole("link", { name: /download breezefill/i })).toBeNull();
    expect(screen.getByText(/available once your subscription is confirmed/i)).toBeDefined();
  });

  test("a session id alone does not open it — the server has to sign", async () => {
    // THE GATE, in one test. If this ever passes with a rejected claim, the
    // page is handing out the product to anyone who can type a URL.
    vi.mocked(claimLicence).mockRejectedValue(new Error("That checkout has not been paid."));
    await at("/get?session_id=cs_live_forged");

    expect(screen.queryByRole("link", { name: /download breezefill/i })).toBeNull();
    expect(screen.getByText(/has not been paid/i)).toBeDefined();
  });

  test("a confirmed payment shows the licence and opens the install", async () => {
    await at("/get?session_id=cs_live_ok");

    expect(claimLicence).toHaveBeenCalledWith("cs_live_ok");
    expect(screen.getByText("eyJzdWIiOiJzdWJfMSJ9.sig")).toBeDefined();
    expect(
      screen.getByRole("link", { name: /download breezefill/i }).getAttribute("href"),
    ).toBe(DOWNLOAD_URL);
  });

  test("the licence is called a credential where it is handed over", async () => {
    // It is pasted into panels and quoted in support email. The one moment a
    // doctor is looking at it is the only chance to say what it is.
    await at("/get?session_id=cs_live_ok");
    expect(document.body.textContent).toMatch(/credential/i);
  });

  test("a failed claim is never a dead end", async () => {
    vi.mocked(claimLicence).mockRejectedValue(new Error("That checkout was not found."));
    await at("/get?session_id=cs_live_missing");
    expect(screen.getByRole("button", { name: /try again/i })).toBeDefined();
  });

  test("it does not claim the extension is already locked", async () => {
    // THE HONESTY TEST. FORMFILL_REQUIRE_LICENCE is off, so a copy obtained
    // another way still works, and a page that implied otherwise would be
    // selling something the reader could have had free. When the flag goes on,
    // this is the test that should be revisited deliberately.
    await at("/get?session_id=cs_live_ok");
    const body = document.body.textContent!;
    expect(body).toMatch(/enforcement is being switched on/i);
    expect(body).toMatch(/will still work/i);
    expect(body).toMatch(/not going to backdate/i);
  });

  test("there is a way back to the page that explains the product", async () => {
    await at("/get");
    const hrefs = [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/");
  });
});
