import { useEffect, useState } from "react";
import {
  type Account,
  checkoutEmail,
  createAccount,
  getAccount,
  getSession,
  requestPasswordReset,
  sendTrialCode,
  setNewPassword,
  signIn,
  signOut,
  verifyTrialCode,
} from "./api";
import { Arrow } from "./landing/Hero";
import Logo from "./landing/Logo";
import WindMark from "./landing/WindMark";
import { LicenceKey, sessionOf } from "./Subscribe";

/**
 * Accounts and the free trial, in the /get page's world: one sky tile, the
 * copy on the left, a white card on the right.
 *
 * Five screens, all small:
 *   /try      email -> emailed code -> the claim app, three free forms
 *   /signin   username or email + password, and a forgotten-password form
 *   /signup   straight after a paid checkout: username, email, password
 *   /account  who is signed in, the licence key or the trial count
 *   /reset    the new-password form the reset email links to
 *
 * What is stored is about the doctor, never a patient: see
 * docs/decisions/system-design-open.md (2026-12-19).
 */

/** Move to another screen without a reload; App.tsx listens for popstate. */
export function go(path: string): void {
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function Shell({
  title,
  lede,
  children,
}: {
  title: string;
  lede: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="home get account">
      <header className="get-tile">
        <WindMark className="get-mark" />
        <div className="get-intro">
          <a className="get-back" href="/">
            <Logo />
            <span>BreezeFill</span>
          </a>
          <h1>{title}</h1>
          <div className="account-lede">{lede}</div>
        </div>
        <div className="account-card">{children}</div>
      </header>
      <footer className="get-foot">
        <a href="/privacy">Privacy policy</a>
      </footer>
    </div>
  );
}

function Field({
  label,
  hint,
  ...input
}: { label: string; hint?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="account-field">
      <span className="account-label">{label}</span>
      <input {...input} />
      {hint ? <span className="account-hint">{hint}</span> : null}
    </label>
  );
}

function Submit({ busy, label, busyLabel }: { busy: boolean; label: string; busyLabel: string }) {
  return (
    <button className="act act-navy" type="submit" disabled={busy}>
      {busy ? busyLabel : label}
      {busy ? null : <Arrow />}
    </button>
  );
}

// ---------------------------------------------------------------------------
// /try — the free trial
// ---------------------------------------------------------------------------

export function TryPage() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function send(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await sendTrialCode(email);
      setSent(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function verify(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await verifyTrialCode(email, code);
      go("/app");
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Shell
      title="Try it free."
      lede={
        <>
          <p>
            Fill <strong>three insurance forms</strong> with BreezeFill, free, on
            this site. No card.
          </p>
          <p>
            We send a code to your email so the three forms stay yours: close the
            tab and come back another day, and the count picks up where you left
            it.
          </p>
        </>
      }
    >
      {sent ? (
        <form className="account-form" onSubmit={verify}>
          <h2>Check your email</h2>
          <p className="get-note">
            We sent a code to <strong>{email}</strong>.
          </p>
          <Field
            label="Code"
            inputMode="numeric"
            autoComplete="one-time-code"
            /* Supabase's email code length is a dashboard setting (6 to 10,
               default 8); accept any of them rather than trust it was set. */
            pattern="[0-9]{6,10}"
            maxLength={10}
            required
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
          />
          {error ? <p className="get-error">{error}</p> : null}
          <Submit busy={busy} label="Start my free trial" busyLabel="Checking…" />
          <button type="button" className="account-link" onClick={() => setSent(false)}>
            Use a different email
          </button>
        </form>
      ) : (
        <form className="account-form" onSubmit={send}>
          <h2>Your email</h2>
          <Field
            label="Email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          {error ? <p className="get-error">{error}</p> : null}
          <Submit busy={busy} label="Send my code" busyLabel="Sending…" />
          <p className="get-note">
            Already subscribed? <a href="/signin">Sign in</a>
          </p>
        </form>
      )}
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// /signin
// ---------------------------------------------------------------------------

export function SignInPage() {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [forgot, setForgot] = useState(false);
  const [resetSent, setResetSent] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await signIn(login, password);
      go("/account");
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  async function reset(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await requestPasswordReset(login);
      setResetSent(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title="Sign in." lede={<p>Your BreezeFill account, and your licence key.</p>}>
      {forgot ? (
        <form className="account-form" onSubmit={reset}>
          <h2>Reset your password</h2>
          {resetSent ? (
            <p className="get-note">
              If <strong>{login}</strong> has an account, a reset link is on its
              way.
            </p>
          ) : (
            <>
              <Field
                label="Email"
                type="email"
                autoComplete="email"
                required
                value={login}
                onChange={(e) => setLogin(e.target.value)}
              />
              {error ? <p className="get-error">{error}</p> : null}
              <Submit busy={busy} label="Email me a link" busyLabel="Sending…" />
            </>
          )}
          <button type="button" className="account-link" onClick={() => setForgot(false)}>
            Back to sign in
          </button>
        </form>
      ) : (
        <form className="account-form" onSubmit={submit}>
          <h2>Welcome back</h2>
          <Field
            label="Username or email"
            autoComplete="username"
            required
            value={login}
            onChange={(e) => setLogin(e.target.value)}
          />
          <Field
            label="Password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {error ? <p className="get-error">{error}</p> : null}
          <Submit busy={busy} label="Sign in" busyLabel="Signing in…" />
          <button type="button" className="account-link" onClick={() => setForgot(true)}>
            Forgot your password?
          </button>
          <p className="get-note">
            New here? <a href="/try">Try three forms free</a> or{" "}
            <a href="/get">subscribe</a>.
          </p>
        </form>
      )}
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// /signup — straight after a paid checkout
// ---------------------------------------------------------------------------

export function SignUpPage() {
  const session = sessionOf(window.location.search);
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!session) return;
    let live = true;
    checkoutEmail(session)
      .then((paidWith) => live && paidWith && setEmail((current) => current || paidWith))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [session]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await createAccount({ sessionId: session, username, email, password });
      go("/account");
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  if (!session) {
    return (
      <Shell title="Create your account." lede={<p>Accounts are made after you subscribe.</p>}>
        <div className="account-form">
          <p className="get-note">This page opens from a completed checkout.</p>
          <a className="act act-navy" href="/get">
            Subscribe
            <Arrow />
          </a>
          <p className="get-note">
            Already have an account? <a href="/signin">Sign in</a>
          </p>
        </div>
      </Shell>
    );
  }

  return (
    <Shell
      title="Create your account."
      lede={
        <>
          <p>Thank you — your subscription is active.</p>
          <p>
            One account per subscription. Sign in with it here to fill PDF forms,
            and to find your licence key for the extension.
          </p>
        </>
      }
    >
      <form className="account-form" onSubmit={submit}>
        <h2>Your details</h2>
        <Field
          label="Username"
          autoComplete="username"
          required
          minLength={3}
          maxLength={32}
          pattern="[A-Za-z0-9._\-]{3,32}"
          hint="3 to 32 letters, numbers, dots, dashes or underscores."
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
        <Field
          label="Email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Field
          label="Password"
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          hint="At least 8 characters."
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Field
          label="Confirm password"
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
        {error ? <p className="get-error">{error}</p> : null}
        <Submit busy={busy} label="Create account" busyLabel="Creating…" />
      </form>
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// /account
// ---------------------------------------------------------------------------

export function AccountPage() {
  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    getAccount()
      .then((found) => {
        if (!live) return;
        if (!found) go("/signin");
        else setAccount(found);
      })
      .catch((e) => live && setError(errorText(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, []);

  async function leave() {
    await signOut();
    go("/");
  }

  if (loading || (!account && !error)) {
    return (
      <Shell title="Your account." lede={null}>
        <p className="get-note">Loading…</p>
      </Shell>
    );
  }

  if (!account) {
    return (
      <Shell title="Your account." lede={null}>
        <div className="account-form">
          <p className="get-error">{error}</p>
          <a className="act act-navy" href="/signin">
            Sign in
            <Arrow />
          </a>
        </div>
      </Shell>
    );
  }

  const left = Math.max(0, account.trial_limit - account.trial_used);

  return (
    <Shell
      title={account.username ? `Hello, ${account.username}.` : "Your account."}
      lede={<p>{account.email}</p>}
    >
      <div className="account-form">
        {account.paid && account.licence ? (
          <>
            <h2>Your subscription is active</h2>
            <p>
              <strong>Your licence key.</strong> Paste it into the BreezeFill
              panel when it asks. It is a credential: anyone holding it can fill
              claims on your subscription.
            </p>
            <LicenceKey value={account.licence} />
            <a className="act act-navy" href="/app">
              Fill a PDF form
              <Arrow />
            </a>
            <p className="get-note">
              Need the extension? <a href="/get">Install BreezeFill</a>
            </p>
          </>
        ) : (
          <>
            <h2>Free trial</h2>
            <p className="account-count">
              <strong>
                {left} of {account.trial_limit}
              </strong>{" "}
              free forms left
            </p>
            {left > 0 ? (
              <a className="act act-navy" href="/app">
                Fill a form
                <Arrow />
              </a>
            ) : null}
            <a className={left > 0 ? "account-link" : "act act-navy"} href="/get">
              Subscribe for unlimited forms
              {left > 0 ? null : <Arrow />}
            </a>
          </>
        )}
        <button type="button" className="account-link" onClick={leave}>
          Sign out
        </button>
      </div>
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// /reset — from the password-reset email
// ---------------------------------------------------------------------------

/** Supabase puts the recovery token in the URL fragment. */
export function recoveryTokenOf(hash: string): string {
  const params = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  return params.get("type") === "recovery" ? params.get("access_token") || "" : "";
}

export function ResetPage() {
  const [token] = useState(() => recoveryTokenOf(window.location.hash));
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // The token is a credential; it should not sit in the address bar.
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await setNewPassword(token, password);
      setDone(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Shell title="New password." lede={<p>Choose a new password for your account.</p>}>
      {done ? (
        <div className="account-form">
          <h2>Password changed</h2>
          <a className="act act-navy" href="/signin">
            Sign in
            <Arrow />
          </a>
        </div>
      ) : !token ? (
        <div className="account-form">
          <p className="get-error">This reset link has expired or was already used.</p>
          <a className="account-link" href="/signin">
            Ask for a new one
          </a>
        </div>
      ) : (
        <form className="account-form" onSubmit={submit}>
          <Field
            label="New password"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            hint="At least 8 characters."
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Field
            label="Confirm password"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
          {error ? <p className="get-error">{error}</p> : null}
          <Submit busy={busy} label="Save password" busyLabel="Saving…" />
        </form>
      )}
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// The claim app's door, and its trial counter
// ---------------------------------------------------------------------------

/** Shown at /app to a visitor who is not signed in. */
export function AccessGate() {
  return (
    <Shell
      title="Fill a PDF claim."
      lede={<p>Upload the insurer's form and paste the consultation.</p>}
    >
      <div className="account-form">
        <h2>Start here</h2>
        <a className="act act-navy" href="/try">
          Try three forms free
          <Arrow />
        </a>
        <p className="get-note">
          Subscribed? <a href="/signin">Sign in</a>
        </p>
      </div>
    </Shell>
  );
}

/** Shown at /app once the trial's forms are used up. */
export function TrialOver({ limit }: { limit: number }) {
  return (
    <Shell
      title="That was your free trial."
      lede={<p>You have filled your {limit} free forms.</p>}
    >
      <div className="account-form">
        <h2>Keep going</h2>
        <p>Subscribe for unlimited forms, here and in the Chrome extension.</p>
        <a className="act act-navy" href="/get">
          Subscribe
          <Arrow />
        </a>
        <p className="get-note">
          Already subscribed? <a href="/signin">Sign in</a>
        </p>
      </div>
    </Shell>
  );
}

/** One line above the claim app during a trial. */
export function TrialBanner({ used, limit }: { used: number; limit: number }) {
  const left = Math.max(0, limit - used);
  return (
    <div className="trial-banner" role="status">
      <span>
        Free trial: <strong>{left}</strong> of {limit} forms left
      </span>
      <a href="/get">Subscribe</a>
    </div>
  );
}

/** Whether anyone is signed in on this browser, without a network call. */
export function hasSession(): boolean {
  return Boolean(getSession());
}
