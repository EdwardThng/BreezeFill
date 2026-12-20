import { useEffect, useState } from "react";
import { DOWNLOAD_URL, PRICE, STORE_URL } from "./Landing";
import { openCheckout, claimLicence } from "./api";
import { Arrow } from "./landing/Hero";
import Logo from "./landing/Logo";
import WindMark from "./landing/WindMark";

/**
 * The one way in: subscribe, then install.
 *
 * Every "get it" control on the site lands here rather than on the Chrome Web
 * Store, so the price is read before the install rather than discovered after
 * it. Step 2 stays shut until Stripe sends the doctor back with a completed
 * checkout.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS PAGE DOES NOT DO, and it must not be written as though it does
 * ---------------------------------------------------------------------------
 *
 * It does not make a subscription necessary. The listing is PUBLIC: anyone who
 * searches the Chrome Web Store, or who has the item id — which is in this
 * bundle, because the button needs it — installs in one click without ever
 * seeing this page. A website cannot gate a store listing, and no arrangement
 * of this file can change that.
 *
 * The gate that would work lives on the server: a licence key the panel sends
 * with every mapping (backend/licence.py). It is built but switched off
 * (FORMFILL_REQUIRE_LICENCE). Until it is on, **the extension works without paying**, and this
 * page is a funnel rather than a lock.
 *
 * That is why the copy below says "supports" and "keeps" and never "unlocks",
 * "activates" or "required to use". Taking SGD 259.99 a month off a GP for
 * something they would have got free is worse than shipping no paywall at all,
 * and it is the kind of claim that is easy to add here by accident when the
 * gate finally ships somewhere else. Change this wording when the panel
 * refuses to work without a key, and not one commit before.
 *
 * There is a second reason not to claim it, and it is not ours to waive:
 * Chrome's terms say you may not collect future charges from users for copies
 * they were allowed to download for free. Every install from the public
 * listing today is a free one, permanently.
 */

