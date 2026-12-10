"""Time the three waits the PDF claim page shows steps for.

    .venv/bin/python scripts/time_workflows.py [--base http://localhost:8001] [--runs 3]

Needs a backend WITH a key, started in your own terminal (never via `!`):

    export ANTHROPIC_API_KEY=...
    .venv/bin/python -m uvicorn main:app --app-dir backend --port 8001

Synthetic notes and the repo's own blank forms only. A form is made "new" by
appending a comment after %%EOF, which changes its hash and nothing else, so
the server reads it fresh. Nothing is banked locally (NullBank).

Prints median seconds per workflow; those numbers set the step timings in
frontend/src/PatientForm.tsx.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import statistics
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

NOTE = (
    "Synthetic Patient, DOB 14/03/1978. Seen 03/07/2026 with 3 days of sore "
    "throat and fever 38.6. O/E tonsils enlarged with exudate. Dx: acute "
    "tonsillitis. Admitted 04/07/2026 to Ward 7, discharged 06/07/2026. "
    "Treated with IV amoxicillin-clavulanate, then oral for 5 days. No prior "
    "episodes. No relevant past medical history."
)
PATIENT = {
    "full_name": "Synthetic Patient",
    "dob": "1978-03-14",
    "insurer": "",
    "clinical_text": NOTE,
}


def post(base: str, path: str, body: dict) -> tuple[int, float, dict | None]:
    req = urllib.request.Request(
        base + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    start = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=600) as res:
            data = json.loads(res.read() or b"null")
            return res.status, time.perf_counter() - start, data
    except urllib.error.HTTPError as err:
        return err.code, time.perf_counter() - start, None


def fresh(pdf: Path) -> bytes:
    return pdf.read_bytes() + f"\n% timing {uuid.uuid4()}\n".encode()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://localhost:8001")
    ap.add_argument("--runs", type=int, default=3)
    args = ap.parse_args()
    results: dict[str, list[float]] = {}

    def record(name: str, status: int, secs: float) -> None:
        print(f"  {name:<34} {status}  {secs:6.2f}s")
        if status == 200:
            results.setdefault(name, []).append(secs)

    for run in range(args.runs):
        print(f"run {run + 1}")

        known = (ROOT / "forms/aia_ghs_claim.pdf").read_bytes()
        status, secs, _ = post(
            args.base,
            "/forms/known?filename=aia_ghs_claim.pdf",
            {"sha256": hashlib.sha256(known).hexdigest()},
        )
        record("known form check", status, secs)

        for label, pdf in [
            ("new fillable form (3 pages)", ROOT / "forms/aia_ghs_claim.pdf"),
            ("new scanned form (2 pages)", ROOT / "forms/scans_unsupported/aia_group_hs_claim.pdf"),
        ]:
            status, secs, _ = post(
                args.base,
                "/forms/upload",
                {
                    "pdf_base64": base64.b64encode(fresh(pdf)).decode(),
                    "filename": pdf.name,
                    "insurer": None,
                },
            )
            record(label, status, secs)

        status, secs, _ = post(args.base, "/map", {"form_id": "aia_ghs_claim", "patient": PATIENT})
        record("fill the form (map)", status, secs)

    print("\nmedian seconds")
    for name, times in results.items():
        print(f"  {name:<34} {statistics.median(times):6.2f}  (n={len(times)})")


if __name__ == "__main__":
    main()
