import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AccessGate, hasSession, Problem } from "./Account";
import {
  DemoCodeError,
  demoIsOpen,
  type DoctorDetails,
  getAccount,
  getDetails,
  getLayout,
  mapClaim,
} from "./api";
import { downloadName } from "./downloadName";
import { prepareNote } from "./patientPrivacy";
import { claimToReview, reviewToValues } from "./claimToReview";
import { isPreview, PreviewBar } from "./DevPreview";
import FormReview from "./FormReview";
import type { NoteDoc } from "./NotesPane";
import PatientForm from "./PatientForm";
import ReviewScreen from "./ReviewScreen";
import { FormSaver, hasUnfinished, loadForm, type SaveStatus, type Snapshot } from "./savedForms";
import Stepper from "./Stepper";
import type { ClaimResponse, FormLayout, PatientInput } from "./types";

type Stage =
  | { name: "input" }
  // Step 2 as the form itself: the rows laid onto the blank pages.
  | { name: "form"; claim: ClaimResponse; layout: FormLayout; notes: string; docs: NoteDoc[] }
  // Step 2 as a list of rows: only when the form's pages could not be drawn.
  | { name: "review"; claim: ClaimResponse }
  | { name: "done"; fileName: string }
  | { name: "form-sample" };

// TEMPORARY (DevPreview.tsx): step 2 as the form itself, on a synthetic AIA
// claim. Dev only — a production build drops both the import and the chunk.
const FormReviewSample = import.meta.env.DEV ? lazy(() => import("./preview/FormReviewSample")) : null;

const STEP_OF: Record<Stage["name"], number> = { input: 1, form: 2, review: 2, done: 3, "form-sample": 2 };

/**
 * The PDF claim flow: paste notes, review, download a filled form.
 *
 * No longer the front door. The extension is the product surface now (it fills
 * the insurer's own web form in place), and the site's job is to hand that out
 * — see Landing.tsx. This is kept, and kept working, because not every insurer
 * sends a link: the five acroform/overlay schemas are real forms doctors still
 * receive as PDFs, and this is the only way to use them. It lives at #/app and
 * is not advertised.
 */
/**
 * The door to the claim flow (2026-12-24): a subscriber signed in, or a doctor
 * with a demo code. Anyone else is shown where to sign in or enter one. The
 * server is what enforces it, on every form.
 *
 * Decided once, on arrival: a session or code that ends mid-claim is reported
 * by the form that failed, and never closes the claim being typed.
 *
 * Preview mode skips all of it because it runs on sample data and calls nothing.
 */
