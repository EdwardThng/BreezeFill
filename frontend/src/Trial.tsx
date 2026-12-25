import { useEffect, useState } from "react";
import { DemoGate, go, hasSession } from "./Account";
import { DemoCodeError, demoIsOpen, getAccount } from "./api";
import { GET_ROUTE } from "./landing/config";
import Logo from "./landing/Logo";
import "./trial.css";

/**
 * The demo at /try (2026-12-24, the owner's call): a code the owner gives a
 * doctor opens it, with no account and no payment. It replaced the public free
 * trial. A signed-in subscriber is sent to their dashboard (2026-12-25).
 *
 * Past the gate it starts exactly where a doctor starts — the BreezeFill
 * extension panel, and nothing else. The panel is the REAL one, copied into the
 * site at build time (vite.config.ts) and run with a small stand-in for Chrome
 * (public/trial/shim-panel.js). It opens on its own question: where is the form?
 *
 *   - "It's a PDF" goes to the website's PDF flow (/app), on the same code.
 *   - "On the insurer's website" needs the installed extension, which takes an
 *     account, so the demo says so.
 *
 * The code's limit is never shown: a countdown is the pressure the owner
 * removed the free trial to avoid.
 */

type TrialBus = {
  install: () => void;
  openUrl: (url: string | undefined) => void;
};

declare global {
  interface Window {
    __breezefillTrial?: TrialBus;
  }
}

export default function TrialPage() {
  const [door, setDoor] = useState<"checking" | "shut" | "open">("checking");
  const [notice, setNotice] = useState("");
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    window.__breezefillTrial = {
      install: () => setInstalling(true),
      openUrl(url) {
        // The panel's PDF route opens breezefill.com/app; here, this site's.
        // Its sign-in link comes this way too, to /signin.
        let path = "/app";
        try {
          if (url) path = new URL(url).pathname || "/app";
        } catch {
          /* keep /app */
        }
        window.location.assign(path);
      },
    };
    (async () => {
      if (hasSession()) {
        try {
          if ((await getAccount())?.paid) return go("/my-forms");
        } catch {
          /* fall through to the code */
        }
      }
      try {
        setDoor((await demoIsOpen()) ? "open" : "shut");
      } catch (e) {
        if (e instanceof DemoCodeError) setNotice(e.message);
        setDoor("shut");
      }
    })();
    return () => {
      delete window.__breezefillTrial;
    };
  }, []);

  if (door === "checking") return null;
  if (door === "shut") return <DemoGate notice={notice} onOpen={() => setDoor("open")} />;

  return (
    <div className="trial">
      <header className="trial-top">
        <a className="trial-home" href="/">
          <Logo />
          <span>BreezeFill</span>
        </a>
        <nav className="trial-links" aria-label="Account">
          <a href="/signin">Sign in</a>
          <a className="trial-join" href={GET_ROUTE}>Create an account</a>
        </nav>
      </header>

      <main className="trial-stage">
        {installing ? (
          <section className="trial-install" aria-labelledby="install-title">
            <h1 id="install-title">This one happens in Chrome.</h1>
            <p className="trial-install-lede">
              On an insurer's website, BreezeFill works beside the claim form, as
              a Chrome extension. That part needs an account, so this demo covers
              PDF forms: go back and choose the PDF option.
            </p>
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
          <iframe className="trial-frame" src="/ext/panel/panel.html" title="BreezeFill panel" />
        </section>
      </main>
    </div>
  );
}
