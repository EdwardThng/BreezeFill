/**
 * TEMPORARY (with DevPreview.tsx) — the form view on the synthetic AIA claim.
 * Loaded lazily and only on the dev server, so a production build carries
 * neither the sample nor the page images.
 */
import FormReview from "../FormReview";
import { SAMPLE_BOXES, SAMPLE_NOTES, SAMPLE_PAGES } from "./aiaSample";

export default function FormReviewSample({ onDownload }: { onDownload: () => void }) {
  return <FormReview pages={SAMPLE_PAGES} boxes={SAMPLE_BOXES} notes={SAMPLE_NOTES} onDownload={onDownload} />;
}
