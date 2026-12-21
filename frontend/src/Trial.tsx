import { useEffect, useRef, useState } from "react";
import { getTrialStatus } from "./api";
import Logo from "./landing/Logo";
import "./trial.css";

/**
 * The free trial (2026-12-21, the owner's call): the whole product, from the
 * landing page, with no sign-up and no download.
 *
 * The right-hand frame is the REAL extension panel — the files a doctor
 * installs, copied into the site at build time (vite.config.ts) — and the left
 * is a practice claim portal for it to fill. The panel's PDF route goes to the
 * website's PDF flow (/app), which is on the same trial. Three forms per
 * network across both, counted by the server; then subscribe, then an account.
 *
 * What makes it work is a small bus on this window. The panel's chrome.*
 * calls (public/trial/shim-panel.js) and the content scripts' messages
 * (public/trial/shim-portal.js) are routed through it, standing in for
 * Chrome's side panel and tab messaging. Nothing here is stored.
 */

type Listener = (message: unknown, sender: unknown, reply: (r: unknown) => void) => unknown;

type FrameWindow = Window & { __bfListeners?: Listener[]; __bfInjected?: Set<string> };

declare global {
  interface Window {
    __breezefillTrial?: TrialBus;
  }
}

type TrialBus = {
  inject: (files: string[]) => Promise<void>;
  toPage: (message: unknown) => Promise<unknown>;
  toPanel: (message: unknown) => Promise<void>;
  openUrl: (url: string | undefined) => void;
  counted: (used: number) => void;
  exhausted: () => void;
};

function deliver(win: FrameWindow | null | undefined, message: unknown): Promise<unknown> {
  const listeners = win?.__bfListeners ?? [];
  return new Promise((resolve) => {
    let answered = false;
    let held = false;
    const reply = (response: unknown) => {
      if (answered) return;
      answered = true;
      resolve(response);
    };
    for (const listener of listeners) {
      try {
        if (listener(message, {}, reply) === true) held = true;
      } catch {
        /* a listener that throws is a listener that did not answer */
      }
    }
    if (!held && !answered) resolve(undefined);
  });
}

function loadScript(doc: Document, src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = doc.createElement("script");
    script.src = src;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`could not load ${src}`));
    doc.head.appendChild(script);
  });
}

export default function TrialPage() {
  const portal = useRef<HTMLIFrameElement>(null);
  const panel = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<{ used: number; limit: number } | null>(null);
  const [over, setOver] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    window.__breezefillTrial = {
      async inject(files) {
        const win = portal.current?.contentWindow as FrameWindow | null;
        if (!win) throw new Error("no portal");
        win.__bfInjected ??= new Set();
        // Once per page load, as Chrome effectively does: the content scripts
        // declare top-level bindings, and the orchestrator guards itself.
        for (const file of files) {
          if (win.__bfInjected.has(file)) continue;
          await loadScript(win.document, `/ext/${file}`);
          win.__bfInjected.add(file);
        }
      },
      toPage: (message) => deliver(portal.current?.contentWindow as FrameWindow, message),
      toPanel: async (message) => {
        await deliver(panel.current?.contentWindow as FrameWindow, message);
      },
      openUrl(url) {
        // The panel's PDF route opens breezefill.com/app; here, this site's.
        let path = "/app";
        try {
          if (url) path = new URL(url).pathname || "/app";
        } catch {
          /* keep /app */
        }
        window.location.assign(path);
      },
      // Only the count: the third form is still being reviewed and filled,
      // so "trial over" waits for the server to refuse a fourth (exhausted).
      counted(used) {
        setStatus((s) => ({ used, limit: s?.limit ?? 3 }));
      },
      exhausted() {
        setStatus((s) => (s ? { ...s, used: s.limit } : s));
        setOver(true);
      },
    };
    setReady(true);
    getTrialStatus()
      .then((s) => {
        setStatus(s);
        if (s.used >= s.limit) setOver(true);
      })
      .catch(() => {});
    return () => {
      delete window.__breezefillTrial;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const left = status ? Math.max(0, status.limit - status.used) : null;

  return (
    <div className="trial">
      <header className="trial-top">
        <a className="trial-home" href="/">
          <Logo />
          <span>BreezeFill</span>
        </a>
        <p className="trial-count" role="status">
          {left === null ? (
            "Free trial"
          ) : (
            <>
              Free trial · <strong>{left}</strong> of {status!.limit} forms left
            </>
          )}
        </p>
        <a className="trial-subscribe" href="/get">
          Subscribe
        </a>
      </header>

      <p className="trial-hint">
        This is the BreezeFill extension, running in this page. In Chrome it sits
        beside your insurer's portal. Start in the panel on the right: fill the
        sample portal online, or choose a PDF form.
      </p>

      <div className="trial-work">
        <section className="trial-window" aria-label="Sample insurer portal">
          <div className="trial-chrome" aria-hidden="true">
            <span className="trial-dots">
              <i />
              <i />
              <i />
            </span>
            <span className="trial-url">sample-insurer · e-claims</span>
          </div>
          {ready ? (
            <iframe ref={portal} className="trial-frame" src="/trial/portal.html" title="Sample claim portal" />
          ) : null}
        </section>
        <section className="trial-side" aria-label="BreezeFill panel">
          <div className="trial-side-head">
            <Logo />
            <span>BreezeFill</span>
            <span className="trial-side-tag">side panel</span>
          </div>
          {ready ? (
            <iframe ref={panel} className="trial-frame" src="/ext/panel/panel.html" title="BreezeFill panel" />
          ) : null}
        </section>
      </div>

      {over ? (
        <div className="trial-over" role="dialog" aria-modal="true" aria-labelledby="trial-over-title">
          <div className="trial-over-card">
            <h2 id="trial-over-title">That was your free trial.</h2>
            <p>
              You have filled {status?.limit ?? 3} forms with BreezeFill. Subscribe to
              keep going, then create your account.
            </p>
            <a className="trial-over-go" href="/get">
              Subscribe
            </a>
            <a className="trial-over-home" href="/">
              Back to the home page
            </a>
          </div>
        </div>
      ) : null}
    </div>
  );
}
