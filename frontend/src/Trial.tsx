import { useEffect, useState } from "react";
import { hasSession } from "./Account";
import { getAccount, getTrialStatus } from "./api";
import { DOWNLOAD_URL } from "./landing/config";
import Logo from "./landing/Logo";
import "./trial.css";

/**
 * The free trial (2026-12-21, the owner's call): three forms per network, no
 * sign-up, starting exactly where a doctor starts — the BreezeFill extension
 * panel, and nothing else.
 *
 * The panel here is the REAL one, copied into the site at build time
 * (vite.config.ts) and run with a small stand-in for Chrome
 * (public/trial/shim-panel.js). It opens on its own question: where is the
 * form?
 *
 *   - "It's a PDF" goes to the website's PDF flow (/app), on the same trial.
 *   - "On the insurer's website" is not part of the free trial (owner,
 *     2026-12-21): it says so and points to subscribing. A signed-in
 *     subscriber (or the owner) sees how to add BreezeFill to Chrome instead.
 *
 * Subscribe after three forms; an account comes only after paying.
 */

type TrialBus = {
  /** A paid or master account's key: the panel's mappings carry it and are not counted. */
  licence?: string | null;
  install: () => void;
  openUrl: (url: string | undefined) => void;
  counted: (used: number) => void;
  exhausted: () => void;
};

declare global {
  interface Window {
    __breezefillTrial?: TrialBus;
  }
}

export default function TrialPage() {
  const [status, setStatus] = useState<{ used: number; limit: number } | null>(null);
  const [over, setOver] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [ready, setReady] = useState(false);
  // Signed in with a subscription or master access: no count, never stopped.
  const [unlimited, setUnlimited] = useState<string | null>(null);

  useEffect(() => {
    window.__breezefillTrial = {
      install: () => setInstalling(true),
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
      // Only the count: "trial over" waits for the server to refuse a form.
      counted: (used) => setStatus((s) => ({ used, limit: s?.limit ?? 3 })),
      exhausted() {
        if (window.__breezefillTrial?.licence) return;
        setStatus((s) => (s ? { ...s, used: s.limit } : s));
        setOver(true);
      },
    };
    setReady(true);
    (async () => {
      if (hasSession()) {
        try {
          const account = await getAccount();
          if (account?.paid && account.licence) {
            window.__breezefillTrial!.licence = account.licence;
            setUnlimited(account.username || account.email);
            return;
          }
        } catch {
          /* fall through to the trial */
        }
      }
      try {
        const s = await getTrialStatus();
        setStatus(s);
        if (s.used >= s.limit) setOver(true);
      } catch {
        /* the server's answer to the next form decides */
      }
    })();
    return () => {
      delete window.__breezefillTrial;
    };
  }, []);

  const left = status ? Math.max(0, status.limit - status.used) : null;
  const limit = status?.limit ?? 3;

  return (
    <div className="trial">
      <header className="trial-top">
        <a className="trial-home" href="/">
          <Logo />
          <span>BreezeFill</span>
        </a>
        <p className="trial-count" role="status">
          {unlimited ? (
            <>
              <strong>Unlimited</strong> · signed in as {unlimited}
            </>
          ) : left === null ? (
            "Free trial"
          ) : (
            <>
              Free trial · <strong>{left}</strong> of {limit} forms left
            </>
          )}
        </p>
        <a className="trial-subscribe" href="/get">
          Subscribe
        </a>
      </header>

      <main className="trial-stage">
        {installing && !unlimited ? (
          // The free trial covers the PDF route only (owner, 2026-12-21): the
          // insurer-website route is for subscribers.
          <section className="trial-install" aria-labelledby="install-title">
            <h1 id="install-title">Available after you subscribe.</h1>
            <p className="trial-install-lede">
              Filling forms on an insurer's website is not part of the free trial.
              Subscribe to BreezeFill to use it.
            </p>
            <a className="trial-install-go" href="/get">
              Subscribe
            </a>
            <button type="button" className="trial-install-back" onClick={() => setInstalling(false)}>
              Back to the panel
            </button>
          </section>
        ) : installing ? (
          <section className="trial-install" aria-labelledby="install-title">
            <h1 id="install-title">Add BreezeFill to Chrome.</h1>
            <p className="trial-install-lede">
              On an insurer's website, BreezeFill works inside Chrome, beside the
              claim form. Paste your licence key from your account page into
              the panel, under <strong>Have a licence key?</strong>
            </p>
            <a className="trial-install-go" href={DOWNLOAD_URL}>
              Download BreezeFill
            </a>
            <ol className="trial-install-steps">
              <li>
                Unzip it. You get a <code>breezefill-extension</code> folder.
              </li>
              <li>
                Open <code>chrome://extensions</code> and turn on{" "}
                <strong>Developer mode</strong>, top right.
              </li>
              <li>
                Click <strong>Load unpacked</strong> and choose that folder.
              </li>
              <li>
                Open your insurer's claim form, click the BreezeFill icon in the
                toolbar, and choose <strong>On the insurer's website</strong>.
              </li>
            </ol>
            <button type="button" className="trial-install-back" onClick={() => setInstalling(false)}>
              Back to the panel
            </button>
          </section>
        ) : null}

        {/* Kept mounted while the install steps show, so going back finds the
            panel where it was. */}
        <section className="trial-side" aria-label="BreezeFill panel" hidden={installing}>
          <div className="trial-side-head">
            <Logo />
            <span>BreezeFill</span>
            <span className="trial-side-tag">Chrome extension</span>
          </div>
          {ready ? (
            <iframe className="trial-frame" src="/ext/panel/panel.html" title="BreezeFill panel" />
          ) : null}
        </section>
      </main>

      {over && !unlimited ? (
        <div className="trial-over" role="dialog" aria-modal="true" aria-labelledby="trial-over-title">
          <div className="trial-over-card">
            <h2 id="trial-over-title">That was your free trial.</h2>
            <p>
              You have filled {limit} forms with BreezeFill. Subscribe to keep
              going, then create your account.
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
