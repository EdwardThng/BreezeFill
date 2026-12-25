import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HelpButton } from "./Feedback";
import { extractNote, uploadForm, type UploadPhase } from "./api";
import { isPreview, PreviewBar } from "./DevPreview";
import NotesPane, { type NoteDoc } from "./NotesPane";
import { dobSpans, markSpans, nameSpans } from "./noteFind";
import { prepareNote } from "./patientPrivacy";
import Logo from "./landing/Logo";
import type { InputState } from "./savedForms";
import type { PatientInput, UploadedForm } from "./types";
import "./claimflow.css";

interface Props {
  /** Where the logo leads; see Brand. */
  home?: string;
  onSubmit: (
    formId: string,
    patient: PatientInput,
    /**
     * The schema for stateless mapping and preview, and the local PDF for export.
     */
    form: { schema: unknown | null; blankForm: File | null; insurer?: string | null },
    /** The uploaded notes as files, so step 2 can show their own pages. */
    docs?: NoteDoc[],
  ) => void;
  /** The notes are being mapped. Shown as a final screen of timed steps. */
  busy?: boolean;
  /** Why the last mapping failed, shown on the last question. */
  error?: string | null;
  /** A saved form to carry on with. */
  initial?: { input: InputState; blank: File | null; docs: NoteDoc[] };
  /** Called with every answer as it changes, to be saved. */
  onDraft?: (input: InputState, blank: File | null, docs: NoteDoc[]) => void;
}

/**
 * The PDF claim flow, one question per screen: how the notes arrive, the
 * notes, the patient's name and date of birth (each beside the notes, so they
 * can be read off them), then the blank form.
 *
 * Laid out and animated after joinecy.com/apply/student (sizes, the exit-then-
 * enter slide, Enter to advance, A/B keys on a choice), in the homepage's
 * colours and type.
 *
 * Nothing here is written to this computer: the answers are a patient's notes.
 * A signed-in doctor's are saved to their account, encrypted, through `onDraft`
 * (savedForms.ts).
 */

type Screen = "form" | "how" | "notes" | "name" | "dob";

/** A document read into the notes, and the text it added — kept so that
 *  removing it takes its text back out, and the file so its pages can be
 *  shown beside the questions. Held in memory only. */
type Attached = NoteDoc;

/** Append a block to the notes, a blank line between, never replacing. */
const appendBlock = (current: string, block: string) =>
  current.trim() ? `${current.trim()}\n\n${block}` : block;

// A date of birth has to be one a living patient could have. The box
// happily accepts a year typed with a digit missing (0197), and that would go
// on the claim as written.
const EARLIEST_DOB = "1900-01-01";

function todayIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Day first, always (owner, 2026-12-23). The browser's own date input orders
 * its boxes by the computer's locale, so a Mac set to US English asked a
 * Singapore doctor for MM/DD/YYYY. The box is plain text instead: digits in,
 * slashes added as they type.
 */
function maskDmy(typed: string): string {
  const d = typed.replace(/\D/g, "").slice(0, 8);
  if (d.length <= 2) return d;
  if (d.length <= 4) return `${d.slice(0, 2)}/${d.slice(2)}`;
  return `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4)}`;
}

/** DD/MM/YYYY -> YYYY-MM-DD, or "" while it is not yet a whole date. */
function dmyToIso(dmy: string): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dmy);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : "";
}

/** YYYY-MM-DD, as read from the notes, into the box's own DD/MM/YYYY. */
function isoToDmy(iso: string): string {
  return iso.split("-").reverse().join("/");
}

function dobProblem(dob: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return "Type it as DD/MM/YYYY.";
  const [y, mo, d] = dob.split("-").map(Number);
  const real = new Date(Date.UTC(y, mo - 1, d));
  if (real.getUTCMonth() !== mo - 1 || real.getUTCDate() !== d) return "That isn't a real date.";
  if (dob < EARLIEST_DOB) return "Check the year: that's before 1900.";
  if (dob > todayIso()) return "That date is in the future.";
  return null;
}
// Notes first, so the name and date of birth can be read off them: those two
// screens show the notes on the left. The blank form comes last.
const SCREENS: Screen[] = ["how", "notes", "name", "dob", "form"];
const BESIDE_NOTES: Screen[] = ["name", "dob"];

