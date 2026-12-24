import { useEffect, useState } from "react";
import { DemoGate, hasSession } from "./Account";
import { accessToken, DemoCodeError, demoIsOpen, getAccount } from "./api";
import { DOWNLOAD_URL } from "./landing/config";
import Logo from "./landing/Logo";
import "./trial.css";

/**
 * The demo at /try (2026-12-24, the owner's call): a code the owner gives a
 * doctor opens it, with no account and no payment. It replaced the public free
 * trial. A signed-in subscriber needs no code.
 *
 * Past the gate it starts exactly where a doctor starts — the BreezeFill
 * extension panel, and nothing else. The panel is the REAL one, copied into the
 * site at build time (vite.config.ts) and run with a small stand-in for Chrome
 * (public/trial/shim-panel.js). It opens on its own question: where is the form?
 *
 *   - "It's a PDF" goes to the website's PDF flow (/app), on the same code.
 *   - "On the insurer's website" needs the installed extension, which takes an
 *     account, so the demo says so. A subscriber sees how to add it to Chrome.
 *
 * The code's limit is never shown: a countdown is the pressure the owner
 * removed the free trial to avoid.
 */

type TrialBus = {
  /** Set for a paid or master account: the panel's mappings carry it. */
  token?: () => Promise<string | null>;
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
  // Who is signed in, with a subscription or master access. Null in the demo.
  const [subscriber, setSubscriber] = useState<string | null>(null);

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
    };
    (async () => {
      if (hasSession()) {
        try {
          const account = await getAccount();
          if (account?.paid) {
            window.__breezefillTrial!.token = () => accessToken();
            setSubscriber(account.username || account.email);
            setDoor("open");
            return;
          }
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
        <p className="trial-count" role="status">
          {subscriber ? (
            <>
              <strong>Unlimited</strong> · signed in as {subscriber}
            </>
          ) : (
            "Demo"
          )}
        </p>
      </header>

      <main className="trial-stage">
        {installing && !subscriber ? (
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
        ) : installing ? (
          <section className="trial-install" aria-labelledby="install-title">
            <h1 id="install-title">Add BreezeFill to Chrome.</h1>
            <p className="trial-install-lede">
              On an insurer's website, BreezeFill works inside Chrome, beside the
              claim form. In the panel, sign in with the email and password of
              your account.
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
          <iframe className="trial-frame" src="/ext/panel/panel.html" title="BreezeFill panel" />
        </section>
      </main>
    </div>
  );
}
