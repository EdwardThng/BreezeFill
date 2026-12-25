import { useEffect, useState } from "react";
import {
  type Account,
  getAccount,
  getSession,
  openDemo,
  requestPasswordReset,
  setNewPassword,
  signIn,
  signOut,
} from "./api";
import { STORE_URL } from "./landing/config";
import { Arrow } from "./landing/Hero";
import Logo from "./landing/Logo";
import WindMark from "./landing/WindMark";

/**
 * Accounts and the demo code, in the /get page's world: one sky tile, the
 * copy on the left, a white card on the right.
 *
 * Five screens, all small (/signup and /details are in Onboarding.tsx):
 *   /try      a demo code -> the demo (Trial.tsx shows this until one works)
 *   /signin   username or email + password, and a forgotten-password form
 *   /account  who is signed in, and whether they have paid
 *             (their saved forms are at /my-forms, MyForms.tsx)
 *   /install  straight after onboarding: the extension
 *   /reset    the new-password form the reset email links to
 *
 * What these screens store is about the doctor, never a patient: see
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
// /try — the demo's gate
// ---------------------------------------------------------------------------

/** Asks for the code the owner hands out. `notice` says why a saved one stopped. */
export function DemoGate({ notice = "", onOpen }: { notice?: string; onOpen: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(notice);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await openDemo(code);
      onOpen();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Shell
      title="Try it out."
      lede={
        <p>
          Enter the code we gave you and BreezeFill opens right here. No account,
          and nothing to pay.
        </p>
      }
    >
      <form className="account-form" onSubmit={submit}>
        <h2>Your demo code</h2>
        <Field
          label="Demo code"
          hint="Eight letters and numbers."
          className="account-code"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus
          maxLength={20}
          required
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
        />
        {error ? (
          <p className="get-error" role="alert">
            {error}
          </p>
        ) : null}
        <Submit busy={busy} label="Open the demo" busyLabel="Checking…" />
        <p className="get-note">
          Already subscribed? <a href="/signin">Sign in</a>
        </p>
      </form>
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
      const account = await getAccount().catch(() => null);
      go(account?.paid && account.saves_forms ? "/my-forms" : "/account");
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
    <Shell title="Sign in." lede={<p>The same account works here and in the extension.</p>}>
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
            New here? <a href="/get">Subscribe</a> or{" "}
            <a href="/try">use a demo code</a>.
          </p>
        </form>
      )}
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

  return (
    <Shell
      title={account.username ? `Hello, ${account.username}.` : "Your account."}
      lede={<p>{account.email}</p>}
    >
      <div className="account-form">
        {account.paid ? (
          <>
            <h2>Your subscription is active</h2>
            <p>
              In the BreezeFill extension, sign in with this same email and
              password.
            </p>
            <a className="act act-navy" href="/app">
              Fill a PDF form
              <Arrow />
            </a>
            {account.saves_forms ? (
              <p className="get-note">
                <a href="/my-forms">My forms</a>, unfinished and finished
              </p>
            ) : null}
            <p className="get-note">
              <a href="/details">Your clinic details and signature</a>, used on
              PDF forms
            </p>
            <p className="get-note">
              Need the extension? <a href="/get">Install BreezeFill</a>
            </p>
          </>
        ) : (
          <>
            <h2>No active subscription</h2>
            <p>Subscribe to use BreezeFill here and in the Chrome extension.</p>
            <a className="act act-navy" href="/get">
              Subscribe
              <Arrow />
            </a>
            {account.saves_forms ? (
              <p className="get-note">
                <a href="/my-forms">My forms</a> are still here to open or delete
              </p>
            ) : null}
            <p className="get-note">
              Have a demo code? <a href="/try">Open the demo</a>
            </p>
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
// /install — straight after onboarding
// ---------------------------------------------------------------------------

/** One thing to do next. Everything else about the account is at /account. */
export function InstallPage() {
  const [paid, setPaid] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    getAccount()
      .then((found) => {
        if (!live) return;
        if (!found) go("/signin");
        else if (!found.paid) go("/account");
        else setPaid(true);
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, []);

  return (
    <Shell
      title="Now install BreezeFill."
      lede={
        <p>
          Next, add BreezeFill to Chrome from the Chrome Web Store. It fills
          claim forms right on the insurer's website.
        </p>
      }
    >
      <div className="account-form">
        {paid ? (
          <>
            <a className="act act-navy" href={STORE_URL} target="_blank" rel="noopener noreferrer">
              Get it on the Chrome Web Store
              <Arrow />
            </a>
            <p>
              Then open it and sign in with <strong>the email and password you
              just made</strong>.
            </p>
          </>
        ) : (
          <p className={error ? "get-error" : "get-note"}>{error || "Loading…"}</p>
        )}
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
// The claim app's door
// ---------------------------------------------------------------------------

/** Shown at /app to a visitor with neither a subscription nor a working code. */
export function AccessGate({ notice = "" }: { notice?: string }) {
  return (
    <Shell
      title="Fill a PDF claim."
      lede={<p>Upload the insurer's form and add the consultation notes.</p>}
    >
      <div className="account-form">
        <h2>Start here</h2>
        {notice ? <p className="get-error">{notice}</p> : null}
        <a className="act act-navy" href="/signin">
          Sign in
          <Arrow />
        </a>
        <p className="get-note">
          Have a demo code? <a href="/try">Enter it here</a>
        </p>
        <p className="get-note">
          New here? <a href="/get">Subscribe</a>
        </p>
      </div>
    </Shell>
  );
}

/** Something that should have opened did not. */
export function Problem({ title, message }: { title: string; message: string }) {
  return (
    <Shell title={title} lede={null}>
      <div className="account-form">
        <p className="get-error" role="alert">{message}</p>
        <a className="act act-navy" href="/my-forms">
          My forms
          <Arrow />
        </a>
      </div>
    </Shell>
  );
}

/** Whether anyone is signed in on this browser, without a network call. */
export function hasSession(): boolean {
  return Boolean(getSession());
}