type NotesMode = "paste" | "upload";

/** Same values as the reference: exit 0.28s, then enter 0.5s. */
const EXIT_MS = 280;
const ENTER_MS = 500;
/** A choice blinks, then moves on. */
const PICK_ADVANCE_MS = 420;

/** `ms`: how long it runs before the next. `min`: the least it shows once the
 * answer is in, so a fast path is still readable. */
type Step = { label: string; ms: number; min?: number };

/**
 * What the server does with a blank form, in its own order (main.py
 * upload_form). The durations are estimates; the last step holds until the
 * answer actually arrives.
 */
const CHECK_STEP: Step = { label: "Checking whether we've seen this form before", ms: 700 };
// Measured 2026-12-09 against production: the known-form check takes ~0.35s
// warm and ~7s on a cold start. The check step holds for exactly as long as
// the request does; the floors only keep the tail readable, not padded.
const KNOWN_STEPS: Step[] = [
  { ...CHECK_STEP, min: 250 },
  { label: "Found it — loading its saved questions", ms: 300, min: 300 },
  { label: "Ready", ms: 0, min: 150 },
];
// Measured 2026-12-10 with scripts/time_workflows.py against a keyed local
// backend: a NEW form took 82-142s (median 92s, 3-page fillable) and 90-114s
// (median 112s, 2-page scan). The steps are spread over ~110s so the last one
// is not left spinning for a minute.
const NEW_FORM_MS = 110_000;
const NEW_STEPS: Step[] = [
  CHECK_STEP,
  { label: "New form — reading every page", ms: 15_000 },
  { label: "Finding the boxes to fill in", ms: 30_000 },
  { label: "Working out what each box asks", ms: 30_000 },
  { label: "Writing an instruction for each question", ms: 30_000 },
  { label: "Checking everything lines up", ms: 0 },
];

// Measured the same day: filling took 17s for a 15-question form and 19-37s
// for a 24-question one, with three documents' worth of notes. It grows with
// the number of questions, so the wait is estimated from the form in hand.
function mapEstimateMs(questions: number): number {
  return 8_000 + 1_400 * Math.max(questions, 10);
}

function mapSteps(questions: number): Step[] {
  const total = mapEstimateMs(questions);
  return [
    { label: "Removing the patient's name and identifiers from the notes", ms: total * 0.1 },
    { label: "Reading the notes", ms: total * 0.2 },
    { label: "Matching answers to the form's questions", ms: total * 0.35 },
    { label: "Checking each answer against the notes", ms: total * 0.3 },
    { label: "Preparing your review", ms: 0 },
  ];
}

/** "Usually under a minute" / "Usually about 2 minutes". */
export function estimateText(ms: number): string {
  if (ms <= 60_000) return "Usually under a minute.";
  return `Usually about ${Math.ceil(ms / 60_000)} minutes.`;
}

const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The logo, leading to `home` when there is one. Only a form that is being
 * saved gets one: a demo's notes are not kept, so a stray click would lose them.
 */
export function Brand({ home }: { home?: string }) {
  const mark = (
    <>
      <Logo />
      <span>BreezeFill</span>
    </>
  );
  return home ? <a href={home}>{mark}</a> : mark;
}

