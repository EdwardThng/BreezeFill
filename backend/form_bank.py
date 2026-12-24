"""The form bank: schemas derived from uploaded PDFs, kept for the next doctor.

WHY THIS EXISTS, AND WHY IT IS THE ONE PIECE OF SERVER STATE
------------------------------------------------------------

`main.py` opens by saying every route is stateless and that a shared store
would be "a database holding patient data, which is a thing this product says
publicly it does not have". That is still true and this does not change it.

What is stored here is a **blank insurer form** and the schema derived from it.
No patient, no note, no claim, no demographic — a published document that the
insurer hands out to anyone who asks, and a description of where its boxes are.
The rule worth defending was never "no bytes may persist"; it was that nothing
about a patient survives the request that carried it in. That is unchanged, and
`intake_guard` below is what keeps it unchanged: a PDF that already has values
in its fields is somebody's filled claim, and it is refused for banking.

WHY IT IS WORTH THE EXCEPTION
-----------------------------

Deriving a schema costs a model call per page of the form and is the slow,
expensive, error-prone step of the whole upload path. It is also the step whose
answer is identical for every doctor who ever uploads that same form. Banking
it means the second doctor to send in Prudential's medical report waits for
nothing and pays for nothing, and — more to the point — gets a schema that has
already been seen to work rather than a freshly guessed one.

Local development can use a filesystem directory. Production uses a private
Vercel Blob store. Doctor-facing cache failures fall through to inference.
Catalog reads and administrator changes propagate storage failures.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from mapping import FormSchema

logger = logging.getLogger("formfill.bank")

# Everything this module writes lives under one prefix, so the bank can be
# listed, audited and emptied without touching anything else in the store.
BANK_PREFIX = "form-bank/"

BLOB_API = "https://vercel.com/api/blob"
BLOB_API_VERSION = "13"
BLOB_TIMEOUT_SECONDS = 10


class BankKey(str):
    """A content hash of the blank form PDF.

    The key is the PDF's own bytes rather than its filename, and that is the
    property the whole cache rests on: two doctors uploading "claim form.pdf"
    from two different insurers get two different keys, and the same doctor
    re-uploading the identical file gets a hit. A filename would do neither.
    """


def key_for(pdf_bytes: bytes) -> BankKey:
    return BankKey(hashlib.sha256(pdf_bytes).hexdigest()[:32])


FORM_ID_PREFIX = "upload_"


def form_id_for(key: BankKey) -> str:
    """The form_id an uploaded form is known by.

    Carries the WHOLE key, not a shortened one, and that is what keeps the
    upload path stateless. `/map` and `/forms/{id}/pdf` arrive as separate
    requests and may well land on different machines; a form_id the bank key
    can be read back out of means the second machine can find the form without
    anything having been remembered between the two. A truncated id would have
    needed a lookup table, which is server state, which is the thing this
    codebase does not have.

    Prefixed so it can never collide with a hand-authored schema id.
    """
    return f"{FORM_ID_PREFIX}{key}"


def key_from_form_id(form_id: str) -> BankKey | None:
    """The bank key inside an uploaded form's id, or None if it is not one."""
    if not form_id.startswith(FORM_ID_PREFIX):
        return None
    key = form_id[len(FORM_ID_PREFIX) :]
    if not re.fullmatch(r"[0-9a-f]{32}", key):
        return None
    return BankKey(key)


_SAFE_NAME = re.compile(r"[^A-Za-z0-9 ()\-_.]")


def display_name_for(filename: str) -> str:
    """A human name for the picker, from the uploaded filename.

    Sanitised because it is echoed back to the browser and, more importantly,
    because it is written into a schema that gets stored: an uploaded filename
    is attacker-controlled text in the general case.
    """
    name = Path(filename or "").name
    # `.pdf` is a file with NO NAME, not a dotfile with no extension — which is
    # the other way round from how `Path.stem` reads it, and the difference is
    # a picker entry reading "pdf".
    stem = "" if name.startswith(".") and "." not in name[1:] else Path(name).stem
    return (
        _SAFE_NAME.sub("", stem.replace("_", " ")).strip(" .-_")[:80] or "Uploaded form"
    )