export default function ClaimApp() {
  const preview = isPreview();
  const [door, setDoor] = useState<"checking" | "open" | "shut" | "failed">(preview ? "open" : "checking");
  // Set for an account whose forms are saved: its forms, and one to carry on with.
  const [saving, setSaving] = useState(false);
  const [resume, setResume] = useState<Resumed | null>(null);
  const [notice, setNotice] = useState("");
  // The doctor's own name, clinic and signature, for the boxes that ask.
  const [details, setDetails] = useState<DoctorDetails | null>(null);

  useEffect(() => {
    if (preview) return;
    let live = true;
    (async () => {
      try {
        if (hasSession()) {
          const account = await getAccount();
          // Without them the form is still filled; those boxes are just left
          // as the notes had them.
          const found = account ? await getDetails().catch(() => null) : null;
          if (!live) return;
          setDetails(found);
          if (account?.paid) {
            if (account.saves_forms) {
              const query = new URLSearchParams(window.location.search);
              const id = query.get("form");
              if (id) {
                const opened = await openSaved(id).catch((e) => String(e instanceof Error ? e.message : e));
                if (!live) return;
                if (typeof opened === "string") {
                  setNotice(opened);
                  return setDoor("failed");
                }
                setResume(opened);
              } else if (!query.has("new") && (await hasUnfinished().catch(() => false))) {
                // Something was left halfway: show it before starting another.
                if (live) replace("/my-forms");
                return;
              }
              if (!live) return;
              setSaving(true);
            }
            return setDoor("open");
          }
        }
        const open = await demoIsOpen();
        if (live) setDoor(open ? "open" : "shut");
      } catch (e) {
        if (!live) return;
        if (e instanceof DemoCodeError) {
          setNotice(e.message);
          setDoor("shut");
        } else {
          // Unreachable: let the server's answer to the next request decide.
          setDoor("open");
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [preview]);

  if (door === "checking") return null;
  if (door === "shut") return <AccessGate notice={notice} />;
  if (door === "failed") return <Problem title="That form didn't open." message={notice} />;
  return <ClaimFlow details={details} saving={saving} resume={resume} />;
}

/** Move without leaving this screen behind for Back to land on. */
function replace(path: string): void {
  window.history.replaceState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

type Resumed = { snapshot: Snapshot; saver: FormSaver; stage: Stage };

/** A saved form, and the screen it was left on. */
async function openSaved(id: string): Promise<Resumed> {
  const { snapshot, saver } = await loadForm(id);
  const { claim, input, rows, blank, docs } = snapshot;
  if (!claim) return { snapshot, saver, stage: { name: "input" } };
  if (rows) return { snapshot, saver, stage: { name: "review", claim } };
  // The pages are drawn again from the saved PDF rather than kept with it.
  const schema = input.form?.schema ?? null;
  const layout = await getLayout(claim.form_id, schema, schema ? blank : null).catch(() => {
    throw new Error("The form's pages could not be loaded just now. Nothing is lost. Try again in a minute.");
  });
  return { snapshot, saver, stage: { name: "form", claim, layout, notes: input.text, docs } };
}

const EMPTY: Snapshot = {
  input: { screen: 0, mode: null, text: "", name: "", dobText: "", form: null },
  blank: null,
  docs: [],
  claim: null,
  review: null,
  rows: null,
  filled: null,
};

function ClaimFlow({
  details,
  saving,
  resume,
}: {
  details: DoctorDetails | null;
  saving: boolean;
  resume: Resumed | null;
}) {
  // Everything done on this form so far. A ref: it is what gets saved, and
  // changing it draws nothing.
  const snapshot = useRef<Snapshot>(resume?.snapshot ?? EMPTY);
  const saver = useRef<FormSaver | null>(resume?.saver ?? null);
  const [saved, setSaved] = useState<SaveStatus>("idle");

  const record = (change: Partial<Snapshot>) => {
    snapshot.current = { ...snapshot.current, ...change };
    if (!saving) return;
    if (!saver.current) {
      // Nothing about a patient yet: nothing worth coming back to.
      if (!snapshot.current.input.text.trim()) return;
      saver.current = new FormSaver();
      // A reload, or a tab the browser brings back, opens this same form.
      window.history.replaceState(null, "", `/app?form=${saver.current.id}`);
    }
    saver.current.onStatus = setSaved;
    saver.current.update(snapshot.current);
  };

  useEffect(() => {
    if (!saving) return;
    const onHide = () => {
      if (document.visibilityState === "hidden") void saver.current?.flush();
    };
    // The browser asks before closing only while something is still unsaved.
    const onClose = (e: BeforeUnloadEvent) => {
      if (saver.current?.pending) e.preventDefault();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("beforeunload", onClose);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("beforeunload", onClose);
      if (saver.current) {
        saver.current.onStatus = () => undefined;
        void saver.current.flush();
      }
    };
  }, [saving]);

  /**
   * The selected PDF, held for as long as the claim is being worked on: it is
   * filled here in the browser, so this is the only copy the answers go onto.
   */
  const [carried, setCarried] = useState<{
    blankForm: File | null;
    // Only to name the downloaded file "<insurer>_<patient>.pdf". Held in
    // memory with the rest of the claim; never sent.
    insurer?: string | null;
    patientName?: string;
  }>({
    blankForm: resume?.snapshot.blank ?? null,
    insurer: resume?.snapshot.input.form?.insurer,
    patientName: resume?.snapshot.input.name.trim(),
  });

  const [stage, setStage] = useState<Stage>(resume?.stage ?? { name: "input" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // No form list is fetched any more. The doctor sends in the blank form and
  // the server works out what it is — see the header of PatientForm for why
  // the picker went. Connectivity now surfaces on the first thing they try,
  // which is the upload, rather than as a banner about a list they never saw.

  const handleCreate = async (
    formId: string,
    patient: PatientInput,
    form: { schema: unknown | null; blankForm: File | null; insurer?: string | null },
    docs: NoteDoc[] = [],
  ) => {
    setCarried({ blankForm: form.blankForm, insurer: form.insurer, patientName: patient.full_name });
    setBusy(true);
    setError(null);
    try {
      // The picture of the form is fetched beside the mapping, not after it:
      // it carries no patient data and needs no model, so it costs no wait.
      // If it fails (a server that cannot render pages) the claim is still
      // reviewed, as the list of rows.
      const prepared = prepareNote(patient.clinical_text);
      if (prepared.identity.full_name.toLowerCase() !== patient.full_name.toLowerCase() || prepared.identity.dob !== patient.dob)
        throw new Error("The confirmed details differ from the note. Go back and correct the labelled fields.");
      const [claim, layout] = await Promise.all([
        mapClaim(formId, prepared.text, form.schema).then(prepared.restoreClaim),
        getLayout(formId, form.schema, form.schema ? form.blankForm : null).catch(() => null),
      ]);
      record({ claim, review: null, rows: null });
      setStage(
        layout
          ? { name: "form", claim, layout, notes: patient.clinical_text, docs }
          : { name: "review", claim },
      );
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async (
    claim: ClaimResponse,
    values: Record<string, string | boolean | null>,
    signed: string[] = [],
  ) => {
    setBusy(true);
    setError(null);
    try {
      if (!carried.blankForm) throw new Error("Select the blank PDF again.");
      const { fillPdf } = await import("./localPdf");
      const blob = await fillPdf(
        claim,
        values,
        carried.blankForm,
        details?.signature ? { signed, signature: details.signature } : null,
      );
      const fileName = downloadName(carried.insurer, carried.patientName ?? "");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
      record({ filled: new File([blob], fileName, { type: "application/pdf" }) });
      setStage({ name: "done", fileName });
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Let go of this form, saved or not, and face an empty one. */
  const startFresh = () => {
    saver.current = null;
    snapshot.current = EMPTY;
    setSaved("idle");
    setError(null);
    setCarried({ blankForm: null });
    if (saving) window.history.replaceState(null, "", "/app?new=1");
    setStage({ name: "input" });
  };

  // Cancelling deletes what was saved, except a form already finished: that
  // is a record, and goes only from My forms. A delete that fails leaves the
  // form listed there.
  const handleDiscard = () => {
    if (saver.current && !snapshot.current.filled) void saver.current.discard().catch(() => undefined);
    else void saver.current?.flush();
    startFresh();
  };

  const startAnother = () => {
    void saver.current?.flush();
    startFresh();
  };

  // The question flow fills the window itself, and stays mounted while the
  // notes are mapped (10-30s): it shows timed steps meanwhile, and a failure
  // lands back on the last question with everything still typed in.
  // TEMPORARY (DevPreview.tsx): jump between the page's stages.
  const previewBar = isPreview() && (
    <PreviewBar
      items={[
        { label: "questions", onClick: () => setStage({ name: "input" }) },
        { label: "review (sample)", onClick: () => setStage({ name: "form-sample" }) },
        { label: "done", onClick: () => setStage({ name: "done", fileName: "preview_sample_filled.pdf" }) },
      ]}
    />
  );

  const home = saving ? "/my-forms" : undefined;
  const saveNote = saving && <SaveNote status={saved} />;

  if (stage.name === "form-sample" && FormReviewSample) {
    return (
      <>
        <Suspense fallback={null}>
          <FormReviewSample
            onDownload={() => setStage({ name: "done", fileName: "aia_group_hs_claim_filled.pdf" })}
          />
        </Suspense>
        {previewBar}
      </>
    );
  }

  if (stage.name === "form") {
    const { pages, boxes } = claimToReview(stage.claim, stage.layout, details);
    return (
      <>
        <FormReview
          home={home}
          occupied={stage.claim.already_filled}
          pages={pages}
          boxes={boxes}
          notes={stage.notes}
          docs={stage.docs}
          busy={busy}
          error={error}
          signature={details?.signature}
          onDownload={(answers, signed) =>
            handleApprove(stage.claim, reviewToValues(stage.claim, answers), signed)
          }
          initial={snapshot.current.review}
          onChange={(review) => record({ review })}
        />
        {saveNote}
        {previewBar}
      </>
    );
  }

  if (stage.name === "input") {
    return (
      <>
        <PatientForm
          home={home}
          onSubmit={handleCreate}
          busy={busy}
          error={error}
          initial={snapshot.current}
          onDraft={(input, blank, docs) => record({ input, blank, docs })}
        />
        {saveNote}
        {previewBar}
      </>
    );
  }

  return (
    <main>
      {previewBar}
      <Header />
      <Stepper current={STEP_OF[stage.name]} />

      {stage.name === "review" && (
        <ReviewScreen
          claim={stage.claim}
          busy={busy}
          error={error}
          onApprove={(values) => handleApprove(stage.claim, values)}
          onDiscard={handleDiscard}
          initial={snapshot.current.rows}
          onChange={(rows) => record({ rows })}
        />
      )}

      {stage.name === "done" && (
        <div className="card">
          <h2>Done — your form has downloaded</h2>
          <button onClick={startAnother}>Start another claim</button>
        </div>
      )}
      {saveNote}
    </main>
  );
}

const SAVE_WORDS: Record<SaveStatus, string> = {
  idle: "",
  saving: "Saving…",
  saved: "Saved",
  failed: "Not saved. Trying again…",
  conflict: "No longer saving: this form was changed or deleted somewhere else. Open it again from",
};

/** Whether the work is safe to walk away from, and the way back to the rest. */
function SaveNote({ status }: { status: SaveStatus }) {
  return (
    <p className={`save-note is-${status}`}>
      <span role="status">{SAVE_WORDS[status]}</span>
      <a href="/my-forms">My forms</a>
    </p>
  );
}

function Header() {
  return (
    <header>
      <h1>BreezeFill</h1>
      <p>
        Upload the empty insurance form, add your notes, check what's been
        filled in, download it ready to sign.
      </p>
    </header>
  );
}
