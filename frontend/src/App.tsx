import { useEffect, useState } from "react";
import { hasSession, InstallPage, isForExtension, ResetPage, SignInPage } from "./Account";
import { DetailsPage, SignUpPage } from "./Onboarding";
import TrialPage from "./Trial";
import ClaimApp from "./ClaimApp";
import Demo from "./Demo";
import Landing from "./Landing";
import MyForms from "./MyForms";
import NotFound from "./NotFound";
import Subscribe from "./Subscribe";

/**
 * Routing, by path and by hand.
 *
 * Three screens and a landing page do not justify a router dependency. Each
 * screen has a real path (/get, /demo, /app); each section of the landing page
 * has one under /product/ (/product/how, …). The backend's SiteFiles hands back
 * this same page for exactly those paths, so a reload or a pasted link lands
 * where it should, and answers anything else page-like with this page under a
 * 404 status, which renders NotFound. /product by itself is deliberately one
 * of those: it exists only to hold the sections (the owner's call, 2026-12-04).
 *
 * Until 2026-12-04 the site routed by hash (/#/get, /#how), because the server
 * had no file called "get" and answered 404. Links of that shape are still out
 * there and cannot all be changed — the extension on the store opens /#/app,
 * and a Stripe checkout begun before the switch returns to
 * /#/get?session_id=… — so they are rewritten to the real path on arrival
 * (see legacyUrl).
 */
export type Route =
  | "landing"
  | "demo"
  | "app"
  | "get"
  | "try"
  | "signin"
  | "signup"
  | "account"
  | "details"
  | "install"
  | "reset"
  | "my-forms"
  | "notfound";

/** Keep in step with SiteFiles.SCREENS in backend/main.py. */
const SCREENS = ["demo", "app", "get", "try", "signin", "signup", "account", "details", "install", "reset", "my-forms"] as const;
/** Keep in step with SiteFiles.SECTION in backend/main.py. */
export const SECTIONS = ["how", "privacy", "try", "pricing", "faq"] as const;

const trim = (pathname: string) => String(pathname || "").replace(/^\/+|\/+$/g, "");

/** The landing-page section a path names, or null. */
export function sectionOf(pathname: string): string | null {
  const match = /^product\/([^/]+)$/.exec(trim(pathname));
  return match && (SECTIONS as readonly string[]).includes(match[1]) ? match[1] : null;
}

export function routeOf(pathname: string): Route {
  const name = trim(pathname);
  if (name === "") return "landing";
  if ((SCREENS as readonly string[]).includes(name)) return name as Route;
  if (sectionOf(pathname)) return "landing";
  return "notfound";
}

/**
 * The real URL an old hash link stands for, or null if the hash is not one.
 *
 * "#/get?session_id=cs_…" -> "/get?session_id=cs_…" (the query is how Stripe
 * hands the page its session, so it is kept); "#how" -> "/product/how".
 * "#demo" was an early alias of "#/demo". Any other hash is left alone.
 */
export function legacyUrl(hash: string): string | null {
  const value = String(hash || "");
  const section = /^#([a-z]+)$/.exec(value);
  if (section && (SECTIONS as readonly string[]).includes(section[1])) {
    return `/product/${section[1]}`;
  }
  const match = /^#(\/[^?]*|demo)(\?.*)?$/.exec(value);
  if (!match) return null;
  const route = routeOf(match[1]);
  const path = route === "landing" || route === "notfound" ? "/" : `/${route}`;
  return path + (match[2] || "");
}

/** Rewrite an old hash link in place, without adding a history entry. */
function adoptLegacyUrl(): boolean {
  const next = legacyUrl(window.location.hash);
  if (next) window.history.replaceState(null, "", next);
  return Boolean(next);
}

/**
 * A signed-in doctor's home is their forms, not the page that sells BreezeFill
 * (2026-12-25, the owner's call), so every way to the landing page or the
 * sign-in form leads there. The demo (/try) sends subscribers on itself. Not
 * when the extension asked: it needs a sign-in of its own.
 */
function settle(path: string): string {
  const route = routeOf(path);
  if (route === "signin" && isForExtension()) return path;
  if ((route !== "landing" && route !== "signin") || !hasSession()) return path;
  window.history.replaceState(null, "", "/my-forms");
  return "/my-forms";
}

/**
 * The link a click should be handled in the page for, or null to let the
 * browser have it: another site, /privacy (a separate page), a path this page
 * does not draw, a new tab, a download, or a plain #anchor.
 */
function pageLink(event: MouseEvent): URL | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = (event.target as Element | null)?.closest?.("a");
  if (!anchor || anchor.hasAttribute("download")) return null;
  if (anchor.target && anchor.target !== "_self") return null;
  if ((anchor.getAttribute("href") || "").startsWith("#")) return null;
  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  if (routeOf(url.pathname) === "notfound") return null;
  return url;
}

/**
 * Where the page is, and how it got there: "arrive" for the first load (jump,
 * there is nothing to glide from), "follow" for a click or Back.
 */
type Place = { path: string; how: "arrive" | "follow" };

export default function App() {
  const [place, setPlace] = useState<Place>(() => {
    adoptLegacyUrl();
    return { path: settle(window.location.pathname), how: "arrive" };
  });
  const route = routeOf(place.path);

  // After the screen has rendered, put the reader where the path says.
  useEffect(() => {
    const section = sectionOf(place.path);
    if (section) {
      // "auto" on a click defers to home.css, which glides — or jumps, under
      // reduced motion. scroll-margin-top lands the heading under the nav.
      document.getElementById(section)?.scrollIntoView?.({
        behavior: place.how === "arrive" ? "instant" : "auto",
        block: "start",
      });
    } else if (place.how === "follow") {
      // Instant, not smooth: a change of screen must not glide up from where
      // the last one was left.
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [place]);

  useEffect(() => {
    // This page decides where Back lands (the section the path names), so the
    // browser's own scroll restoration would only fight it.
    if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";

    const follow = (path: string) => setPlace({ path: settle(path), how: "follow" });
    const onClick = (event: MouseEvent) => {
      const url = pageLink(event);
      if (!url) return;
      event.preventDefault();
      const next = url.pathname + url.search;
      if (next !== window.location.pathname + window.location.search) {
        window.history.pushState(null, "", next);
      }
      follow(url.pathname);
    };
    const onPopState = () => follow(window.location.pathname);
    const onHashChange = () => {
      // Only an old-style link needs anything; any other #anchor is the
      // browser's.
      if (adoptLegacyUrl()) follow(window.location.pathname);
    };

    document.addEventListener("click", onClick);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      document.removeEventListener("click", onClick);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  if (route === "app") return <ClaimApp />;
  if (route === "demo") return <Demo />;
  if (route === "get") return <Subscribe />;
  if (route === "try") return <TrialPage />;
  if (route === "signin") return <SignInPage />;
  if (route === "signup") return <SignUpPage />;
  // The dashboard with its account summary open.
  if (route === "account") return <MyForms key="account" accountOpen />;
  if (route === "details") return <DetailsPage />;
  if (route === "install") return <InstallPage />;
  if (route === "reset") return <ResetPage />;
  if (route === "my-forms") return <MyForms key="forms" />;
  if (route === "notfound") return <NotFound />;
  return <Landing />;
}