class IntakeRefused(Exception):
    """The upload must not be banked. Carries the reason shown to the doctor."""


def intake_guard(already_filled: bool) -> None:
    """The one check that keeps the PHI rule true.

    A blank form is a public document. A filled one is a patient's claim, and
    banking it would put clinical data into shared storage — the exact thing
    every other line of this codebase is arranged to prevent. Refused loudly
    rather than silently skipped, because a doctor who uploaded the wrong file
    needs to know they did.
    """
    if already_filled:
        raise IntakeRefused(
            "That PDF already has answers filled into it, so it is a completed "
            "claim rather than a blank form. Upload the empty form instead — "
            "BreezeFill never stores a patient's claim."
        )


# ---------------------------------------------------------------------------
# Backends
# ---------------------------------------------------------------------------


# Original live intake records used by the PDF review viewer. Keep catalog
# labels separate so inspecting the original JSON always returns its exact bytes.
HISTORICAL_FORMS = {
    "ad14e1c147c67caf3bcb63fb412f94de": ("aia_ghs_claim.pdf", "AIA"),
    "e11f178b85e92757b21c5406ea97cd37": ("ge_ghs_claim.pdf", "Great Eastern"),
}


def historical_files():
    backend = Path(__file__).resolve().parent
    files = {}
    for key, (filename, _) in HISTORICAL_FORMS.items():
        files[key + ".pdf"] = backend.parent / "forms" / filename
        files[key + ".json"] = backend / "historical_forms" / (key + ".json")
    return files


class Bank:
    """Immutable arrivals and mappings. A separate mutable record holds review decisions."""

    history = {}

    def names(self):
        return self.stored_names() | self.history.keys()

    def read(self, name):
        data = self.read_stored(name)
        if data is None and name in self.history:
            return self.history[name].read_bytes()
        return data

    def get_schema(self, key):
        try:
            raw = self.read(f"{key}.json")
            return (
                FormSchema.model_validate_json(raw)
                if raw and self.has_pdf(key)
                else None
            )
        except Exception as exc:
            logger.warning("form bank read failed (%s)", type(exc).__name__)
            return None

    def get_pdf(self, key):
        try:
            return self.read(f"{key}.pdf")
        except Exception:
            logger.warning("form bank PDF unavailable")
            return None

    def arrive(self, key, blank_needed=False):
        data = {"arrived": time.time(), "blank_needed": blank_needed}
        self.write(f"{key}.arrival", json.dumps(data).encode())

    def save(self, key, schema, pdf):
        self.write(f"{key}.pdf", pdf)
        if self.write(f"{key}.json", schema.model_dump_json(indent=2).encode()):
            self.write_summary(key, schema.model_dump(include={"display_name", "insurer", "fill_mode"}))

    def write_summary(self, key, mapping):
        summary = {field: mapping.get(field) for field in ("display_name", "insurer", "fill_mode")}
        self.write(f"{key}.summary", json.dumps(summary).encode())
        return summary

    def put(self, key, schema, pdf_bytes):
        try:
            self.arrive(key)
            record = json.loads(self.read(f"{key}.arrival"))
            if record["blank_needed"] and not schema._confirmed_blank:
                return
            self.save(key, schema, pdf_bytes)
        except Exception:
            logger.warning("form bank write failed")
            try:
                self.write(f"{key}.failed", str(time.time()).encode())
            except Exception:
                logger.error("form bank failure marker unavailable")


class LocalBank(Bank):
    def __init__(self, root):
        self.root = Path(root)

    def has_pdf(self, key):
        return f"{key}.pdf" in self.history or (self.root / f"{key}.pdf").is_file()

    def stored_names(self):
        return {p.name for p in self.root.iterdir()} if self.root.exists() else set()

    def read_stored(self, name):
        try:
            return (self.root / name).read_bytes()
        except FileNotFoundError:
            return None

    def write(self, name, data, overwrite=False):
        self.root.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=self.root, delete=False) as tmp:
            tmp.write(data)
        try:
            if overwrite:
                os.replace(tmp.name, self.root / name)
            else:
                os.link(tmp.name, self.root / name)
            return True
        except FileExistsError:
            return False
        finally:
            Path(tmp.name).unlink(missing_ok=True)


