import { useEffect, useState } from "react";
import ClaimApp from "./ClaimApp";
import Demo from "./Demo";
import Landing from "./Landing";
import Subscribe from "./Subscribe";

/**
 * Routing, by path and by hand.
 *
 * Three screens do not justify a router dependency. Each has a real path
 * (/get, /demo, /app) and the backend's SiteFiles hands back this same page
 * for exactly those three, so a reload or a pasted link lands where it should.
 *
 * Until 2026-12-04 the site routed by hash (/#/get), because the server had no
 * file called "get" and answered 404. Links of that shape are still out there
 * and cannot all be changed — the extension on the store opens /#/app, and a
 * Stripe checkout begun before the switch returns to /#/get?session_id=… — so
 * they are rewritten to the real path on arrival (see legacyUrl).
 */
export type Route = "landing" | "demo" | "app" | "get";

const SCREENS: Route[] = ["demo", "app", "get"];

export function routeOf(pathname: string): Route {
  const name = String(pathname || "").replace(/^\/+|\/+$/g, "");
  return (SCREENS as string[]).includes(name) ? (name as Route) : "landing";
}

/**
 * The real URL an old hash route stands for, or null if the hash is not one.
 *
 * "#/get?session_id=cs_…" -> "/get?session_id=cs_…". The query is kept: it
 * is how Stripe hands the page its session. "#demo" was an early alias of
 * "#/demo". A plain "#pricing" is a section of the landing page, not a route.
 */
export function legacyUrl(hash: string): string | null {
  const match = /^#(\/[^?]*|demo)(\?.*)?$/.exec(String(hash || ""));
  if (!match) return null;
  const route = routeOf(match[1]);
  return (route === "landing" ? "/" : `/${route}`) + (match[2] || "");
}

/**
 * A hash like #pricing names a place on the landing page, not a screen.
 *
 * The browser scrolls to it on its own; nothing here may reset to the top as a
 * change of screen does.
 */
export function sectionOf(hash: string): string | null {
  const match = /^#([^/?].*)$/.exec(String(hash || ""));
  return match && !legacyUrl(hash) ? match[1] : null;
}

/** Rewrite an old hash link in place, without adding a history entry. */
function adoptLegacyUrl(): boolean {
  const next = legacyUrl(window.location.hash);
  if (next) window.history.replaceState(null, "", next);
  return Boolean(next);
}

/**
 * The link a click should be handled in the page for, or null to let the
 * browser have it: another site, /privacy (a separate page), a new tab, a
 * download, or an in-page #section on the screen already showing.
 */
function screenLink(event: MouseEvent): URL | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = (event.target as Element | null)?.closest?.("a");
  if (!anchor || anchor.hasAttribute("download")) return null;
  if (anchor.target && anchor.target !== "_self") return null;
  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  const known = url.pathname === "/" || routeOf(url.pathname) !== "landing";
  if (!known) return null;
  if (url.pathname === window.location.pathname && url.hash) return null;
  return url;
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => {
    adoptLegacyUrl();
    return routeOf(window.location.pathname);
  });

  useEffect(() => {
    // Instant, not smooth: home.css makes in-page section links glide, and a
    // change of screen must not glide up from where the last one was left.
    const toTop = () => window.scrollTo({ top: 0, behavior: "instant" });

    const onClick = (event: MouseEvent) => {
      const url = screenLink(event);
      if (!url) return;
      event.preventDefault();
      window.history.pushState(null, "", url.pathname + url.search + url.hash);
      setRoute(routeOf(url.pathname));
      toTop();
    };
    const onPopState = () => setRoute(routeOf(window.location.pathname));
    const onHashChange = () => {
      // Only an old-style #/route needs anything; a #section is the browser's.
      if (!adoptLegacyUrl()) return;
      setRoute(routeOf(window.location.pathname));
      toTop();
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
  return <Landing />;
}
