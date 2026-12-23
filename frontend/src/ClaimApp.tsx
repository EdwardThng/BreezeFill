import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { hasSession, TrialBanner, TrialOver } from "./Account";
import {
  type Account,
  type DoctorDetails,
  fillPdf,
  getAccount,
  getDetails,
  getLayout,
  getTrialStatus,
  mapClaim,
  SignInRequiredError,
  TrialExhaustedError,
} from "./api";
import { downloadName } from "./downloadName";
import { claimToReview, reviewToValues } from "./claimToReview";
import { isPreview, PreviewBar } from "./DevPreview";
import FormReview from "./FormReview";
import type { NoteDoc } from "./NotesPane";
import PatientForm from "./PatientForm";
import ReviewScreen from "./ReviewScreen";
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
 * The door to the claim flow (2026-12-21): a subscriber signed in, or anyone
 * at all on the free trial — no sign-up. A visitor with no session sees how
 * many of the network's free forms are left; the server is what enforces it.
 *
 * An older email-verified trial account still sees its own count. Preview
 * mode skips all of it because it runs on sample data and calls nothing.
 */
export default function ClaimApp() {
  const preview = isPreview();
  const [signedIn, setSignedIn] = useState(() => !preview && hasSession());
  const [account, setAccount] = useState<Account | null>(null);
  // The doctor's own name, clinic and signature, for the boxes that ask.
  const [details, setDetails] = useState<DoctorDetails | null>(null);
  const [anonymous, setAnonymous] = useState<{ used: number; limit: number } | null>(null);
  const [checked, setChecked] = useState(preview);

  const refresh = useCallback(async () => {
    try {
      const found = hasSession() ? await getAccount() : null;
      setAccount(found);
      setSignedIn(Boolean(found));
      // Without them the form is still filled; those boxes are just left as
      // the notes had them.
      setDetails(found ? await getDetails().catch(() => null) : null);
      setAnonymous(found ? null : await getTrialStatus());
    } catch {
      // Unreachable: let the server's answer to the next request decide.
    } finally {
      setChecked(true);
    }
  }, []);

  useEffect(() => {
    if (!preview) void refresh();
  }, [preview, refresh]);

  if (!checked) return null;

  const trial = signedIn
    ? account && !account.paid
      ? { used: account.trial_used, limit: account.trial_limit }
      : null
    : anonymous;
  return (
    <ClaimFlow
      trial={preview ? null : trial}
      details={details}
      onCounted={refresh}
      onSignedOut={() => {
        setSignedIn(false);
        void refresh();
      }}
    />
  );
}

function ClaimFlow({
  trial,
  details,
  onCounted,
  onSignedOut,
}: {
  trial: { used: number; limit: number } | null;
  details: DoctorDetails | null;
  onCounted: () => void;
  onSignedOut: () => void;
}) {
  /**
   * The uploaded form, held for as long as the claim is being worked on.
   *
   * The server keeps no copy of an uploaded form between requests unless a
   * bank is provisioned, so the schema and the blank PDF travel with the map
   * and the fill. This browser is the only thing that reliably has them, and a
   * doctor who typed in a whole claim should not lose it to a storage
   * decision — which is exactly what `unknown form_id: upload_…` was.
   *
   * Both are null for a form this repo already describes; the server has those.
   */
  const [carried, setCarried] = useState<{
    schema: unknown | null;
    blankForm: File | null;
    // Only to name the downloaded file "<insurer>_<patient>.pdf". Held in
    // memory with the rest of the claim; never sent.
    insurer?: string | null;
    patientName?: string;
  }>({ schema: null, blankForm: null });

  const [stage, setStage] = useState<Stage>({ name: "input" });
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
    setCarried({ ...form, patientName: patient.full_name });
    setBusy(true);
    setError(null);
    try {
      // The picture of the form is fetched beside the mapping, not after it:
      // it carries no patient data and needs no model, so it costs no wait.
      // If it fails (a server that cannot render pages) the claim is still
      // reviewed, as the list of rows.
      const [claim, layout] = await Promise.all([
        mapClaim(formId, patient, form.schema),
        getLayout(formId, form.schema, form.blankForm).catch(() => null),
      ]);
      setStage(
        layout
          ? { name: "form", claim, layout, notes: patient.clinical_text, docs }
          : { name: "review", claim },
      );
      window.scrollTo({ top: 0 });
      if (trial) onCounted();
    } catch (e) {
      if (e instanceof SignInRequiredError) onSignedOut();
      if (e instanceof TrialExhaustedError) onCounted();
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
      const blob = await fillPdf(
        claim.form_id,
        values,
        carried.schema,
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
      setStage({ name: "done", fileName });
      window.scrollTo({ top: 0 });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Discarding needs no request. The server never had a copy — dropping the
  // stage is the whole of it.
  const handleDiscard = () => {
    setError(null);
    setStage({ name: "input" });
  };

  const startAnother = () => {
    // The next claim is a different form as often as not, and a stale blank
    // PDF paired with a fresh schema is refused by the server anyway — it
    // checks the bytes hash to the form the answers were mapped against.
    setCarried({ schema: null, blankForm: null });
    setStage({ name: "input" });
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
        />
        {previewBar}
      </>
    );
  }

  if (stage.name === "input") {
    // Only here, at the start of a new form: a doctor reviewing their third
    // form is not thrown out of it because the count reached three.
    if (trial && trial.used >= trial.limit) return <TrialOver limit={trial.limit} />;
    return (
      <>
        {trial ? <TrialBanner used={trial.used} limit={trial.limit} /> : null}
        <PatientForm onSubmit={handleCreate} busy={busy} error={error} />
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
        />
      )}

      {stage.name === "done" && (
        <div className="card">
          <h2>Done — your form has downloaded</h2>
          <button onClick={startAnother}>Start another claim</button>
        </div>
      )}
    </main>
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