class BlobBank(Bank):
    def __init__(self, token):
        self.token = token
        self.retry_after = 0

    def _call(self, url, *, method, headers, body=None):
        request = urllib.request.Request(
            url,
            data=body,
            method=method,
            headers={
                "Authorization": f"Bearer {self.token}",
                "x-api-version": BLOB_API_VERSION,
                **headers,
            },
        )
        return urllib.request.urlopen(request, timeout=BLOB_TIMEOUT_SECONDS)

    def stored_names(self):
        names = set()
        query = {"prefix": BANK_PREFIX, "limit": 1000}
        while True:
            with self._call(
                f"{BLOB_API}?{urllib.parse.urlencode(query)}", method="GET", headers={}
            ) as response:
                page = json.load(response)
            for item in page["blobs"]:
                if not urllib.parse.urlsplit(item["url"]).hostname.endswith(
                    ".private.blob.vercel-storage.com"
                ):
                    raise OSError("Private Blob store required")
                names.add(item["pathname"].removeprefix(BANK_PREFIX))
            if not page.get("hasMore"):
                return names
            query["cursor"] = page["cursor"]

    def has_pdf(self, key):
        return f"{key}.pdf" in self.history or self._get(f"{key}.pdf", "HEAD") is not None

    def read_stored(self, name):
        return self._get(name, "GET")

    def _get(self, name, method):
        if time.monotonic() < self.retry_after:
            raise OSError("Storage temporarily unavailable")
        try:
            store = (
                self.token.split("_")[3].lower()
                if "_" in self.token
                else "unconfigured"
            )
            url = f"https://{store}.private.blob.vercel-storage.com/{BANK_PREFIX}{name}"
            with self._call(
                url, method=method, headers={"Cache-Control": "no-cache"}
            ) as response:
                return response.read()
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return None
            raise
        except Exception:
            self.retry_after = time.monotonic() + 2
            raise

    def write(self, name, data, overwrite=False):
        headers = {
            "x-vercel-blob-access": "private",
            "x-add-random-suffix": "0",
            "x-cache-control-max-age": "0",
            "x-allow-overwrite": "1" if overwrite else "0",
            "x-content-type": "application/pdf"
            if name.endswith(".pdf")
            else "application/json",
        }
        try:
            query = urllib.parse.urlencode({"pathname": BANK_PREFIX + name})
            with self._call(
                f"{BLOB_API}/?{query}", method="PUT", headers=headers, body=data
            ):
                return True
        except urllib.error.HTTPError as exc:
            if (
                not overwrite
                and exc.code in (400, 409, 412)
                and self.read(name) is not None
            ):
                return False
            raise


class NullBank:
    """No storage at all. Every upload is derived fresh, except the forms whose
    interpretation ships with the code (`history`, empty unless built below)."""

    history = {}

    def get_schema(self, key: BankKey) -> FormSchema | None:
        path = self.history.get(f"{key}.json")
        return FormSchema.model_validate_json(path.read_bytes()) if path else None

    def get_pdf(self, key: BankKey) -> bytes | None:
        path = self.history.get(f"{key}.pdf")
        return path.read_bytes() if path else None

    def put(self, key: BankKey, schema: FormSchema, pdf_bytes: bytes) -> None:
        return None


def build_bank():
    """The bank this deployment uses, decided by environment.

    `BREEZEFILL_FORM_BANK_DIR` wins over Blob so a developer can point the bank
    at a local directory without unsetting a token they need for other things.
    """
    local_dir = os.environ.get("BREEZEFILL_FORM_BANK_DIR")
    if local_dir and os.environ.get("VERCEL_ENV") != "production":
        store = LocalBank(local_dir)
    elif token := os.environ.get("BLOB_READ_WRITE_TOKEN"):
        store = BlobBank(token)
    else:
        store = NullBank()
    store.history = historical_files()
    return store