export default function PatientForm({ onSubmit, busy = false, error = null, initial, onDraft, home }: Props) {
  const was = initial?.input;
  const [index, setIndex] = useState(was?.screen ?? 0);
  const [phase, setPhase] = useState<"idle" | "exit" | "enter">("idle");
  const [dir, setDir] = useState<1 | -1>(1);
  const [flag, setFlag] = useState<string | null>(null);
  const timers = useRef<number[]>([]);

  // Question 1: the blank form.
  const [form, setForm] = useState<UploadedForm | null>(was?.form ?? null);
  // Kept because the fill needs the blank PDF back and this browser is the
  // only thing that reliably still has it.
  const [blankForm, setBlankForm] = useState<File | null>(initial?.blank ?? null);
  const [reading, setReading] = useState<{ phase: UploadPhase; done: boolean } | null>(null);
  const pending = useRef<{ form: UploadedForm; file: File } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Questions 2 and 3: the notes.
  const [mode, setMode] = useState<NotesMode | null>(was?.mode ?? null);
  const [blink, setBlink] = useState<NotesMode | null>(null);
  const [text, setText] = useState(was?.text ?? "");
  const [attached, setAttached] = useState<Attached[]>(initial?.docs ?? []);
  const [attaching, setAttaching] = useState<string | null>(null);
  const [attachErrors, setAttachErrors] = useState<string[]>([]);

  // Questions 4 and 5: who it is for.
  const [name, setName] = useState(was?.name ?? "");
  const [dobText, setDobText] = useState(was?.dobText ?? "");
  const dob = dmyToIso(dobText);

  const onDraftRef = useRef(onDraft);
  onDraftRef.current = onDraft;
  const untouched = useRef(true);
  useEffect(() => {
    // Opening a form is not a change to it.
    if (untouched.current) {
      untouched.current = false;
      return;
    }
    // A form without its PDF cannot be filled, so the two are saved together.
    onDraftRef.current?.(
      { screen: index, mode, text, name, dobText, form: blankForm ? form : null },
      blankForm,
      attached,
    );
  }, [index, mode, text, name, dobText, form, blankForm, attached]);

  // TEMPORARY (DevPreview.tsx): jump to any screen without answering.
  const [previewBusy, setPreviewBusy] = useState(false);
  const preview = isPreview();
  busy = busy || previewBusy;

  const screen = SCREENS[index];
  const last = index === SCREENS.length - 1;
  const working = reading !== null || attaching !== null;
  // Answered: keys typed while a question slides away are meant for the next
  // one. They once landed on the end of the answer just given.
  const leaving = phase === "exit";

  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);
  const later = (fn: () => void, ms: number) => {
    timers.current.push(window.setTimeout(fn, ms));
  };

  const go = useCallback(
    (target: number, direction: 1 | -1) => {
      if (target < 0 || target >= SCREENS.length) return;
      // A move during the enter animation starts cleanly: the old screen's
      // pending timers must not land in the middle of the new exit.
      timers.current.forEach((t) => window.clearTimeout(t));
      timers.current = [];
      setFlag(null);
      setDir(direction);
      if (prefersReducedMotion()) {
        setIndex(target);
        return;
      }
      setPhase("exit");
      later(() => {
        setIndex(target);
        setPhase("enter");
        later(() => setPhase("idle"), ENTER_MS);
      }, EXIT_MS);
    },
    [],
  );

  const problem = (at: Screen = screen): string | null => {
    switch (at) {
      case "form":
        return form ? null : "Upload the insurance form first.";
      case "how":
        return mode ? null : "Choose one to continue.";
      case "notes":
        if (text.trim()) return null;
        return mode === "upload" ? "Upload at least one document first." : "Paste the notes first.";
      case "name":
        return name.trim() ? null : "Please fill this in.";
      case "dob":
        return dobText ? dobProblem(dob) : "Please fill this in.";
    }
  };

  const submit = () => {
    if (!form) return;
    onSubmit(
      form.form_id,
      {
        full_name: name.trim(),
        nric: null,
        dob,
        phone: null,
        address: null,
        policy_number: null,
        insurer: "",
        clinical_text: text,
      },
      // Keep the actual selected PDF for local export in both fill modes.
      // The insurer only names the downloaded file; it is not sent anywhere.
      { schema: form.schema, blankForm, insurer: form.insurer ?? null },
      attached,
    );
  };

  const next = () => {
    if (phase === "exit" || busy || working) return;
    const why = problem();
    if (why) {
      setFlag(why);
      return;
    }
    if (screen === "notes") {
      try {
        const { identity: parsed } = prepareNote(text);
        setName(parsed.full_name);
        setDobText(isoToDmy(parsed.dob));
      } catch (error) {
        setFlag(error instanceof Error ? error.message : "Check the labelled patient details.");
        return;
      }
    }
    if (last) submit();
    else go(index + 1, 1);
  };
  const back = () => {
    if (phase === "exit" || busy || working) return;
    go(index - 1, -1);
  };

  // Enter moves on, as in the reference — except inside the notes box, where
  // Enter is a new line, and on a button, which handles its own Enter.
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      const el = document.activeElement;
      if (
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLAnchorElement ||
        el instanceof HTMLSelectElement ||
        (el instanceof HTMLButtonElement && el.dataset.pick === undefined) ||
        (el instanceof HTMLInputElement && el.type === "file")
      ) {
        return;
      }
      e.preventDefault();
      nextRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const pick = (choice: NotesMode) => {
    if (phase === "exit") return;
    setMode(choice);
    setFlag(null);
    setBlink(choice);
    later(() => setBlink(null), 360);
    later(() => go(SCREENS.indexOf("notes"), 1), PICK_ADVANCE_MS);
  };

  // A and B pick on the choice screen, as the reference's letter keys do.
  const pickRef = useRef(pick);
  pickRef.current = pick;
  useEffect(() => {
    if (screen !== "how") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1) return;
      // Typing somewhere else (the Help box) is not picking.
      const el = document.activeElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      if (document.querySelector("[role=dialog]")) return;
      const key = e.key.toUpperCase();
      if (key === "A") pickRef.current("paste");
      if (key === "B") pickRef.current("upload");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [screen]);

  // A doctor's first move with notes on the clipboard is Cmd+V, wherever the
  // page is. On the first screen, or on the upload screen, there is no box to
  // take it — so the page takes it, rather than ignoring it.
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const at = screenRef.current;
      const el = e.target;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      // Not while a dialog (Help) is open over the page: that paste is for it.
      if (document.querySelector("[role=dialog]")) return;
      if (at !== "how" && !(at === "notes" && modeRef.current === "upload")) return;
      const pasted = e.clipboardData?.getData("text") ?? "";
      if (!pasted.trim()) return;
      e.preventDefault();
      setText((current) => appendBlock(current, pasted));
      setFlag(null);
      if (at === "how") {
        setMode("paste");
        go(SCREENS.indexOf("notes"), 1);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [go]);

  const sendForm = async (file: File) => {
    setUploadError(null);
    setFlag(null);
    pending.current = null;
    setReading({ phase: "checking", done: false });
    try {
      const read = await uploadForm(file, "", (p) =>
        setReading((r) => (r && !r.done ? { ...r, phase: p } : r)),
      );
      pending.current = { form: read, file };
      // The server can answer "known" after a full upload too: finish short.
      setReading((r) => ({ phase: read.known ? "known" : r?.phase ?? "checking", done: true }));
    } catch (err) {
      setReading(null);
      setUploadError(err instanceof Error ? err.message : String(err));
    }
  };

  const formRead = () => {
    if (pending.current) {
      setForm(pending.current.form);
      setBlankForm(pending.current.file);
    }
    pending.current = null;
    setReading(null);
  };

  const clearForm = () => {
    setForm(null);
    setBlankForm(null);
  };

  // Read inside the loop below, where state from the previous file has not
  // rendered yet.
  const attachedRef = useRef<Attached[]>(initial?.docs ?? []);

  const detach = (i: number) => {
    const gone = attachedRef.current[i];
    if (!gone) return;
    attachedRef.current = attachedRef.current.filter((_, at) => at !== i);
    setAttached(attachedRef.current);
    // Its text comes out only if it is still there as it was read; an edited
    // copy is the doctor's now, and is left for them.
    setText((current) =>
      current
        .replace(gone.text, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
    );
  };

  const attach = async (files: File[]) => {
    setAttachErrors([]);
    setFlag(null);
    for (const file of files) {
      setAttaching(file.name);
      try {
        const got = await extractNote(file);
        // The same document picked twice would put its text in twice, and the
        // model would read every date in it twice over.
        if (attachedRef.current.some((a) => a.name === file.name && a.text === got)) continue;
        attachedRef.current = [...attachedRef.current, { name: file.name, text: got, file }];
        // Appended, never replaced: a pasted note and an attached record are
        // both meant to be sent, and losing the first is unrecoverable here.
        setText((current) => appendBlock(current, got));
        setAttached(attachedRef.current);
      } catch (err) {
        // Named, and the rest still run.
        const why = err instanceof Error ? err.message : String(err);
        setAttachErrors((current) => [...current, `${file.name}: ${why}`]);
      }
    }
    setAttaching(null);
  };

  // Beside the name and DOB questions, the notes light up where what is being
  // typed is written (or its label, before anything is typed).
  const found = useMemo(() => {
    if (screen === "name") return markSpans(text, nameSpans(text, name), "name");
    if (screen === "dob") return markSpans(text, dobSpans(text, dob), "dob");
    return undefined;
  }, [screen, text, name, dob]);

  // Memoised: Steps restarts its timers when handed a new array.
  const questions = form?.fields.length ?? 20;
  const fillSteps = useMemo(() => mapSteps(questions), [questions]);
  const fillEstimate = mapEstimateMs(questions);

  const progress = busy ? 1 : index / SCREENS.length;
  const shownError = flag ?? uploadError ?? (last ? error : null);
  const canAdvance = problem() === null;
  const okLabel = last ? "Fill the form" : "OK";
  // On the blank-form screen the upload button is the only thing to press
  // until a form is read; an OK beside it is a second button that does nothing.
  // The same on the upload screen until a document has been read.
  const hideOk =
    (screen === "form" && !form) || (screen === "notes" && mode === "upload" && !text.trim());

  let body: JSX.Element;
  if (busy) {
    body = (
      <>
        <h1 className="tf-title">Filling in the form</h1>
        <p className="tf-description">You'll check every answer before anything downloads.</p>
        <div className="tf-field">
          <Steps steps={fillSteps} finished={false} estimateMs={fillEstimate} />
        </div>
      </>
    );
  } else {
    body = (
      <>
        <h1 className="tf-title">
          <span className="tf-num" aria-hidden="true">{index + 1}</span>
          {TITLES[screen](mode)}
          {"⁠*"}
        </h1>
        <p className="tf-description">{DESCRIPTIONS[screen](mode)}</p>

        <div className="tf-field">
          {screen === "form" && (
            <FormField
              form={form}
              reading={reading}
              onFile={sendForm}
              onRead={formRead}
              onClear={clearForm}
            />
          )}

          {screen === "how" && (
            <div className="tf-choices" role="radiogroup" aria-label="How do you have the notes?">
              {(
                [
                  ["paste", "A", "Paste them"],
                  ["upload", "B", "Upload documents (PDF)"],
                ] as const
              ).map(([value, key, label]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={mode === value}
                  data-pick=""
                  className={
                    "tf-choice" +
                    (mode === value ? " is-on" : "") +
                    (blink === value ? " is-blink" : "")
                  }
                  onClick={() => pick(value)}
                >
                  <span className="tf-key" aria-hidden="true">{key}</span>
                  <span className="tf-choice-label">{label}</span>
                </button>
              ))}
            </div>
          )}

          {screen === "notes" && (
            <NotesField
              mode={mode ?? "paste"}
              text={text}
              onText={(value) => {
                if (leaving) return;
                setText(value);
                setFlag(null);
              }}
              attached={attached}
              onRemove={detach}
              attaching={attaching}
              errors={attachErrors}
              onFiles={attach}
              onSwitch={() => go(SCREENS.indexOf("how"), -1)}
            />
          )}

          {screen === "name" && (
            <input
              className="tf-input"
              aria-label="Patient name"
              value={name}
              autoFocus
              autoComplete="off"
              placeholder="Type the name here…"
              onChange={(e) => {
                if (leaving) return;
                setName(e.target.value);
                setFlag(null);
              }}
            />
          )}

          {screen === "dob" && (
            <input
              className="tf-input"
              type="text"
              inputMode="numeric"
              aria-label="Date of birth"
              placeholder="DD/MM/YYYY"
              maxLength={10}
              value={dobText}
              autoFocus
              autoComplete="off"
              onChange={(e) => {
                if (leaving) return;
                setDobText(maskDmy(e.target.value));
                setFlag(null);
              }}
            />
          )}
        </div>

        {/* A server's refusal sits above the button so it can be retried; a
            missing answer replaces the button, as in the reference, and
            clears as soon as the answer is given. */}
        {shownError && !flag && (
          <div className="tf-actions">
            <ErrorPill message={shownError} />
          </div>
        )}
        <div className="tf-actions">
          {flag ? (
            <ErrorPill message={flag} />
          ) : hideOk ? null : (
            (
              <>
                <button
                  type="button"
                  className="tf-button tf-inline-only"
                  onClick={next}
                  disabled={working}
                >
                  <span className="tf-button-text">{okLabel}</span>
                </button>
                {canAdvance && (
                  <span className="tf-hint tf-inline-only">
                    press <strong>Enter ↵</strong>
                  </span>
                )}
              </>
            )
          )}
        </div>
      </>
    );
  }

  return (
    <div className="tf">
      <HelpButton />
      <div
        className="tf-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        style={{ gap: progress > 0 && progress < 1 ? 4 : 0 }}
      >
        <div className="tf-progress-fill" style={{ width: `${progress * 100}%` }} />
        <div className="tf-progress-rest" />
      </div>

      <header className="tf-header">
        <Brand home={home} />
      </header>

      {/* Mirrors the logo on the right, on the same line: how far along, and
          how many questions there are. Same fraction as the bar above. */}
      <p className="tf-done" aria-live="polite">
        <span className="tf-done-count">
          {busy ? "All answered" : `Question ${index + 1} of ${SCREENS.length}`}
        </span>
        <span className="tf-done-pct">{Math.round(progress * 100)}%</span>
      </p>

      <main className="tf-stage">
        <section
          key={busy ? "busy" : screen}
          className={
            "tf-screen" +
            (busy ? " is-enter" : phase === "exit" ? " is-exit" : phase === "enter" ? " is-enter" : "")
          }
          style={{ "--tf-dir": dir } as React.CSSProperties}
        >
          {!busy && BESIDE_NOTES.includes(screen) && text.trim() ? (
            <div className="tf-split">
              <aside className="tf-notes-panel" aria-label="The notes">
                <p className="tf-notes-label">Notes</p>
                <NotesPane
                  notes={text}
                  docs={attached}
                  segments={found}
                  active={screen}
                  textClassName="tf-notes-text"
                  markClassName="np-mark"
                />
              </aside>
              <div className="tf-block tf-block-side">{body}</div>
            </div>
          ) : (
            <div className="tf-block">{body}</div>
          )}
        </section>
      </main>

      {preview && (
        <PreviewBar
          top={112}
          items={[
            ...SCREENS.map((id, i) => ({
              label: `${i + 1} ${id}`,
              onClick: () => {
                setPreviewBusy(false);
                setReading(null);
                if (id === "notes" && !mode) setMode("paste");
                go(i, i >= index ? 1 : -1);
              },
            })),
            {
              label: `${SCREENS.indexOf("notes") + 1} notes (upload)`,
              onClick: () => {
                setPreviewBusy(false);
                setMode("upload");
                go(SCREENS.indexOf("notes"), 1);
              },
            },
            ...(["known", "new"] as const).map((p) => ({
              label: `reading: ${p}`,
              onClick: () => {
                setPreviewBusy(false);
                setForm(null);
                setIndex(SCREENS.indexOf("form"));
                setReading({ phase: p, done: false });
              },
            })),
            {
              label: "form read",
              onClick: () => {
                setPreviewBusy(false);
                setReading(null);
                setIndex(SCREENS.indexOf("form"));
                setForm({
                  form_id: "preview_sample",
                  display_name: "AIA GHS claim form",
                  known: true,
                  fill_mode: "overlay",
                  schema: null,
                  fields: Array.from({ length: 24 }, () => ({})),
                } as unknown as UploadedForm);
              },
            },
            { label: "filling", onClick: () => setPreviewBusy(true) },
            ...(import.meta.env.DEV
              ? [
                  {
                    label: "name: sample PDFs",
                    onClick: async () => {
                      const { sampleDocs } = await import("./preview/sampleDoc");
                      const docs = await sampleDocs();
                      setPreviewBusy(false);
                      setMode("upload");
                      attachedRef.current = docs;
                      setAttached(docs);
                      setText(docs.map((d) => d.text).join("\n\n"));
                      go(SCREENS.indexOf("name"), 1);
                    },
                  },
                ]
              : []),
          ]}
        />
      )}

      {!busy && (
        <nav className="tf-nav" aria-label="Question navigation">
          <button
            type="button"
            className="tf-nav-button"
            onClick={back}
            disabled={index === 0 || working}
            aria-label="Previous question"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 10 8 5.5 12.5 10" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
          <button
            type="button"
            className="tf-nav-button"
            onClick={next}
            disabled={last || working || !canAdvance}
            aria-label="Next question"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
        </nav>
      )}

      {!busy && (
        <div className="tf-bar">
          {index > 0 && (
            <button type="button" className="tf-bar-back" onClick={back} aria-label="Previous question">
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </button>
          )}
          {!hideOk && (
            <button type="button" className="tf-bar-next" onClick={next} disabled={working}>
              {okLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const TITLES: Record<Screen, (mode: NotesMode | null) => string> = {
  form: () => "Upload the insurance form",
  how: () => "How do you have the consultation notes?",
  notes: (mode) => (mode === "upload" ? "Upload the notes" : "Paste the consultation notes"),
  name: () => "What is the patient's name?",
  dob: () => "And their date of birth?",
};

const DESCRIPTIONS: Record<Screen, (mode: NotesMode | null) => string> = {
  form: () => "Scans can be partly filled. The server and Claude may see these pages, including any handwriting.",
  how: () => "Pick whichever is quicker.",
  notes: (mode) =>
    mode === "upload"
      ? "You can choose more than one PDF. Include the patient’s labelled name, DOB and NRIC."
      : "Include the patient’s labelled name, DOB and NRIC, followed by the clinical notes.",
  name: () => "As it appears in the notes. It's removed from them before the AI reads them.",
  dob: () => "Also removed from the notes before the AI reads them.",
};

/**
 * Timed steps for a wait the page cannot see into. Each step advances on its
 * own estimate; the last one holds until `finished`, then the rest tick off
 * quickly and `onDone` fires. Never shows the last step done before the
 * answer has actually arrived.
 */
function Steps({
  steps,
  finished,
  onDone,
  estimateMs,
}: {
  steps: Step[];
  finished: boolean;
  onDone?: () => void;
  /** How long this usually takes. Shown up front, and once it has passed the
   *  page says it is still working rather than leaving a spinner to look stuck. */
  estimateMs?: number;
}) {
  const [active, setActive] = useState(0);
  const [overrun, setOverrun] = useState(false);
  useEffect(() => {
    if (!estimateMs || finished) return undefined;
    const t = window.setTimeout(() => setOverrun(true), estimateMs);
    return () => window.clearTimeout(t);
  }, [estimateMs, finished]);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    if (finished) {
      if (active < steps.length) {
        const t = window.setTimeout(
          () => setActive((a) => a + 1),
          Math.max(120, steps[active].min ?? 0),
        );
        return () => window.clearTimeout(t);
      }
      const t = window.setTimeout(() => doneRef.current?.(), 200);
      return () => window.clearTimeout(t);
    }
    if (active < steps.length - 1) {
      const t = window.setTimeout(() => setActive((a) => a + 1), steps[active].ms);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [active, finished, steps]);

  const list = (
    <ol className="tf-steps" role="status" aria-live="polite">
      {steps.map((step, i) => {
        const state = i < active ? "is-done" : i === active ? "is-active" : "";
        return (
          <li key={step.label} className={`tf-step ${state}`}>
            <span className="tf-step-mark" aria-hidden="true">
              {i < active ? "✓" : ""}
            </span>
            {step.label}
          </li>
        );
      })}
    </ol>
  );
  if (!estimateMs) return list;
  return (
    <>
      <p className="tf-estimate">
        {overrun ? "Taking longer than usual — still working." : estimateText(estimateMs)}
      </p>
      {list}
    </>
  );
}

function FormField({
  form,
  reading,
  onFile,
  onRead,
  onClear,
}: {
  form: UploadedForm | null;
  reading: { phase: UploadPhase; done: boolean } | null;
  onFile: (file: File) => void;
  onRead: () => void;
  onClear: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);

  if (reading) {
    const steps =
      reading.phase === "known" ? KNOWN_STEPS : reading.phase === "new" ? NEW_STEPS : [CHECK_STEP];
    return (
      <Steps
        steps={steps}
        finished={reading.done}
        onDone={onRead}
        estimateMs={reading.phase === "new" ? NEW_FORM_MS : undefined}
      />
    );
  }

  if (form) {
    return (
      <>
        {/* The card itself picks a replacement, so a wrong form can be
            swapped without a line of text saying so. */}
        <label className="tf-picked" title="Choose a different form">
          <span className="tf-picked-tick" aria-hidden="true">✓</span>
          <span>
            <span className="tf-picked-name">{form.display_name}</span>
            <span className="tf-picked-sub">
              {form.fields.length} questions found
              {form.known ? " · already in our bank" : ""}
            </span>
          </span>
          <input
            className="tf-file"
            type="file"
            accept="application/pdf,.pdf"
            aria-label="Change the blank form (PDF)"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) {
                onClear();
                onFile(file);
              }
            }}
          />
        </label>
      </>
    );
  }

  return (
    <label className="tf-button">
      <span className="tf-button-text">Choose PDF</span>
      <input
        ref={fileRef}
        className="tf-file"
        type="file"
        accept="application/pdf,.pdf"
        aria-label="Blank form (PDF)"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Cleared so choosing the same file again still fires a change.
          if (fileRef.current) fileRef.current.value = "";
          if (file) onFile(file);
        }}
      />
    </label>
  );
}

function NotesField({
  mode,
  text,
  onText,
  attached,
  onRemove,
  attaching,
  errors,
  onFiles,
  onSwitch,
}: {
  mode: NotesMode;
  text: string;
  onText: (value: string) => void;
  attached: Attached[];
  onRemove: (index: number) => void;
  attaching: string | null;
  errors: string[];
  onFiles: (files: File[]) => void;
  onSwitch: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);

  return (
    <>
      {mode === "upload" && (
        <>
          <label className="tf-button">
            <span className="tf-button-text">
              {attached.length ? "Add more PDFs" : "Choose PDFs"}
            </span>
            <input
              ref={fileRef}
              className="tf-file"
              type="file"
              accept="application/pdf,.pdf"
              multiple
              aria-label="Documents (PDF)"
              disabled={attaching !== null}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                if (fileRef.current) fileRef.current.value = "";
                if (files.length) onFiles(files);
              }}
            />
          </label>
          {attaching && (
            <p className="tf-description" role="status" data-phi>
              Reading {attaching}…
            </p>
          )}
          {attached.length > 0 && (
            <ul className="tf-files" data-phi>
              {attached.map((file, i) => (
                <li key={`${file.name}-${i}`}>
                  <span>{file.name}</span>
                  <button
                    type="button"
                    className="tf-file-remove"
                    aria-label={`Remove ${file.name}`}
                    onClick={() => onRemove(i)}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          {errors.map((message) => (
            <p className="tf-error" role="alert" key={message} data-phi>
              {message}
            </p>
          ))}
        </>
      )}

      {(mode === "paste" || text) && (
        <div className={mode === "upload" ? "tf-after" : undefined}>
          {mode === "upload" && (
            <p className="tf-description">Check this text — it's what gets read.</p>
          )}
          <textarea
            className="tf-input"
            aria-label={mode === "upload" ? "What was read from those documents" : "Clinical notes"}
            value={text}
            autoFocus={mode === "paste"}
            placeholder="Paste the patient's notes here…"
            onChange={(e) => onText(e.target.value)}
          />
        </div>
      )}

      <div className="tf-after">
        <button type="button" className="tf-link" onClick={onSwitch}>
          Enter the notes a different way
        </button>
      </div>
    </>
  );
}

export function ErrorPill({ message }: { message: string }) {
  return (
    <div className="tf-error" role="alert">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2.2 14.6 13.5H1.4z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        <path d="M8 6.5v3.2M8 11.2v.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
      {message}
    </div>
  );
}
