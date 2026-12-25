import { useEffect, useRef, useState } from "react";

/**
 * The four guarantees, as panels that open one at a time.
 *
 * The first title says "the model that answers the form", not "the model".
 * Pass 3 of redaction is itself a Claude call on the scrubbed text, so the
 * unqualified version is the claim CLAUDE.md's hard rules forbid; the body
 * says so in plain words rather than leaving it to the privacy policy.
 */
const GUARANTEES = [
  {
    title: "Names never reach the model that answers the form",
    body: "Your patient's name, NRIC, phone and address are pulled out by pattern matching — no AI involved — and are used to scrub the note before any of it is sent. The model that answers the form only ever sees text with [PATIENT] and [NRIC] where the identifiers were. One check runs before it: a separate AI pass reads the scrubbed text for anything the patterns missed.",
    art: "redact",
  },
  {
    // NOT "Nothing is stored. There is no database." — that was the copy until
    // 2026-10-10 and it was already false: the extension saves a sign-in token,
    // and blank insurer forms are kept so the same form is not read twice. The
    // promise worth making is the patient one. privacy.html carries the same
    // correction and the two have to agree for the store listing.
    //
    // NOT "never kept" either, since 2026-12-24: PDF forms filled signed in
    // are saved to the account (savedForms.ts). Only the extension keeps none.
    title: "You decide what is kept",
    body: "The Chrome extension keeps nothing about a patient: the claim is gone when you close the panel. PDF forms you fill here are saved to your account so you can come back to them, encrypted in your browser before they are sent, and they stay until you delete them.",
    art: "gone",
  },
  {
    title: "Blanks over guesses",
    body: "A field left empty costs you a few seconds of typing. A field filled wrongly gets signed and submitted as your clinical statement. So it declines: ambiguous questions are left for you, and a page it does not recognise is not touched at all.",
    art: "blank",
  },
  {
    title: "It cannot read your other tabs",
    body: "No standing access to any site. It sees one page, once, because you clicked the BreezeFill icon on it. The only thing it saves on your computer is what keeps you signed in, so you are not typing a password between patients.",
    art: "tabs",
  },
];

/**
 * How long the cursor must rest on a box before it opens. Long enough that a
 * sweep across the row opens nothing on the way; short enough to feel
 * immediate. It was 150ms, and with the old animation timings the text took
 * ~580ms to become readable after the cursor stopped (2026-12-04).
 */
const HOVER_INTENT_MS = 70;
/** Most of the width transition in home.css (.guarantee flex-grow, 0.45s). */
const SETTLE_MS = 300;

export default function Privacy() {
  const [open, setOpen] = useState(0);

  /*
   * Hover, made safe. Opening a box widens it and slides the others, so the
   * naive version (open on mouseenter) let a layout shift put a STILL cursor
   * over the next box, which opened, which shifted again — the row kept
   * rearranging and every title slid about (2026-12-04). Three rules stop it:
   *
   * 1. Only real movement counts: a mousemove with nonzero movement. Enter and
   *    over events fire when a box slides under a stationary cursor; they are
   *    ignored.
   * 2. The cursor has to rest for HOVER_INTENT_MS, so sweeping across the row
   *    opens nothing on the way.
   * 3. While a box is still widening (SETTLE_MS), a hover is deferred to the
   *    moment it settles rather than acted on, so the cursor cannot chase a
   *    box that is moving under it — and the hover is not lost, so nobody has
   *    to nudge the mouse again to get it.
   */
  const timer = useRef<number | undefined>(undefined);
  const settledAt = useRef(0);

  const openBox = (i: number) => {
    window.clearTimeout(timer.current);
    if (i !== open) settledAt.current = Date.now() + SETTLE_MS;
    setOpen(i);
  };

  const onMove = (i: number) => (event: React.MouseEvent) => {
    if (!event.movementX && !event.movementY) return;
    if (i === open) return;
    const wait = Math.max(HOVER_INTENT_MS, settledAt.current - Date.now());
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => openBox(i), wait);
  };

  const onLeave = () => window.clearTimeout(timer.current);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <section className="section privacy" id="privacy" aria-labelledby="privacy-title">
      <div className="privacy-head">
        <h2 id="privacy-title">Designed by asking what must never happen.</h2>
        <p className="section-lede">
          A tool that handles clinical notes has to be judged on its worst case,
          not its best one. These are the four the product is built around.
        </p>
      </div>
      <div className="guarantees">
        {GUARANTEES.map((g, i) => {
          const isOpen = open === i;
          return (
            <article
              className={"guarantee" + (isOpen ? " is-open" : "")}
              key={g.title}
              onMouseMove={onMove(i)}
              onMouseLeave={onLeave}
            >
              <h3>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-controls={`guarantee-${i}`}
                  onClick={() => openBox(i)}
                  onFocus={() => openBox(i)}
                >
                  {g.title}
                </button>
              </h3>
              <div className="guarantee-body" id={`guarantee-${i}`}>
                <p>{g.body}</p>
                {g.art === "redact" && <RedactToggle />}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

/** The same synthetic line, before and after the scrub. */
function RedactToggle() {
  const [scrubbed, setScrubbed] = useState(true);
  return (
    <div className="redact">
      <div className="redact-line" aria-live="polite">
        {scrubbed ? (
          <>
            <mark>[PATIENT]</mark> · <mark>[NRIC]</mark> · <mark>[PHONE]</mark>
            <br />
            Imp: acute tonsillitis. Adm 02/08/2026.
          </>
        ) : (
          <>
            Tan Wei Ling · S8012345D · 9123 4567
            <br />
            Imp: acute tonsillitis. Adm 02/08/2026.
          </>
        )}
      </div>
      <button
        type="button"
        className="redact-switch"
        aria-pressed={scrubbed}
        onClick={() => setScrubbed((s) => !s)}
      >
        {scrubbed ? "Show what you pasted" : "Show what the model sees"}
      </button>
    </div>
  );
}
