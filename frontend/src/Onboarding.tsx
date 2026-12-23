import { useEffect, useRef, useState } from "react";
import { go as goTo } from "./Account";
import {
  checkoutEmail,
  createAccount,
  type DoctorDetails,
  getDetails,
  getSession,
  saveDetails,
} from "./api";
import { STORE_READY } from "./landing/config";
import Logo from "./landing/Logo";
import { ErrorPill } from "./PatientForm";
import { readSignature } from "./signature";
import { sessionOf } from "./Subscribe";
import "./claimflow.css";

/**
 * After paying: one question per screen, in the claim page's own format
 * (PatientForm.tsx, claimflow.css), each saying why it is asked.
 *
 *   /signup?session_id=…  the account, then the doctor's details
 *   /details              the details alone: to finish later, or to change them
 *
 * The account is made after the fourth question, not at the end, and the
 * details are saved before the signature is asked for. A doctor who stops at
 * any point keeps what they paid for and everything they had typed.
 *
 * THE REASONS ARE PROMISES. Each says what BreezeFill does with the answer; if
 * that changes (the extension starts using these, say), change the words too.
 */

const ACCOUNT = ["email", "username", "password", "confirm"] as const;
const DETAILS = ["full_name", "mcr_number", "clinic_name", "clinic_address", "clinic_phone", "signature"] as const;
type Step = (typeof ACCOUNT)[number] | (typeof DETAILS)[number];
type TextStep = Exclude<Step, "signature">;

const EXIT_MS = 280;
const ENTER_MS = 500;

const QUESTIONS: Record<Step, { title: string; why: string }> = {
  email: {
    title: "What's your email?",
    why: "You sign in with it, and it's where a password reset goes. We've put in the one you paid with.",
  },
  username: {
    title: "Pick a username",
    why: "So you can sign in without typing your whole email. Letters, numbers, dots, dashes or underscores.",
  },
  password: {
    title: "Choose a password",
    why: "You sign in with it here and in the Chrome extension, and it protects the clinic details you're about to add. At least 8 characters.",
  },
  confirm: {
    title: "Type the password again",
    why: "We can't see your password, so this is how we catch a typo.",
  },
  full_name: {
    title: "What's your full name?",
    why: "Claim forms ask for the attending doctor's name. We fill it in on your PDF forms, exactly as you type it here.",
  },
  mcr_number: {
    title: "What's your MCR number?",
    why: "Insurers use it to check that a registered doctor completed the form. We fill it in where a PDF form asks.",
  },
  clinic_name: {
    title: "What's your clinic called?",
    why: "Forms ask which clinic saw the patient. We fill it in so you don't retype it on every claim.",
  },
  clinic_address: {
    title: "What's the clinic's address?",
    why: "Forms ask for it alongside your clinic's name. We fill in both, so you don't have to.",
  },
  clinic_phone: {
    title: "What's the clinic's phone number?",
    why: "Some forms want a number next to the doctor's name and address. We fill it in on those.",
  },
  signature: {
    title: "Add your e-signature",
    why: "Optional. It saves you printing a form just to sign it: where a PDF form shows “Click to sign”, one click puts your signature there. It is never added without your click.",
  },
};

const INPUTS: Record<TextStep, { label: string } & React.InputHTMLAttributes<HTMLInputElement>> = {
  email: { label: "Email", type: "email", autoComplete: "email", placeholder: "name@clinic.com" },
  username: { label: "Username", autoComplete: "username", maxLength: 32, autoCapitalize: "none", placeholder: "drtan" },
  password: { label: "Password", type: "password", autoComplete: "new-password" },
  confirm: { label: "Password again", type: "password", autoComplete: "new-password" },
  full_name: { label: "Your full name", autoComplete: "name", maxLength: 120, placeholder: "Type your name here…" },
  mcr_number: { label: "MCR number", autoComplete: "off", maxLength: 20, placeholder: "M12345A" },
  clinic_name: { label: "Clinic name", autoComplete: "organization", maxLength: 160, placeholder: "Type the clinic's name here…" },
  clinic_address: { label: "Clinic address", autoComplete: "street-address", maxLength: 300, placeholder: "Street, unit, postal code" },
  clinic_phone: { label: "Clinic phone number", type: "tel", autoComplete: "tel", maxLength: 40, placeholder: "6123 4567" },
};

const prefersReducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const Chevron = ({ d }: { d: string }) => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

/** Straight after a paid checkout. */
export function SignUpPage() {
  // Read once: the address changes to /details as soon as the account exists.
  const [checkout] = useState(() => sessionOf(window.location.search));
  if (!checkout) return <Notice title="Accounts are made after you subscribe" href="/get" label="Subscribe" />;
  return <Questions checkout={checkout} />;
}

/** The details alone, opened on whatever is already saved. */
export function DetailsPage() {
  const [saved, setSaved] = useState<DoctorDetails | null>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!getSession()) return goTo("/signin");
    let live = true;
    getDetails()
      .then((found) => live && setSaved(found))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, []);
  if (error) return <Notice title={error} href="/account" label="Go to my account" />;
  if (saved === undefined) return <div className="tf" aria-busy="true" />;
  return <Questions saved={saved} />;
}

function Notice({ title, href, label }: { title: string; href: string; label: string }) {
  return (
    <div className="tf">
      <main className="tf-stage">
        <section className="tf-screen">
          <div className="tf-block">
            <h1 className="tf-title">{title}</h1>
            <div className="tf-actions">
              <a className="tf-button" href={href}>
                <span className="tf-button-text">{label}</span>
              </a>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}

function Questions({ checkout, saved = null }: { checkout?: string; saved?: DoctorDetails | null }) {
  const steps: readonly Step[] = checkout ? [...ACCOUNT, ...DETAILS] : DETAILS;
  // Finishing for the first time leads to the extension (once the store has a
  // working copy); a later edit goes
  // back to the account it was opened from.
  const onward = saved || !STORE_READY ? "/account" : "/install";
  const [index, setIndex] = useState(0);
  // The first question Back can reach: past the account ones once it exists.
  const [floor, setFloor] = useState(0);
  const [phase, setPhase] = useState<"idle" | "exit" | "enter">("idle");
  const [dir, setDir] = useState<1 | -1>(1);
  const [values, setValues] = useState<Record<TextStep, string>>(() => ({
    email: "", username: "", password: "", confirm: "",
    full_name: saved?.full_name ?? "",
    mcr_number: saved?.mcr_number ?? "",
    clinic_name: saved?.clinic_name ?? "",
    clinic_address: saved?.clinic_address ?? "",
    clinic_phone: saved?.clinic_phone ?? "",
  }));
  const [signature, setSignature] = useState<string | null>(saved?.signature ?? null);
  // What the server holds, so Skip does not have to save again.
  const [stored, setStored] = useState<string | null>(saved?.signature ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A save the server refused: offer a way on, since the account is theirs.
  const [stuck, setStuck] = useState(false);

  const step = steps[index];
  const { title, why } = QUESTIONS[step];
  const last = index === steps.length - 1;

  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);

  useEffect(() => {
    if (!checkout) return;
    let live = true;
    checkoutEmail(checkout)
      .then((email) => live && email && setValues((v) => (v.email ? v : { ...v, email })))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [checkout]);

  const move = (target: number, direction: 1 | -1) => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
    setError(null);
    setStuck(false);
    setDir(direction);
    if (prefersReducedMotion()) return setIndex(target);
    setPhase("exit");
    timers.current.push(
      window.setTimeout(() => {
        setIndex(target);
        setPhase("enter");
      }, EXIT_MS),
      window.setTimeout(() => setPhase("idle"), EXIT_MS + ENTER_MS),
    );
  };

  const problem = (): string | null => {
    if (step === "signature") return null;
    const value = step === "password" || step === "confirm" ? values[step] : values[step].trim();
    if (!value) return "Please fill this in.";
    if (step === "email" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) return "That doesn't look like an email address.";
    if (step === "username" && !/^[A-Za-z0-9._-]{3,32}$/.test(value)) {
      return "Use 3 to 32 letters, numbers, dots, dashes or underscores.";
    }
    if (step === "password" && value.length < 8) return "Use at least 8 characters.";
    if (step === "confirm" && value !== values.password) return "The two passwords do not match.";
    return null;
  };

  const save = async (sign: string | null) => {
    await saveDetails({
      full_name: values.full_name.trim(),
      mcr_number: values.mcr_number.trim().toUpperCase(),
      clinic_name: values.clinic_name.trim(),
      clinic_address: values.clinic_address.trim(),
      clinic_phone: values.clinic_phone.trim(),
      signature: sign,
    });
    setStored(sign);
  };

  /** Run something slow, keeping the doctor on this question if it fails. */
  const attempt = async (work: () => Promise<void>, onFail?: () => void) => {
    setBusy(true);
    setError(null);
    setStuck(false);
    try {
      await work();
    } catch (e) {
      setError(errorText(e));
      onFail?.();
    } finally {
      setBusy(false);
    }
  };

  const finish = (sign: string | null) =>
    attempt(
      async () => {
        if (sign !== stored) await save(sign);
        goTo(onward);
      },
      () => setStuck(true),
    );

  const next = () => {
    if (phase === "exit" || busy) return;
    const why = problem();
    if (why) return setError(why);
    if (step === "confirm") {
      return attempt(async () => {
        await createAccount({
          sessionId: checkout!,
          username: values.username.trim(),
          email: values.email.trim(),
          password: values.password,
        });
        // A reload from here on opens the details, not a second account.
        window.history.replaceState(null, "", "/details");
        setFloor(index + 1);
        move(index + 1, 1);
      });
    }
    if (step === "clinic_phone") {
      return attempt(
        async () => {
          await save(signature);
          move(index + 1, 1);
        },
        () => setStuck(true),
      );
    }
    if (step === "signature") return signature ? finish(signature) : undefined;
    move(index + 1, 1);
  };
  const back = () => {
    if (phase !== "exit" && !busy && index > floor) move(index - 1, -1);
  };

  const pickSignature = (file: File | undefined) => {
    if (file) void attempt(async () => setSignature(await readSignature(file)));
  };

  const progress = index / steps.length;
  const okLabel = busy ? (step === "confirm" ? "Creating your account…" : "Saving…") : last ? "Finish" : "OK";
  // Nothing to press but the upload until there is a signature to save.
  const hideOk = step === "signature" && !signature;

  return (
    <div className="tf">
      <div
        className="tf-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        style={{ gap: progress > 0 ? 4 : 0 }}
      >
        <div className="tf-progress-fill" style={{ width: `${progress * 100}%` }} />
        <div className="tf-progress-rest" />
      </div>
      <header className="tf-header">
        <Logo />
        <span>BreezeFill</span>
      </header>
      <p className="tf-done" aria-live="polite">
        <span className="tf-done-count">{`Question ${index + 1} of ${steps.length}`}</span>
        <span className="tf-done-pct">{Math.round(progress * 100)}%</span>
      </p>

      <main className="tf-stage">
        <section
          key={step}
          className={"tf-screen" + (phase === "idle" ? "" : ` is-${phase}`)}
          style={{ "--tf-dir": dir } as React.CSSProperties}
        >
          <form
            id="onboarding"
            className="tf-block"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              next();
            }}
          >
            <h1 className="tf-title">
              <span className="tf-num" aria-hidden="true">{index + 1}</span>
              {title}
              {step === "signature" ? null : "⁠*"}
            </h1>
            <p className="tf-description" id="onboarding-why">{why}</p>

            <div className="tf-field">
              {step === "signature" ? (
                <SignatureField value={signature} disabled={busy} onFile={pickSignature} onRemove={() => setSignature(null)} />
              ) : (
                <TextField
                  step={step}
                  value={values[step]}
                  onChange={(value) => {
                    // Answered: keys typed while it slides away or saves are
                    // meant for the next question, not this one.
                    if (phase === "exit" || busy) return;
                    setValues((v) => ({ ...v, [step]: value }));
                    setError(null);
                  }}
                />
              )}
              {/* For the password manager: which account the password is for. */}
              {step === "password" || step === "confirm" ? (
                <input type="email" autoComplete="username" value={values.email} readOnly style={{ display: "none" }} />
              ) : null}
            </div>

            {error && (
              <div className="tf-actions">
                <ErrorPill message={error} />
              </div>
            )}
            {!hideOk && (
              <div className="tf-actions">
                <button type="submit" className="tf-button tf-inline-only" disabled={busy}>
                  <span className="tf-button-text">{okLabel}</span>
                </button>
                {step !== "signature" && !busy && (
                  <span className="tf-hint tf-inline-only">
                    press <strong>Enter ↵</strong>
                  </span>
                )}
              </div>
            )}
            {step === "signature" && !signature && (
              <div className="tf-actions">
                <button type="button" className="tf-skip" disabled={busy} onClick={() => finish(null)}>
                  {stored ? "Save without a signature" : "Skip for now"}
                </button>
              </div>
            )}
            {step === "email" && (
              <p className="tf-description tf-after">
                Already have an account? <a href="/signin">Sign in</a>
              </p>
            )}
            {stuck && (
              <p className="tf-description tf-after">
                Your account is ready. You can add these later. <a href={onward}>Continue</a>
              </p>
            )}
          </form>
        </section>
      </main>

      <nav className="tf-nav" aria-label="Question navigation">
        <button type="button" className="tf-nav-button" onClick={back} disabled={index <= floor || busy} aria-label="Previous question">
          <Chevron d="M3.5 10 8 5.5 12.5 10" />
        </button>
        <button type="button" className="tf-nav-button" onClick={next} disabled={last || busy || problem() !== null} aria-label="Next question">
          <Chevron d="M3.5 6 8 10.5 12.5 6" />
        </button>
      </nav>
      <div className="tf-bar">
        {index > floor && (
          <button type="button" className="tf-bar-back" onClick={back} disabled={busy} aria-label="Previous question">
            <Chevron d="M10 3.5 5.5 8l4.5 4.5" />
          </button>
        )}
        {!hideOk && (
          <button type="submit" form="onboarding" className="tf-bar-next" disabled={busy}>
            {okLabel}
          </button>
        )}
      </div>
    </div>
  );
}

