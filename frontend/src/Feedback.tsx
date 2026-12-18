import { useEffect, useRef, useState } from "react";

/**
 * "Help" in the corner: one click opens a short form with a picture of the
 * screen as it is, patient details blanked, and one question.
 *
 * UI ONLY for now — Send does not leave the browser. Where the report goes
 * (a route, a store, an inbox) is a decision about persistence the project's
 * rules say to make deliberately, so it is not made here.
 *
 * The picture is a copy of the page's own DOM, not pixels, and it is blanked
 * BEFORE it is shown. Blanking is default-deny: every input and text box is
 * blanked whatever it holds, plus anything marked `data-phi` (the notes beside
 * the name question, uploaded file names). A new screen that shows patient text
 * outside an input must mark it `data-phi`, or it shows here.
 */
export function HelpButton() {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  return (
    <div data-no-capture>
      <button
        ref={buttonRef}
        type="button"
        className="tf-help"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
      >
        <span className="tf-help-mark" aria-hidden="true">?</span>
        Help
      </button>
      {open && (
        <FeedbackDialog
          capture={() => captureScreen(buttonRef.current)}
          onClose={() => {
            setOpen(false);
            buttonRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}

function FeedbackDialog({
  capture,
  onClose,
}: {
  capture: () => HTMLElement | null;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const [sent, setSent] = useState(false);
  const shotRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);

  // Taken once, as the screen was when Help was pressed.
  useEffect(() => {
    const shot = capture();
    const host = shotRef.current;
    if (!shot || !host) return;
    const scale = host.clientWidth / window.innerWidth;
    shot.style.width = `${window.innerWidth}px`;
    shot.style.height = `${window.innerHeight}px`;
    shot.style.transform = `scale(${scale})`;
    host.style.height = `${window.innerHeight * scale}px`;
    host.replaceChildren(shot);
    boxRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="tf-help-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="tf-help-dialog" role="dialog" aria-modal="true" aria-labelledby="tf-help-title">
        {sent ? (
          <>
            <h2 id="tf-help-title" className="tf-help-title">Thanks — we'll fix it.</h2>
            <p className="tf-description">Your notes are still here; carry on where you were.</p>
            <div className="tf-actions">
              <button type="button" className="tf-button" onClick={onClose}>
                Back to the form
              </button>
            </div>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) setSent(true);
            }}
          >
            <h2 id="tf-help-title" className="tf-help-title">Tell us what's wrong</h2>
            <p className="tf-description">We'll fix it. This screen is sent with it, patient details blanked out.</p>
            <figure className="tf-help-shot">
              <div ref={shotRef} className="tf-help-shot-frame" aria-hidden="true" />
              <figcaption>What we'll see</figcaption>
            </figure>
            <label className="tf-visually-hidden" htmlFor="tf-help-text">
              What's wrong?
            </label>
            <textarea
              id="tf-help-text"
              ref={boxRef}
              className="tf-help-text"
              rows={3}
              placeholder="What happened, or what you expected…"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <div className="tf-actions">
              <button type="submit" className="tf-button" disabled={!text.trim()}>
                Send
              </button>
              <button type="button" className="tf-link" onClick={onClose}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

const BAR = "█";

/** A blanked copy of the page around `from`. Nothing typed survives it. */
export function captureScreen(from: Element | null): HTMLElement | null {
  const root = from?.closest(".tf");
  if (!root) return null;
  const shot = root.cloneNode(true) as HTMLElement;

  shot.querySelectorAll("[data-no-capture]").forEach((el) => el.remove());

  // Default-deny: every control is blanked, whatever it holds.
  shot.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea").forEach((el) => {
    if (el instanceof HTMLInputElement && el.type === "file") return;
    const length = el.value.length;
    if (el instanceof HTMLInputElement) el.type = "text";
    el.removeAttribute("value");
    el.value = length ? BAR.repeat(Math.min(length, 40)) : "";
    if (el instanceof HTMLTextAreaElement) el.textContent = el.value;
    el.classList.add("tf-blanked");
  });

  // Patient text shown outside a control.
  shot.querySelectorAll("[data-phi]").forEach((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      node.textContent = (node.textContent ?? "").replace(/\S/g, BAR);
    }
    el.classList.add("tf-blanked");
  });

  // A copy must not answer to the page's labels or ids.
  shot.querySelectorAll("[id]").forEach((el) => el.removeAttribute("id"));
  shot.querySelectorAll("[for]").forEach((el) => el.removeAttribute("for"));
  shot.querySelectorAll("[aria-label], [aria-labelledby]").forEach((el) => {
    el.removeAttribute("aria-label");
    el.removeAttribute("aria-labelledby");
  });
  shot.querySelectorAll("label").forEach((label) => {
    const span = document.createElement("span");
    span.className = label.className;
    span.append(...label.childNodes);
    label.replaceWith(span);
  });
  shot.setAttribute("inert", "");
  shot.classList.add("tf-shot");
  return shot;
}
