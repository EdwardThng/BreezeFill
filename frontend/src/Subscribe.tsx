import { useEffect, useState } from "react";
import { PRICE } from "./Landing";
import { checkoutEmail, openCheckout } from "./api";
import { Arrow } from "./landing/Hero";
import Logo from "./landing/Logo";
import WindMark from "./landing/WindMark";

/**
 * The one way in: subscribe, then install.
 *
 * Every "get it" control on the site lands here rather than on the Chrome Web
 * Store, so the price is read before the install rather than discovered after
 * it. Stripe sends the doctor back here, and a confirmed payment moves them
 * straight on: account (/signup), details, then the extension (/install).
 *
 * The page is not the gate. The store listing is public, so anyone can install
 * without seeing it; payment is enforced on the server, on the routes that
 * cost money (_model_access in backend/main.py, 2026-12-24). The extension
 * needs an account with a live subscription; there are no free forms.
 */

/**
 * The checkout Stripe just sent this doctor back from, if any.
 *
 * A session id, NOT a `?paid=1`. The old flag was a string anyone could type
 * into the address bar, which was fine while this page was only a funnel and
 * useless the moment it leads to an account. A `cs_…` is minted by Stripe,
 * names one checkout, cannot be guessed — and the server re-checks with Stripe
 * that it was actually paid, so an unpaid one opens nothing.
 */
export function sessionOf(search: string): string {
  const match = /[?&]session_id=(cs_[A-Za-z0-9_]+)/.exec(String(search || ""));
  return match ? match[1] : "";
}

function Step({
  index,
  title,
  state,
  children,
}: {
  index: number;
  title: string;
  state: "open" | "shut";
  children: React.ReactNode;
}) {
  // The homepage's grammar: dashed means not yet.
  return (
    <li className={`get-step is-${state}`}>
      <span className="get-step-index" aria-hidden="true">
        {index}
      </span>
      <div className="get-step-body">
        <h2>{title}</h2>
        {children}
      </div>
    </li>
  );
}

export default function Subscribe() {
  const session = sessionOf(window.location.search);

  const [claiming, setClaiming] = useState(Boolean(session));
  const [failed, setFailed] = useState("");

  useEffect(() => {
    if (!session) return;
    let live = true;
    checkoutEmail(session)
      // Paid means the server asked Stripe and was told so. Straight on to the
      // account, then the welcome page with the extension (/install). Replaced
      // rather than pushed, or Back would only bounce forward again.
      .then(() => {
        if (!live) return;
        window.history.replaceState(null, "", `/signup?session_id=${encodeURIComponent(session)}`);
        window.dispatchEvent(new PopStateEvent("popstate"));
      })
      // The message, not a generic one: the server distinguishes "not paid"
      // from "no such checkout" and a doctor who has just been charged needs
      // to be told which of those happened.
      .catch((error) => {
        if (!live) return;
        setFailed(String(error.message || error));
        setClaiming(false);
      });
    return () => {
      live = false;
    };
  }, [session]);

  const [opening, setOpening] = useState(false);
  const [checkoutError, setCheckoutError] = useState("");

  async function subscribe() {
    setOpening(true);
    setCheckoutError("");
    try {
      // Straight to Stripe. The session is created server-side so the price
      // cannot be tampered with on the way.
      window.location.href = await openCheckout();
    } catch (error) {
      setCheckoutError(String((error as Error).message || error));
      setOpening(false);
    }
  }

  return (
    <div className="home get">
      <header className="get-tile">
        <WindMark className="get-mark" />
        <div className="get-intro">
          <a className="get-back" href="/">
            <Logo />
            <span>BreezeFill</span>
          </a>
          <h1>Subscribe, then install.</h1>
          {/* "One subscription per clinic" until 2026-12-04: the owner's call
              is one user per subscription, as on the landing page. */}
          <p className="get-price">
            <span className="price-currency">{PRICE.currency}</span>
            <span className="price-amount">{PRICE.amount}</span>
            <span className="get-price-period">per {PRICE.period}, one user</span>
          </p>
          <p className="get-terms">Billed monthly through Stripe. Cancel any time.</p>
        </div>

        <ol className="get-steps">
          <Step index={1} title="Subscribe" state="open">
            {claiming ? (
              <p className="get-note">Confirming your payment with Stripe…</p>
            ) : failed ? (
              <>
                {/* Never a dead end. Whatever went wrong, the doctor has either
                    already paid or has not, and both need a way forward. */}
                <p className="get-error">{failed}</p>
                <button className="act act-navy" type="button" onClick={subscribe}>
                  Try again
                </button>
              </>
            ) : (
              <>
                <p>We never see your card.</p>
                <button
                  className="act act-navy"
                  type="button"
                  onClick={subscribe}
                  disabled={opening}
                >
                  {opening ? "Opening Stripe…" : "Subscribe"}
                  {opening ? null : <Arrow />}
                </button>
                {checkoutError ? <p className="get-error">{checkoutError}</p> : null}
              </>
            )}
          </Step>

          <Step index={2} title="Install" state="shut">
            <p className="get-note">
              Once you have paid, you set up your account and add BreezeFill to
              Chrome.
            </p>
          </Step>
        </ol>
      </header>

      {/* The honest paragraph, and the reason it is on the page rather than in
          a FAQ: a doctor about to enter card details is exactly who is owed
          it. See the header of this file for why softening it would be the
          worst change anyone could make here.
 */}
      <section className="section get-honest" aria-labelledby="honest-title">
        <h2 id="honest-title">What you are paying for.</h2>
        <div className="get-honest-body">
          <p>Your subscription is what funds BreezeFill and keeps it running.</p>
          <p>
            Without a subscription, BreezeFill does not fill forms. If you
            cancel, it stops when your subscription ends.
          </p>
          <p>
            It never submits, it leaves a field blank rather than guess, and
            identifiers never reach the model that answers the form.
          </p>
        </div>
      </section>

      <footer className="get-foot">
        <a href="/privacy">Privacy policy</a>
      </footer>
    </div>
  );
}