function TextField({ step, value, onChange }: { step: TextStep; value: string; onChange: (value: string) => void }) {
  const { label, ...input } = INPUTS[step];
  return (
    <input
      {...input}
      className="tf-input"
      aria-label={label}
      aria-describedby="onboarding-why"
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function SignatureField({
  value,
  disabled,
  onFile,
  onRemove,
}: {
  value: string | null;
  disabled: boolean;
  onFile: (file: File | undefined) => void;
  onRemove: () => void;
}) {
  if (value) {
    return (
      <>
        <div className="tf-signature">
          <img src={`data:image/png;base64,${value}`} alt="Your signature" />
        </div>
        <p className="tf-after">
          <button type="button" className="tf-link" disabled={disabled} onClick={onRemove}>
            Remove
          </button>
        </p>
      </>
    );
  }
  return (
    <>
      <label className="tf-button">
        <span className="tf-button-text">Choose image</span>
        <input
          type="file"
          className="tf-file"
          accept="image/png,image/jpeg"
          disabled={disabled}
          onChange={(e) => {
            onFile(e.target.files?.[0]);
            e.target.value = ""; // the same file can be picked again
          }}
        />
      </label>
      <p className="tf-description">A photo of your signature in dark ink on white paper works. We remove the background.</p>
    </>
  );
}