/**
 * The checkout Stripe just sent this doctor back from, if any.
 *
 * A session id, NOT a `?paid=1`. The old flag was a string anyone could type
 * into the address bar, which was fine while this page was only a funnel and
 * useless the moment it hands out a credential. A `cs_…` is minted by Stripe,
 * names one checkout, cannot be guessed — and the server re-checks with Stripe
 * that it was actually paid before signing anything, so a stolen one is worth
 * no more than the payment behind it.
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
  state: "open" | "shut" | "done";
  children: React.ReactNode;
}) {
  // The homepage's grammar: dashed means not yet, solid navy means done.
  return (
    <li className={`get-step is-${state}`}>
      <span className="get-step-index" aria-hidden="true">
        {state === "done" ? (
          <svg viewBox="0 0 16 16" focusable="false">
            <path
              d="M3.5 8.5 6.5 11.5 12.5 4.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : (
          index
        )}
      </span>
      <div className="get-step-body">
        <h2>{title}</h2>
        {children}
      </div>
    </li>
  );
}

/** The key, with a way to copy it that does not depend on selecting text. */
export function LicenceKey({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard permission: the key is still on screen to select by hand.
    }
  }
  return (
    <div className="licence-row">
      <code className="licence-key">{value}</code>
      <button type="button" className="licence-copy" onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export default function Subscribe() {
  const session = sessionOf(window.location.search);

  /**
   * The licence, once the server has confirmed the payment behind it.
   *
   * Held in component state and nowhere else. It is a credential, and this
   * page has no business writing one into localStorage on the doctor's behalf
   * — they copy it into the panel, which is the only place it is needed.
   */
  const [licence, setLicence] = useState("");
  const [claiming, setClaiming] = useState(Boolean(session));
  const [failed, setFailed] = useState("");

  useEffect(() => {
    if (!session) return;
    let live = true;
    claimLicence(session)
      .then((key) => live && setLicence(key))
      // The message, not a generic one: the server distinguishes "not paid"
      // from "no such checkout" and a doctor who has just been charged needs
      // to be told which of those happened.
      .catch((error) => live && setFailed(String(error.message || error)))
      .finally(() => live && setClaiming(false));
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

  // Paid means the server signed a licence for this session. A session id in
  // the URL is not enough on its own, which is the whole reason the exchange
  // happens rather than the page trusting what it was handed.
  const paid = Boolean(licence);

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
          <Step index={1} title="Subscribe" state={paid ? "done" : "open"}>
            {paid ? (
              <>
                <p>Thank you — your subscription is active.</p>
                {/* The next step after paying (2026-12-19): an account, which is
                    where the key can be found again and where PDF forms are
                    filled. The key stays below for the extension. */}
                <a
                  className="act act-navy"
                  href={`/signup?session_id=${encodeURIComponent(session)}`}
                >
                  Create your account
                  <Arrow />
                </a>
                <p>
                  <strong>This is your licence key.</strong> Keep it: it is the
                  only copy, and it is a credential — anyone holding it can map
                  claims on your subscription. Paste it into the BreezeFill
                  panel when the panel asks for one.
                </p>
                <LicenceKey value={licence} />
                <p className="get-note">
                  Lost it? Open the link in your Stripe receipt again and this
                  page will re-issue the same key.
                </p>
              </>
            ) : claiming ? (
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

          {/* STOPGAP, 2026-08-17. This step pointed at the Chrome Web Store,
              and it will again the moment the store serves a build production
              accepts: today the published item is older than
              `min_extension_version`, so a store install refuses before it does
              anything. The download is the current build, zipped from source.
              Its real conditions — Developer mode, no auto-update — are stated
              rather than hidden under a store label. */}
          <Step
            index={2}
            title="Install"
            /* Opens on a licence the SERVER signed, never on a session id in
               the URL. That is the difference between a funnel and a gate. */
            state={paid ? "open" : "shut"}
          >
            {paid ? (
              <>
                <p>
                  The Chrome Web Store copy is one update behind and will not
                  run, so install this build instead. Chrome will not update it
                  for you.
                </p>
                <a className="act act-navy" href={DOWNLOAD_URL}>
                  Download BreezeFill (.zip)
                </a>
                <ol className="install-steps">
                  <li>Unzip it. You get a <code>breezefill-extension</code> folder.</li>
                  <li>
                    Open <code>chrome://extensions</code> and turn on{" "}
                    <strong>Developer mode</strong>, top right.
                  </li>
                  <li>
                    Click <strong>Load unpacked</strong> and choose that folder.
                  </li>
                  <li>
                    On an insurer's claim form, click the BreezeFill icon and
                    paste the consultation.
                  </li>
                </ol>
                <p className="get-note">
                  Once the store copy is updated, install from{" "}
                  <a href={STORE_URL} target="_blank" rel="noopener noreferrer">
                    the Chrome Web Store
                  </a>{" "}
                  and remove this one — the store copy updates itself.
                </p>
              </>
            ) : (
              <p className="get-note">Available once your subscription is confirmed.</p>
            )}
          </Step>
        </ol>
      </header>

      {/* The honest paragraph, and the reason it is on the page rather than in
          a FAQ: a doctor about to enter card details is exactly who is owed
          it. See the header of this file for why softening it would be the
          worst change anyone could make here.

          It used to say the key "is checked against your subscription every
          time a claim is mapped". It is not: the server checks a signature,
          and nothing is enforced while FORMFILL_REQUIRE_LICENCE is off. */}
      <section className="section get-honest" aria-labelledby="honest-title">
        <h2 id="honest-title">What you are paying for.</h2>
        <div className="get-honest-body">
          <p>Your subscription is what funds BreezeFill and keeps it running.</p>
          <p>
            Being straight about one thing: enforcement is being switched on,
            and until it is, a copy of the extension obtained another way will
            still work. We are not going to backdate a charge to anyone who
            installed it while that was true, and you will always be asked
            before anything is charged.
          </p>
          <p>
            It never submits, it leaves a field blank rather than guess, and
            identifiers never reach the model that answers the form — at every
            price, including free.
          </p>
        </div>
      </section>

      <footer className="get-foot">
        <a href="/privacy">Privacy policy</a>
      </footer>
    </div>
  );
}
