"""FastAPI app: map a note onto a form's fields, and fill the form.

**Every route here is stateless.** The server holds nothing between requests —
no claim store, no session, no id to purge — so patient data exists only for
the duration of the request that carried it in. Retention is zero rather than
bounded.

It was not always so. The website used to review on one screen and download
from another, and something had to hold the rows in between: an in-memory
claim store with a one-hour TTL. That store was also the reason this app could
never run on more than one machine — a claim created on machine A 404s when
approve lands on machine B — which made `--ha=false` load-bearing and ruled
out any serverless host.

The extension never needed it (the panel that reviews the rows is the panel
that writes them), and the website does not either: the review screen already
holds every value, so it can send them all to `POST /forms/{id}/pdf` in one
request. Removing the store deleted the retention window, the HA trap and the
purge timer together. Do not reintroduce it — a shared store would be a
database holding patient data, which is a thing this product says publicly it
does not have.

Other rules enforced here:
- No patient data in logs or error messages.
- Nothing patient-related touches disk, ever.
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import zipfile
from collections import Counter
from dataclasses import asdict
from pathlib import Path

import anthropic
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi import Header
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from licence import LicenceError, mint_licence, verify_licence
from accounts import (
    TRIAL_FORM_LIMIT,
    AccountExists,
    AccountsUnavailable,
    AuthError,
    DetailsError,
    NullAccounts,
    TrialExhausted,
    build_accounts,
    clean_details,
    client_ip,
    ip_hash,
    signature_png,
)

from demographics import (
    ParsedDemographics,
    parse_demographics,
    sources_for_labels,
)
from mapping import (
    FormField,
    FormSchema,
    MappingError,
    assemble_claim,
    assemble_redacted,
    llm_sweep,
    load_form_schema,
    map_fields,
    MappedField,
)
from form_bank import (
    IntakeRefused,
    build_bank,
    display_name_for,
    form_id_for,
    intake_guard,
    key_for,
    key_from_form_id,
)
from form_intake import IntakeError, derive_schema, insurer_for_form, probe_pdf, refusal_for
from note_intake import NoteIntakeError, extract_note_text
from vision_intake import derive_overlay_schema, vision_available
from overlay_fill import OverlayFillError, overlay_fill, stamp_signature
from form_layout import SignatureError, form_layout, overlay_plan, signature_boxes
from pdf_fill import PdfFillError, fill_pdf
from redaction import PatientRecord, redact, scrub_patterns
from redaction import _pass2_patterns, _pass3_llm_sweep

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = Path(__file__).resolve().parent / "schemas"
FRONTEND_DIR = REPO_ROOT / "frontend" / "dist"

# Exception *types* only ever reach this. See _review_rows: a message or
# traceback can quote the clinical text that caused it.
logger = logging.getLogger("formfill")

app = FastAPI(title="FormFill", version="0.1.0")
# Comma-separated list of extra allowed origins, e.g. the deployed frontend URL.
_extra_origins = [
    o.strip()
    for o in os.environ.get("FORMFILL_ALLOWED_ORIGINS", "").split(",")
    if o.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173", *_extra_origins],
    # The extension calls from chrome-extension://<id>, and the id is only
    # stable once the extension is packed or pinned with a manifest key — a
    # dev-mode load gets a different one on every machine. Note this is not an
    # access control and must not be mistaken for one: CORS is enforced by
    # browsers, and anything that is not a browser ignores it entirely.
    allow_origin_regex=r"chrome-extension://[a-p]{32}",
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Form schema registry
# ---------------------------------------------------------------------------


def _load_schemas() -> dict[str, FormSchema]:
    schemas: dict[str, FormSchema] = {}
    for path in sorted(SCHEMAS_DIR.glob("*.json")):
        schema = load_form_schema(path)
        schemas[schema.form_id] = schema
    return schemas


FORM_SCHEMAS = _load_schemas()


def _curated_by_pdf() -> dict[str, str]:
    """sha of a hand-authored form's PDF -> its form_id.

    The website's upload flow has no form picker any more: the doctor sends the
    blank form itself and the server works out what it is. Without this, a
    doctor uploading the AIA GHS claim would get 98 boxes derived from scratch
    where a hand-written schema already describes the 24 that matter, with the
    descriptions someone wrote by hand ("the date the patient FIRST consulted
    this doctor for this condition, not the latest visit").

    So the curated schemas are checked first, by the PDF's own bytes. A doctor
    who happens to hold the same file the repo does gets the better schema and
    never learns there was a choice.
    """
    found: dict[str, str] = {}
    for schema in FORM_SCHEMAS.values():
        if not schema.pdf_path:
            continue
        path = REPO_ROOT / schema.pdf_path
        try:
            found[key_for(path.read_bytes())] = schema.form_id
        except OSError:
            # A schema pointing at a PDF that is not in this checkout is a
            # packaging problem, not a request-time one. Skipped rather than
            # fatal: every other form still works.
            logger.warning("curated form PDF missing for %s", schema.form_id)
    return found


CURATED_BY_PDF = _curated_by_pdf()

# The bank of schemas derived from uploaded forms. Built once and held, because
# the Blob backend lists itself on first use and re-listing per request would
# turn one slow call into one per field. Tests replace it outright.
_BANK = None


def bank():
    global _BANK
    if _BANK is None:
        _BANK = build_bank()
    return _BANK


# Doctor accounts and the trial (Supabase). Built once, like the bank; tests
# replace it outright. NullAccounts when unconfigured, which fails closed.
_ACCOUNTS = None


def accounts_store():
    global _ACCOUNTS
    if _ACCOUNTS is None:
        _ACCOUNTS = build_accounts()
    return _ACCOUNTS


def _get_schema(form_id: str, carried: FormSchema | None = None) -> FormSchema:
    """A form by id — carried by the caller, hand-authored, or banked.

    THE ORDER MATTERS, AND THE FIRST ENTRY IS THE FIX FOR A LIVE BUG.

    `carried` is the schema the client was handed by `/forms/upload` and sent
    back. It wins for an uploaded form because it is the only source that
    cannot go missing: on 2026-08-18 a doctor uploaded a form, filled in the
    notes, and got `unknown form_id: upload_9868ee…` — the server had derived
    that schema, returned an id for it, and then thrown it away, because the
    bank was a `NullBank` and `put()` did nothing.

    The bug underneath was not the unprovisioned store. It was that the bank
    had been made load-bearing for CORRECTNESS when it is only ever a speed
    cache: a Blob outage, an eviction, or a store nobody created all produce
    the same 404 in the middle of a claim. A schema the client is holding
    cannot be evicted, and this is the same shape `/map-redacted` already uses,
    where the browser sends the page's fields and the server builds a schema
    for one request.

    A carried schema is only honoured for an `upload_*` id. The hand-authored
    forms are described in this repository and a caller does not get to
    redefine what `aia_ghs_claim` means.
    """
    if carried is not None and key_from_form_id(form_id) is not None:
        # The carried copy is the CLIENT'S word, so it may describe the boxes
        # and nothing else. In particular it may not say where the blank PDF
        # is: `_blank_form_bytes` opens a non-bank pdf_path off this checkout,
        # and "../../" from there is any PDF the process can read, served back
        # rendered or filled. Every upload is written with exactly this id and
        # this path, so anything else was edited after it left the server.
        key = key_from_form_id(form_id)
        if carried.form_id != form_id or carried.pdf_path != f"bank://{key}.pdf":
            raise HTTPException(
                status_code=422, detail="That form's description does not match the form."
            )
        return carried

    schema = FORM_SCHEMAS.get(form_id)
    if schema is not None:
        return schema

    key = key_from_form_id(form_id)
    if key is not None:
        banked = bank().get_schema(key)
        if banked is not None:
            return banked

    raise HTTPException(
        status_code=404,
        detail=(
            f"unknown form_id: {form_id}. If you uploaded this form, send it "
            "again — the server keeps no copy of an uploaded form between "
            "requests unless it was banked."
        ),
    )


# ---------------------------------------------------------------------------
# Request/response models
# ---------------------------------------------------------------------------


class CreateClaimRequest(BaseModel):
    form_id: str
    patient: PatientRecord
    # The schema the client was handed by /forms/upload, sent back. Only
    # honoured for an `upload_*` id — see _get_schema for why it wins there.
    schema_: FormSchema | None = Field(default=None, alias="schema")


class MapResponse(BaseModel):
    """The review rows. No id, because there is nothing to refer back to —
    the caller holds these until it is ready to fill something with them."""

    form_id: str
    fields: list[MappedField]


class ParseRequest(BaseModel):
    text: str
    # The name the doctor typed before pasting anything.
    #
    # Not a hint and not an answer to be improved on: it is what turns finding
    # the name in the block from a guess into a check. The panel asks for it
    # first precisely because redaction cannot find a name by shape, so it is
    # always known by the time a paste exists — and with it in hand, the piece
    # of a header that is the patient is the piece that equals it, and the
    # piece next to it belongs to somebody else.
    #
    # Optional, because a caller that is not the panel may not have one. Then
    # the parser falls back to reading a name out of the block, under the
    # fences in `_looks_like_a_name`.
    full_name: str = ""


class LiveField(BaseModel):
    """One control read off the page in front of the doctor.

    Not only for a page nobody has a schema for any more. The panel maps the
    live page every time and enriches each control with the matching schema
    field where one exists, so a single request can carry both — a question
    the bank describes, and the one next to it that it does not.
    """

    label: str
    # The DOM's own type, normalised below. Anything unrecognised is text.
    type: str = "text"
    # The instruction from the schema field that matched this control, when one
    # did. This is the whole difference between a page's own wording ("7. When
    # did the patient first consult you") and the instruction a colleague would
    # be given ("the date the patient FIRST consulted this doctor for this
    # condition, not the latest visit"). Absent means no schema claimed this
    # control and its label is all there is.
    description: str | None = None
    # The answers the control accepts, read off the control itself. Empty for a
    # free-text box, and empty when the browser withheld the list because it
    # looked like claim data rather than choices.
    options: list[str] = []
    # Which repeating entry this control belongs to, 1-based, or None.
    #
    # A question the doctor can answer several times renders as repeated
    # containers, one per entry, each holding the same sub-questions. The
    # index comes from the DOM's shape, never from the sub-header naming the
    # entry — that is prose, and prose is unreadable by rule because a name
    # has no shape for the scrubber to find.
    #
    # Nothing here knows what the question is ABOUT. The mechanism is purely
    # structural and must stay that way: no clinical vocabulary belongs in it.
    instance: int | None = None


class MapRedactedRequest(BaseModel):
    """A page's questions, and a note this server was never trusted with.

    The extension redacts in the browser now, so what arrives here is already
    `[PATIENT] presents with…`. There is no PatientRecord on this request and
    there is nowhere to put one: the name, NRIC, date of birth, phone, address
    and policy number never leave the tab, and the map from token back to real
    value never leaves it either.

    What that costs the server is the ability to fill a demographic field or to
    re-merge an answer, and both jobs move to the caller. What it buys is that
    a log, a crash dump or a future misconfiguration here cannot contain a
    patient's name, because one was never received.
    """

    fields: list[LiveField]
    # Redacted before it was sent. Scrubbed again on arrival — see the route.
    redacted_text: str


class MapLiveRequest(BaseModel):
    fields: list[LiveField]
    patient: PatientRecord


class FillPdfRequest(BaseModel):
    """The doctor's final values, keyed by field_id.

    Every field the caller wants filled must be here. There is no server-side
    copy to fall back on — that is the point — so an omitted field is a blank
    one. The review screen already holds every row, so it sends every row.
    """

    values: dict[str, str | bool | None] = {}
    # The schema the client was handed by /forms/upload, sent back.
    schema_: FormSchema | None = Field(default=None, alias="schema")
    # The blank form itself, for an uploaded form the bank does not hold. The
    # browser still has the file the doctor chose, and re-sending it is the
    # difference between a fill that works without any storage and one that
    # depends on it. Ignored for a form this repo or the bank can open.
    pdf_base64: str | None = None
    # The signature boxes the doctor clicked, and their signature (base64 PNG).
    # Sent by the browser, never looked up here: a form is signed because a box
    # on it was clicked, not because an account holds a signature.
    signed: list[str] = []
    signature: str | None = None


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@app.get("/forms")
def list_forms() -> list[dict]:
    """Forms offered in the picker — internal fixtures are excluded.

    FORMFILL_SHOW_INTERNAL=1 puts them back, which is the only way to reach a
    test schema from the extension: the panel fills the picker from this
    endpoint and has no other way to name a form. Read per request rather than
    at import so a test can toggle it, and unset in every environment a doctor
    will ever touch — a fake form in the picker is a form someone can file.
    """
    show_internal = bool(os.environ.get("FORMFILL_SHOW_INTERNAL"))
    return [
        {
            "form_id": s.form_id,
            "display_name": s.display_name or s.form_id,
            "insurer": s.insurer or "",
            # The extension matches the tab's host against these so the doctor
            # is not asked which form they are looking at.
            "hosts": s.hosts,
            "fields": [
                {
                    "id": f.id,
                    "type": f.type,
                    "source": f.source,
                    "label": f.display_label,
                    "description": f.description,
                    # Identification is scored per step, because a wizard only
                    # ever has one step in the DOM: a schema whose fields are
                    # spread over four of them would otherwise score against a
                    # page carrying a quarter of them and be dismissed as the
                    # wrong form. Absent for a form that shows everything at
                    # once, which then scores as one group — today's behaviour.
                    "step": f.step,
                }
                for f in s.fields
            ],
        }
        for s in FORM_SCHEMAS.values()
        if show_internal or not s.internal
    ]


@app.post("/parse", response_model=ParsedDemographics)
def parse_paste(request: ParseRequest) -> ParsedDemographics:
    """One pasted block -> a draft of the demographic fields.

    Patterns only, no model — see demographics.py for why that is the privacy
    model rather than a preference. Nothing is stored and nothing is logged:
    this is the one place the server sees the paste before redaction has a
    dictionary to work with, so it holds it for exactly the length of the
    call. The doctor corrects the result before it is used for anything.

    It lives on the server rather than in the panel so that there is one
    definition of what an NRIC looks like. A JavaScript copy of redaction.py's
    patterns that drifted from the Python one is a leak, and the same reasoning
    keeps redaction itself server-side today.
    """
    return parse_demographics(request.text, known_name=request.full_name)


def _review_rows(
    schema: FormSchema, patient: PatientRecord, *, website: bool = False
) -> list[MappedField]:
    """redact -> map -> re-merge. The shared middle of both fill targets.

    Kept as one function on purpose: the redaction step is the guardrail, and
    a second caller that reimplemented this is exactly how a path that skips
    redaction gets introduced.
    """
    sweep = None if os.environ.get("FORMFILL_DISABLE_SWEEP") else llm_sweep
    try:
        result = redact(patient, llm_sweep=sweep)
        answers = map_fields(schema, result.redacted_text)
    except MappingError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except (anthropic.APIError, anthropic.APIConnectionError) as exc:
        # Generic detail on purpose: no clinical text in errors or logs.
        raise HTTPException(status_code=502, detail="LLM call failed") from exc
    except Exception as exc:
        # Anything else at the LLM boundary must still leave as an
        # HTTPException. A missing or malformed API key raises a plain
        # TypeError from the SDK ("Could not resolve authentication method"),
        # which is not an anthropic.APIError — and an uncaught exception is
        # rendered by Starlette's error handler, which sits OUTSIDE the CORS
        # middleware. The response then carries no CORS headers at all, so the
        # browser reports an opaque "Failed to fetch" with no status code and
        # the extension cannot tell a server crash from a dead host.
        #
        # Log the exception's type and nothing else: a message or traceback can
        # quote the input that caused it, and the input here is clinical text.
        logger.error("mapping failed: %s", type(exc).__name__)
        if not os.environ.get("ANTHROPIC_API_KEY"):
            raise HTTPException(
                status_code=503,
                detail="This server has no ANTHROPIC_API_KEY configured.",
            ) from exc
        raise HTTPException(status_code=502, detail="LLM call failed") from exc

    # The website's two differences, both about where its input came from:
    # the date of birth was picked from a calendar, so it cannot be the wrong
    # way round; and its review page proposes each unmentioned yes/no
    # question's default, held for a click.
    return assemble_claim(
        schema,
        patient,
        answers,
        result.redaction_map,
        dob_from_picker=website,
        defaults=website,
    )


@app.post("/map", response_model=MapResponse)
def map_claim(
    request: CreateClaimRequest,
    http_request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
) -> MapResponse:
    """Stateless mapping, for the browser extension.

    The PDF path needs a server-side claim because the doctor reviews on one
    page and downloads from another, so something must hold the rows in
    between. The extension has no such gap: the panel that receives these rows
    is the same surface that reviews them and the same surface that writes them
    into the portal, all in the doctor's browser.

    So this endpoint stores nothing. There is no claim id, nothing to purge,
    and no window during which the server holds a half-finished claim. The
    request is handled and forgotten; retention is zero rather than one hour.
    """
    # Gated with the other two model routes. A gate on one door is not a gate:
    # this one spends exactly the same money, and `curl` reaches it identically.
    # The website's gate also admits a trial session, which spends one of its
    # three forms here — and gets it back if the mapping fails.
    access = _website_access(authorization)
    schema = _get_schema(request.form_id, request.schema_)
    claimed = _claim_trial(access, "map", http_request, response)
    try:
        rows = _review_rows(schema, request.patient, website=True)
    except BaseException:
        _release_trial(claimed)
        raise
    return MapResponse(form_id=schema.form_id, fields=rows)


# The structured-output grammar has a bounded total size, and a live page can
# carry far more controls than any insurer form has questions. Refused rather
# than truncated: a silently dropped field looks exactly like a field the model
# had nothing to say about.
MAX_LIVE_FIELDS = 50


# ---------------------------------------------------------------------------
# The licence gate
# ---------------------------------------------------------------------------
#
# WHERE THE GATE HAD TO GO. The Chrome Web Store listing is public, so anyone can
# install the extension — and gating the download is not available: Chrome blocks
# self-hosted CRX outside enterprise policy, and an unlisted item is still
# installable by anyone with the link. Worse, the extension is not the only
# client: `curl` reaches this route just as well, and the CORS regex above says
# in its own comment that it is not an access control. So the gate sits on the
# calls that spend money on the model, which is the only place it cannot be
# walked around.
#
# OFF BY DEFAULT, and that is not caution — it is a requirement. Every install
# already in a doctor's browser is unlicensed by definition, and Chrome's terms
# say you may not collect future charges from users for copies they were allowed
# to download for free. So the flag stays unset until the paid tier exists, and
# turning it on is a decision about grandfathering rather than a deploy step.


def _require_licence(authorization: str | None) -> None:
    """Refuse a request that carries no valid licence, when the gate is on.

    Fails CLOSED in every direction. A missing header, a malformed token, an
    expired one, a forged one and a deploy that forgot the signing secret all
    reach the same 402 — because the alternative to failing closed on a
    misconfiguration is a gate that looks installed and is not.
    """
    if not os.environ.get("FORMFILL_REQUIRE_LICENCE"):
        return

    token = ""
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()

    try:
        verify_licence(token, os.environ.get("FORMFILL_LICENCE_SECRET", ""))
    except LicenceError:
        # One sentence, no cause, and never the token. A refusal detailed enough
        # to debug a forgery is detailed enough to guide one, and an error body
        # is the one place a credential gets pasted into a bug report. The owner
        # looks the subscription up in Stripe; the doctor gets a code.
        #
        # NOT logged, for the same reason. `logger.error("bad licence %s", token)`
        # is the obvious line to add here and it puts a live credential in a
        # Vercel log.
        raise HTTPException(
            status_code=402,
            detail="This copy of BreezeFill has no active subscription.",
        ) from None


# ---------------------------------------------------------------------------
# The website gate: a paid licence, a paid account, or a trial session
# ---------------------------------------------------------------------------
#
# The website's model routes (/map, /forms/upload) take one of three bearers:
#
#   - a licence token, exactly as the extension sends it. Never counted.
#   - a paid account's Supabase token. Never counted; Stripe is asked whether
#     the subscription is live, because this path skips the licence's expiry.
#   - a trial account's Supabase token. Each form mapped spends one of
#     TRIAL_FORM_LIMIT, counted against the verified email in the database —
#     which is what makes the count survive a closed tab or another day.
#
# OFF unless FORMFILL_REQUIRE_ACCOUNT is set, and then FAILS CLOSED: no bearer
# is 401, Supabase unconfigured or down is 503. With it off, the routes keep the
# licence gate they had (itself off unless FORMFILL_REQUIRE_LICENCE is set).
# The extension never reaches this: it calls /map-redacted, whose gate is
# unchanged.


class _Access(BaseModel):
    user_id: str | None = None  # set only for a trial session
    # No credential at all: the anonymous trial (2026-12-21), counted per
    # network by a keyed hash of the IP. No sign-up, no download.
    anonymous: bool = False


def _bearer(authorization: str | None) -> str:
    if authorization and authorization.lower().startswith("bearer "):
        return authorization[7:].strip()
    return ""


def _subscription_active(subscription_id: str) -> bool:
    stripe_sdk = _stripe()
    try:
        subscription = stripe_sdk.Subscription.retrieve(subscription_id)
    except Exception as exc:  # noqa: BLE001
        logger.error("stripe subscription lookup failed: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Could not check the subscription.") from None
    return subscription.get("status") in {"active", "trialing"}


def _website_access(authorization: str | None) -> _Access:
    if not os.environ.get("FORMFILL_REQUIRE_ACCOUNT"):
        _require_licence(authorization)
        return _Access()

    token = _bearer(authorization)
    if not token:
        return _Access(anonymous=True)

    secret = os.environ.get("FORMFILL_LICENCE_SECRET", "")
    if secret:
        try:
            verify_licence(token, secret)
            return _Access()
        except LicenceError:
            pass  # not a licence; try it as a session

    store = accounts_store()
    try:
        user = store.user_for_token(token)
        profile = store.profile(user.id)
    except AuthError:
        raise HTTPException(status_code=401, detail="Sign in, or start a free trial.") from None
    except AccountsUnavailable:
        raise HTTPException(status_code=503, detail="Accounts are unavailable just now.") from None

    # Master access (the owner's account only): never counted, no Stripe.
    if profile is not None and profile.unlimited:
        return _Access()
    if profile is not None and profile.subscription_id:
        if _subscription_active(profile.subscription_id):
            return _Access()
        raise HTTPException(status_code=402, detail={
            "code": "subscription_inactive",
            "message": "Your subscription is not active.",
        })
    return _Access(user_id=user.id)


def _claim_trial(access: _Access, kind: str, http_request: Request, response: Response):
    """Spend one trial use, or refuse with 402. None when nothing was spent."""
    if access.user_id is None and not access.anonymous:
        return None
    store = accounts_store()
    try:
        digest = _ip_digest(http_request)
        if access.anonymous:
            used = store.claim_anon_trial(digest, kind)
        else:
            used = store.claim_trial(access.user_id, digest, kind)
    except TrialExhausted as exc:
        message = (
            f"You have used your {TRIAL_FORM_LIMIT} free forms."
            if exc.reason == "user" or access.anonymous
            else "This network has used up its free trials."
        )
        raise HTTPException(status_code=402, detail={
            "code": "trial_exhausted", "reason": exc.reason, "message": message,
        }) from None
    except AccountsUnavailable:
        raise HTTPException(status_code=503, detail="Accounts are unavailable just now.") from None
    if kind == "map":
        response.headers["X-Trial-Used"] = str(used)
        response.headers["X-Trial-Limit"] = str(TRIAL_FORM_LIMIT)
    if access.anonymous:
        return ("anon", digest, kind)
    return ("user", access.user_id, kind)


def _ip_digest(http_request: Request) -> str:
    return ip_hash(
        client_ip(http_request.headers, http_request.client.host if http_request.client else ""),
        os.environ.get("FORMFILL_IP_SECRET") or os.environ.get("FORMFILL_LICENCE_SECRET", ""),
    )


def _release_trial(claimed) -> None:
    if claimed is None:
        return
    who, key, kind = claimed
    try:
        if who == "anon":
            accounts_store().release_anon_trial(key, kind)
        else:
            accounts_store().release_trial(key, kind)
    except Exception as exc:  # noqa: BLE001 - best effort; the error the doctor sees is the original
        logger.error("trial release failed: %s", type(exc).__name__)


def _slug(label: str, taken: set[str]) -> str:
    """A field id from a label. Must be stable and unique — these become the
    enum the model answers against."""
    base = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:40] or "field"
    candidate, n = base, 2
    while candidate in taken:
        candidate, n = f"{base}_{n}", n + 1
    taken.add(candidate)
    return candidate


def _entry_label(field: LiveField) -> str:
    """The control's label, qualified by which repeating entry it belongs to.

    A sub-question repeats once per entry, so on a page with three entries the
    bare label names three different controls. That breaks two
    things at once: `_slug` would collide the ids the model answers against,
    and the matcher would call every one of them ambiguous and fill none.

    The qualifier is a NUMBER, synthesised here from the DOM's shape. It is
    deliberately not the sub-header the doctor reads on screen — that heading
    is prose, and prose is the one surface learn mode may not read, because a
    name has no shape for the scrubber to catch.
    """
    if field.instance is None:
        return field.label
    return f"{field.label} (entry {field.instance})"


def _live_sources(fields: list[LiveField]) -> list[str]:
    """Which of the page's controls are asking for a demographic, by index.

    Without this every live control was `source="llm"`, and the consequence was
    not a weaker answer but no answer at all. The demographics are exactly what
    redaction strips out first, so the model reads `[PATIENT]` and `[NRIC]` and
    correctly reports `missing` — while the value sat in the PatientRecord the
    whole time, typed by the doctor two steps earlier. The patient's name is
    the clearest case: it is required at step 1, so it is ALWAYS known, and it
    was the one field guaranteed to be left blank.

    The two rules that decide it live in `sources_for_labels`, shared with the
    uploaded-PDF intake path so a refusal cannot exist on one route and not the
    other. The rule this function adds on top is the one that is specific to a
    live page:

    - **A repeating entry is never demographic.** `instance` means the question
      is asked once per entry — several dependants, several admissions — and
      one patient record cannot answer the second one. Passing `None` for those
      is how that is said to the shared helper.
    """
    return sources_for_labels(
        [None if field.instance is not None else field.label for field in fields]
    )


def _live_schema(fields: list[LiveField]) -> FormSchema:
    """The page's controls, as a schema for one request only.

    Each field is as strong as the evidence behind it, and the two cases are
    genuinely different:

    - A control a schema field matched arrives with that field's
      `description` — the instruction a colleague would be given ("the date
      the patient FIRST consulted this doctor for this condition, not the
      latest visit"). This is as good as the schema path, because it *is* the
      schema, applied to the control actually on screen.
    - A control nothing matched has only the question as the page words it.
      Weaker, unavoidably, and it is why a draft schema is still offered
      afterwards: the second claim on this form should be better informed than
      the first.

    Mixing them in one request is the point. The alternative — refusing the
    whole page because the bank does not describe all of it — leaves the
    doctor filling by hand a form the product could have half-filled
    correctly, and they have to submit it either way.
    """
    taken: set[str] = set()
    # A grouped question is a checkbox-typed field carrying options, and
    # `_coerce_answer` consults options before type — so the model answers with
    # the option's own wording rather than true/false. A lone checkbox has no
    # options and stays a plain boolean toggle.
    types = {
        "checkbox": "checkbox",
        "radio-group": "checkbox",
        "checkbox-group": "checkbox",
        "date": "date",
    }
    sources = _live_sources(fields)

    return FormSchema(
        form_id="__live__",
        fill_mode="web",
        fields=[
            FormField(
                id=_slug(_entry_label(field), taken),
                type=types.get(field.type.lower(), "text"),
                source=sources[index],
                # Scrubbed a second time. The extension already ran the same
                # patterns before this left the browser; a label reaches the
                # model only if both passes missed it.
                label=scrub_patterns(_entry_label(field)),
                # The schema's instruction when there is one, the page's own
                # words when there is not. Scrubbed either way: a description
                # is authored in this repo and needs no cleaning, but the
                # merge that fills this in runs in the panel, and a bug there
                # that let page text through would otherwise reach the model
                # unscrubbed.
                description=scrub_patterns(field.description or field.label),
                # Constrains the answer to something the control will accept,
                # exactly as an authored schema's options do — and these come
                # from the control itself, so they cannot be out of date.
                options=[scrub_patterns(o) for o in field.options if o.strip()],
            )
            for index, field in enumerate(fields)
            if field.label.strip()
        ],
    )


@app.post("/map-redacted", response_model=MapResponse)
def map_redacted(
    request: MapRedactedRequest,
    http_request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
    x_breezefill_trial: str | None = Header(default=None),
) -> MapResponse:
    """Map a note this server was never given the identifiers for.

    The route the extension uses. The browser parsed the demographics, built
    the redaction dictionary and applied it before sending, so what arrives is
    already tokenised and there is no PatientRecord to accompany it.

    THE SERVER REDACTS AGAIN ANYWAY, and the second pass is not ceremony. It
    is the backstop for the one real risk in moving redaction into the browser:
    a pattern the JavaScript copy misses. If that happens, the identifier
    reaches this process — which is a bug — but it does not reach the model,
    which is the difference between a defect and a disclosure. Both passes read
    the same shapes out of extension/privacy/patterns.json, so the backstop can
    only fail in the same way the browser did if somebody edits one file.

    Nothing found by either pass is returned. The map built here is a local
    variable for the length of one request; the caller's own map is the only
    one that can turn a token back into a name, and it is in their tab.
    """
    # Before anything else, and before any model call: this is the route that
    # spends money, so it is the route the gate is on. Inert unless
    # FORMFILL_REQUIRE_LICENCE is set.
    #
    # The one exception: the free trial on breezefill.com/try runs this same
    # panel in a web page and says so with X-BreezeFill-Trial. That request is
    # counted against the network's TRIAL_FORM_LIMIT instead of being asked
    # for a licence. The installed extension never sends the header, so it is
    # neither counted nor limited by this.
    # A real licence (a subscriber, or the owner's master key) is never
    # counted; anything else on a trial request is.
    trial = bool(x_breezefill_trial) and not _is_licence(_bearer(authorization))
    if not trial:
        _require_licence(authorization)

    schema = _live_schema(request.fields)
    if not schema.fields:
        raise HTTPException(status_code=422, detail="no labelled fields on this page")
    if len(schema.fields) > MAX_LIVE_FIELDS:
        raise HTTPException(
            status_code=413,
            detail=f"too many fields to map in one call ({len(schema.fields)} > {MAX_LIVE_FIELDS})",
        )

    # A trial form is claimed once the request is known to be mappable and
    # before the first model call (the sweep) it pays for; every failure
    # below gives it back.
    claimed = (
        _claim_trial(_Access(anonymous=True), "map", http_request, response) if trial else None
    )

    # Backstop, then the sweep. The map is deliberately discarded: an entry in
    # it is an identifier the browser missed, and handing those back would put
    # them on the wire a second time to no purpose.
    backstop: dict[str, str] = {}
    try:
        text = _pass2_patterns(request.redacted_text, backstop)
        if not os.environ.get("FORMFILL_DISABLE_SWEEP"):
            text = _pass3_llm_sweep(text, backstop, llm_sweep)
    except BaseException:
        _release_trial(claimed)
        raise

    try:
        answers = map_fields(schema, text)
    except MappingError as exc:
        _release_trial(claimed)
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except (anthropic.APIError, anthropic.APIConnectionError) as exc:
        _release_trial(claimed)
        raise HTTPException(status_code=502, detail="LLM call failed") from exc
    except Exception as exc:
        _release_trial(claimed)
        # Same reasoning as _review_rows: the type only, never the message,
        # and always an HTTPException so the response keeps its CORS headers.
        logger.error("mapping failed: %s", type(exc).__name__)
        if not os.environ.get("ANTHROPIC_API_KEY"):
            raise HTTPException(
                status_code=503,
                detail="This server has no ANTHROPIC_API_KEY configured.",
            ) from exc
        raise HTTPException(status_code=502, detail="LLM call failed") from exc

    return MapResponse(form_id=schema.form_id, fields=assemble_redacted(schema, answers))


@app.post("/map-live", response_model=MapResponse)
def map_live(
    request: MapLiveRequest,
    authorization: str | None = Header(default=None),
) -> MapResponse:
    """Map against the page's own controls, with no schema at all.

    The fallback for a form the bank does not have. Same redaction, same review
    rows, same confirm-before-write: what changes is only where the field list
    came from, and therefore how much the model knows about each question.

    The cost is real and was accepted deliberately: **page structure becomes an
    LLM input on every claim mapped this way**, which the schema path avoids
    entirely. Labels are scrubbed twice before they get here, but the scrubber
    finds identifiers by shape and a name has none — so a portal that renders
    the patient's name into a field label defeats it. Prefer a schema; this
    exists so that an unknown form is fillable at all, and so that filling one
    produces the schema that replaces it.
    """
    # The third model route, gated with the other two. No client calls this one
    # any more — the panel moved to /map-redacted — but it is still reachable and
    # still spends the same money, which makes it the door a gate on the other
    # two would have left open.
    _require_licence(authorization)

    schema = _live_schema(request.fields)
    if not schema.fields:
        raise HTTPException(status_code=422, detail="no labelled fields on this page")
    if len(schema.fields) > MAX_LIVE_FIELDS:
        # 413 rather than another 422, so the panel can tell these two apart
        # without reading the body. It must not read the body: FastAPI's own
        # validation failures are also 422 and quote the offending input, and
        # the input here includes the clinical text. A status code carries no
        # payload, which is the whole point of keying messages on one.
        raise HTTPException(
            status_code=413,
            detail=f"too many fields to map in one call ({len(schema.fields)} > {MAX_LIVE_FIELDS})",
        )
    return MapResponse(form_id=schema.form_id, fields=_review_rows(schema, request.patient))


def _blank_form_bytes(schema: FormSchema, carried: str | None = None) -> str | bytes:
    """Where this form's blank PDF actually is: a path, or the bytes themselves.

    A hand-authored form is a file in this checkout. An uploaded one is not: it
    lives in the bank, or — when the caller sent it back — in this request.

    The carried copy is checked FIRST for an uploaded form, for the same reason
    the carried schema is (see `_get_schema`): the browser still has the file
    the doctor chose, and a fill that works with no storage at all beats one
    that depends on a store being provisioned and reachable.

    Resolved to bytes rather than written out — a serverless filesystem is the
    wrong place to put a file the request is about to finish with, and the fill
    layers take bytes for this reason.
    """
    banked_key = key_from_form_id(schema.form_id)
    if banked_key is None or not schema.pdf_path.startswith("bank://"):
        return str((REPO_ROOT / schema.pdf_path).resolve())

    if carried:
        import base64
        import binascii

        try:
            data = base64.b64decode(carried, validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(
                status_code=422, detail="That form was not readable."
            ) from None
        # The key IS the content hash, so this proves the bytes are the form
        # the schema was derived from. Without the check a caller could pair
        # one form's boxes with another form's pages, and an overlay fill would
        # stamp answers at coordinates measured on a different document.
        if key_for(data) != banked_key:
            raise HTTPException(
                status_code=422,
                detail="That PDF is not the form these answers were mapped against.",
            )
        return data

    blank = bank().get_pdf(banked_key)
    if blank is None:
        raise HTTPException(
            status_code=410,
            detail=(
                "The blank form this claim was mapped against is no longer "
                "available. Upload it again to fill it."
            ),
        )
    return blank


@app.post("/forms/{form_id}/pdf")
def fill_form_pdf(form_id: str, request: FillPdfRequest) -> Response:
    """Final values in, filled PDF out. One request, nothing kept.

    The schema — not a stored claim — is what says how each field is addressed:
    an AcroForm field by the PDF's own name, an overlay field by its box. That
    is why this needs no memory of the mapping call that produced the values.
    """
    schema = _get_schema(form_id, request.schema_)

    # A web form has no PDF to return: the extension writes the values into the
    # insurer's own page and the doctor submits it there. Refused explicitly
    # rather than left to fail on a missing pdf_path, so the reason is legible.
    if schema.fill_mode == "web":
        raise HTTPException(
            status_code=422,
            detail="this form is filled in the browser, not downloaded as a PDF",
        )

    # A field id that is not in the schema is a caller bug — most likely a
    # stale build posting against a form that has since changed. Better a 422
    # than a PDF that silently omits it.
    unknown = sorted(set(request.values) - {field.id for field in schema.fields})
    if unknown:
        raise HTTPException(status_code=422, detail=f"unknown field ids: {unknown}")

    by_id = {field.id: request.values.get(field.id) for field in schema.fields}

    source = _blank_form_bytes(schema, request.pdf_base64)

    try:
        if schema.fill_mode == "overlay":
            # A ticked option goes in that option's own printed square, and a
            # comb box gets one character per square.
            boxes, plan, combs = overlay_plan(schema, by_id)
            pdf_bytes = overlay_fill(source, boxes, plan, combs=combs)
        else:
            # A signature field takes no text; it is drawn on afterwards.
            named = {f.pdf_field_name: by_id[f.id] for f in schema.fields if not f.signature}
            # A radio answer is the option's wording; the PDF wants that
            # option's own state ("By duration" -> "/Choice2").
            for field in schema.fields:
                value = by_id[field.id]
                if not field.signature and field.option_states and isinstance(value, str):
                    named[field.pdf_field_name] = field.option_states.get(value, value)
            pdf_bytes = fill_pdf(source, named)
        if request.signed:
            pdf_bytes = stamp_signature(
                pdf_bytes,
                signature_boxes(schema, source, request.signed),
                signature_png(request.signature or ""),
            )
    except (PdfFillError, OverlayFillError, DetailsError, SignatureError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{schema.form_id}_filled.pdf"'
        },
    )


class LayoutRequest(BaseModel):
    """What the layout of an uploaded form needs back: the schema and the blank
    PDF, as the fill route takes them. Both empty for a form in this repo."""

    schema_: FormSchema | None = Field(default=None, alias="schema")
    pdf_base64: str | None = None


@app.post("/forms/{form_id}/layout")
def layout_form(form_id: str, request: LayoutRequest) -> dict:
    """The blank form's pages as images, and every field's boxes on them.

    For the website's review page, which is the form itself. No patient data
    arrives here and no model is called: the answer depends only on the form,
    so it runs beside the mapping call rather than inside it.

    503 when this deployment cannot render a page; the page then falls back to
    the row list, which needs no picture.
    """
    schema = _get_schema(form_id, request.schema_)
    if schema.fill_mode == "web":
        raise HTTPException(status_code=422, detail="this form is filled in the browser and has no pages")
    if not vision_available():
        raise HTTPException(status_code=503, detail="This server cannot render form pages.")
    source = _blank_form_bytes(schema, request.pdf_base64)
    try:
        return form_layout(schema, source)
    except Exception as exc:
        # A blank form only, but the type is still all that is logged.
        logger.error("layout failed: %s", type(exc).__name__)
        raise HTTPException(status_code=422, detail="That form's pages could not be read.") from exc


# ---------------------------------------------------------------------------
# Uploading a form the bank has never seen
# ---------------------------------------------------------------------------

# A blank claim form. The cap is generous next to the largest real one in this
# repo (2.9 MB) and small next to Vercel's 100 MB body limit — it is here to
# refuse a mistake, not to ration.
MAX_UPLOAD_BYTES = 20 * 1024 * 1024


class UploadFormRequest(BaseModel):
    # Base64 rather than multipart, so this route needs no new dependency on
    # the deployed function and looks like every other route in this file.
    pdf_base64: str
    filename: str = ""
    insurer: str | None = None


class UploadedField(BaseModel):
    """One box, as the doctor will see it listed before they map anything."""

    id: str
    label: str
    description: str | None = None
    type: str
    options: list[str] = []
    # "llm" or "demographics.<attr>". Shown so a doctor can see which boxes are
    # answered from what they typed rather than from the note.
    source: str


class UploadFormResponse(BaseModel):
    form_id: str
    display_name: str
    fields: list[UploadedField]
    # "acroform" when the PDF stated where its own boxes are, "overlay" when a
    # model had to work them out from a picture of the page. The doctor is
    # shown the difference, because only one of the two needs its geometry
    # checked before anything is filled — see /forms/{id}/proof.
    fill_mode: str
    # Who issued the form, when it says (2026-12-23). The browser names the
    # filled PDF "<insurer>_<patient>.pdf"; a curated form carries no schema
    # back, so this is the one place both kinds state it.
    insurer: str | None = None
    # The whole schema, for the client to hold and hand back.
    #
    # Opaque to the browser — it renders `fields` above and never reads this —
    # but it is what makes the next two requests work without the server having
    # remembered anything. Returned for uploaded forms only: a hand-authored
    # one is in this repository and every deployment already has it.
    schema_: FormSchema | None = Field(default=None, serialization_alias="schema")

    model_config = {"populate_by_name": True}
    # True when this exact form had been sent in before and its schema came
    # straight out of the bank. Surfaced because it is the difference between
    # a form that has been used and one being read for the first time.
    known: bool


def _known_form(key) -> FormSchema | None:
    """A form this server can already describe, by content hash, or None.

    Two sources, curated first. The hand-authored schemas describe the same
    PDFs better than anything derived from one — 24 named boxes on the AIA GHS
    claim against the 98 raw AcroForm fields it actually carries — so a doctor
    holding the file the repo holds gets the good one.
    """
    curated = CURATED_BY_PDF.get(key)
    if curated is not None:
        return FORM_SCHEMAS[curated]
    return bank().get_schema(key)


def _upload_response(
    schema: FormSchema, display_name: str, *, known: bool
) -> UploadFormResponse:
    return UploadFormResponse(
        form_id=schema.form_id,
        display_name=schema.display_name or display_name,
        known=known,
        fill_mode=schema.fill_mode,
        insurer=schema.insurer or None,
        fields=[_uploaded_field(field) for field in schema.fields],
        schema_=schema if key_from_form_id(schema.form_id) else None,
    )


class KnownFormRequest(BaseModel):
    # The SHA-256 of the blank PDF, as the browser computed it. 64 hex chars;
    # the server uses the first 32, which is what `key_for` produces.
    sha256: str


@app.post("/forms/known", response_model=UploadFormResponse)
def known_form(request: KnownFormRequest, filename: str = "") -> UploadFormResponse:
    """Is this form already described? Answered from a hash, with no upload.

    THE POINT OF THIS ROUTE IS THAT THE PDF STAYS IN THE BROWSER. A doctor
    sending in a form the server has read before was uploading two or three
    megabytes and waiting on a round trip proportional to it, to be told
    something a 32-character string settles. Now the browser hashes the file
    locally and asks first; the bytes only travel on a miss.

    A 404 means "not known", which is an ordinary answer rather than a fault —
    the caller follows it with the real upload.

    Nothing here can be a disclosure: a hash of a blank insurer form identifies
    a published document, and the route returns only what `/forms/upload` would
    have returned for the same file. It is deliberately NOT licence-gated, for
    the same reason `/parse` is not — it spends nothing and answers no clinical
    question.
    """
    key = (request.sha256 or "").strip().lower()[:32]
    if not re.fullmatch(r"[0-9a-f]{32}", key):
        raise HTTPException(status_code=422, detail="not a valid form fingerprint")

    schema = _known_form(key)
    if schema is None:
        raise HTTPException(status_code=404, detail="this form has not been read before")
    return _upload_response(schema, display_name_for(filename), known=True)


def _uploaded_field(field: FormField) -> UploadedField:
    return UploadedField(
        id=field.id,
        label=field.display_label,
        description=field.description,
        type=field.type,
        options=field.options,
        source=field.source,
    )


@app.post("/forms/upload", response_model=UploadFormResponse)
def upload_form(
    request: UploadFormRequest,
    http_request: Request,
    response: Response,
    authorization: str | None = Header(default=None),
) -> UploadFormResponse:
    """A blank insurer form in, a mappable schema out.

    Nothing about a patient passes through here. What is read is the form's own
    boxes and printed text, and what may be kept is the same — see
    `form_bank`'s header for why that is not a hole in the statelessness rule,
    and `intake_guard` for the check that keeps it from becoming one.
    """
    access = _website_access(authorization)

    import base64
    import binascii

    try:
        data = base64.b64decode(request.pdf_base64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=422, detail="That upload was not readable.") from None

    if not data:
        raise HTTPException(status_code=422, detail="That file was empty.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"That PDF is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB.",
        )

    # The hash first, before the PDF is parsed at all. A form this server has
    # already read is answered from its bytes without opening them, which is
    # what makes a second upload of the same form fast rather than merely
    # cheaper — and it is safe because the key IS the content: a byte-identical
    # PDF is the same blank form that was checked when it was first banked.
    key = key_for(data)
    known = _known_form(key)
    if known is not None:
        return _upload_response(known, display_name_for(request.filename), known=True)

    try:
        probe = probe_pdf(data)
    except IntakeError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    # A scan, an encrypted file, or a form with nothing to write into. Answered
    # with the reason and what to do next, because "unsupported" tells a doctor
    # holding a form nothing at all.
    # Whether a form with no fillable boxes can be read at all depends on
    # having a rasterizer. Asked here rather than assumed, so a deployment
    # without PyMuPDF refuses scans the way it always did instead of raising
    # ImportError on the first doctor who uploads one.
    can_render = vision_available()

    refusal = refusal_for(probe, can_render=can_render)
    if refusal:
        raise HTTPException(status_code=422, detail=refusal)

    try:
        intake_guard(probe.already_filled)
    except IntakeRefused as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None

    form_id = form_id_for(key)
    display_name = display_name_for(request.filename)

    # Two ways to read a blank form, and the PDF decides which. Its own
    # AcroForm boxes when it has them — exact, and free of any question of
    # geometry. Its rendered pages when it does not, which is the only
    # thing left to try on a scan and is why `/proof` exists.
    derive = derive_schema if probe.fillable else derive_overlay_schema
    # A trial spends an upload only here, when the model is about to read the
    # form: a refused file or a banked form above cost it nothing.
    claimed = _claim_trial(access, "upload", http_request, response)
    try:
        schema = derive(
            data,
            form_id,
            display_name=display_name,
            # Named on the form itself when the caller did not say: the
            # website never asks, and the filled PDF is named after it.
            insurer=request.insurer or insurer_for_form(data, request.filename or ""),
            pdf_path=f"bank://{key}.pdf",
        )
    except IntakeError as exc:
        _release_trial(claimed)
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except Exception as exc:
        _release_trial(claimed)
        # Type only. A message or traceback from this path can quote the
        # form's own text, and the same rule applies to it as to a note.
        logger.error("form derivation failed: %s", type(exc).__name__)
        # The usual cause of every page failing locally, and the one that was
        # being reported to the doctor as a form with nothing on it.
        if not os.environ.get("ANTHROPIC_API_KEY"):
            raise HTTPException(
                status_code=503,
                detail="This server has no ANTHROPIC_API_KEY configured.",
            ) from None
        raise HTTPException(
            status_code=502, detail="That form could not be read just now."
        ) from None

    # Best effort, always. The doctor already has their schema; this only
    # decides whether the next one waits for it too.
    bank().put(key, schema, data)
    return _upload_response(schema, display_name, known=False)


@app.post("/forms/{form_id}/proof")
def form_proof(form_id: str) -> Response:
    """The blank form with every box drawn on it, stamped with its own field id.

    THE POINT OF THIS ROUTE. An overlay schema's coordinates were worked out by
    a model looking at a picture of the page, and nothing downstream can check
    them: a box 15pt too high produces a perfectly reasonable answer printed
    across the printed question above it, and the review screen renders that
    exactly like a correct one. The doctor cannot audit a JSON schema. They can
    look at their own form with the boxes drawn on it and see in one glance
    that "date_of_admission" is sitting on the wrong line.

    It is the same trick `scripts/calibrate_overlay.py --proof` uses to check
    the three hand-calibrated forms, which is where the idea comes from — the
    field ids ARE the values, so `overlay_fill` needs no special mode.

    An acroform schema does not need it: the PDF stated where its boxes are.
    Refused explicitly rather than returning something meaningless.
    """
    schema = _get_schema(form_id)
    if schema.fill_mode != "overlay":
        raise HTTPException(
            status_code=422,
            detail="This form has its own fillable boxes, so there is no geometry to check.",
        )

    blank = _blank_form_bytes(schema)
    # Every box filled with its own id. A checkbox has no text to draw, so it
    # gets its mark instead — an empty tick box would be the one kind of box
    # invisible on the proof sheet.
    values: dict[str, str | bool | None] = {
        field.id: (True if field.type == "checkbox" else field.id)
        for field in schema.fields
        if field.box is not None
    }
    try:
        pdf_bytes = overlay_fill(blank, schema.boxes, values)
    except OverlayFillError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'inline; filename="{schema.form_id}_boxes.pdf"'
        },
    )


# ---------------------------------------------------------------------------
# Reading a note that arrived as a PDF
# ---------------------------------------------------------------------------


class ExtractNoteRequest(BaseModel):
    pdf_base64: str


class ExtractNoteResponse(BaseModel):
    text: str


@app.post("/notes/extract", response_model=ExtractNoteResponse)
def extract_note(request: ExtractNoteRequest) -> ExtractNoteResponse:
    """A consultation note that arrived as a PDF, as text.

    **This route carries PHI**, unlike `/forms/upload` beside it. It is the
    paste box by another route, and the text it returns is shown back to the
    doctor and edited there before anything is mapped — so redaction happens
    exactly where it happens for a paste, and nothing here is a step around it.

    Not licence-gated, for the same reason `/parse` is not: it makes no model
    call and spends nothing. The gate is on the routes that do.
    """
    import base64
    import binascii

    try:
        data = base64.b64decode(request.pdf_base64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=422, detail="That upload was not readable.") from None

    if not data:
        raise HTTPException(status_code=422, detail="That file was empty.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"That PDF is larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MB.",
        )

    try:
        return ExtractNoteResponse(text=extract_note_text(data))
    except NoteIntakeError as exc:
        # The message is authored in note_intake and contains no document
        # content — that is a rule stated there, not an accident here.
        raise HTTPException(status_code=422, detail=str(exc)) from None


# The oldest extension build this server will answer a mapping request from.
#
# The kill switch for the one thing redacting in the browser cannot fix: an
# extension is updated by Chrome on Chrome's schedule, and a Web Store review
# takes days. If a redaction bug ships, there is no way to push a fix in
# minutes the way a server redeploy can — but there IS a way to stop the old
# build from sending anything, and this is it. Raise it, and every panel older
# than the number refuses to map before it redacts, rather than redacting
# badly.
#
# Raise it ONLY for a fault that makes the old build unsafe. It stops doctors
# working, which is the correct response to "that version puts names on the
# wire" and a wildly disproportionate one to a UI bug.
#
# NEVER raise it above PUBLISHED_EXTENSION_VERSION below. That is not a style
# note: doing it on 2026-08-16 refused every install for a day.
MIN_EXTENSION_VERSION = "0.3.0"

# What the Chrome Web Store is actually serving. NOT the same as the version in
# extension/manifest.json, and the difference is the whole reason this exists.
#
# Chrome hands out the published build; the published build asks /health whether
# it is still supported; so a floor above THIS number means every panel refuses
# to send before it does anything else. The test that was supposed to catch that
# compared the floor against the repo's manifest — the version nobody is running
# — and stayed green right through the outage.
#
# UPDATE THIS THE DAY AN UPLOAD GOES LIVE, not when it is submitted: a build in
# review is not a build anyone has. It is a hand-maintained fact about the
# outside world, which is why it is a constant with a comment rather than
# something derived — no process here can see the store.
PUBLISHED_EXTENSION_VERSION = "0.2.1"


# ---------------------------------------------------------------------------
# Issuing a licence
# ---------------------------------------------------------------------------
#
# `licence.py` verifies tokens and says in its own docstring that minting
# belongs on a Stripe webhook, "not called from any request path a doctor can
# reach". That rule is right about the danger and wrong about the only route
# available, so it is amended here rather than quietly broken.
#
# A webhook fires server to server. It can mint a token; it cannot hand one to
# the browser that just paid, so the token would have to arrive by email — a
# mail service this project does not have, on the one flow that must not fail.
#
# What actually guards issuance is not *where* the call comes from but *what it
# has to prove*. `/licence/claim` mints nothing on demand: it takes a Stripe
# checkout session id, and the server asks STRIPE whether that session was paid
# before it will sign anything. A `cs_…` id is minted by Stripe, names one
# checkout, and cannot be guessed — so possessing one that Stripe confirms as
# paid is the proof a webhook would have been standing in for. Minting on proof
# of payment is not minting on demand.
#
# The success_url is built HERE from server config and never from the request.
# A client-supplied return address on a payment flow is an open redirect with a
# Stripe checkout in front of it.

SITE_ORIGIN = os.environ.get("BREEZEFILL_SITE_ORIGIN", "https://breezefill.com")


def _stripe():
    """The Stripe SDK, configured, or a 503 that says which key is missing.

    Imported inside the function rather than at module scope: every other route
    in this file works without Stripe, and an import-time failure would take
    the whole API down over a subscription feature nobody has switched on.
    """
    key = os.environ.get("STRIPE_SECRET_KEY")
    if not key:
        raise HTTPException(status_code=503, detail="Subscriptions are not configured.")
    import stripe as stripe_sdk

    stripe_sdk.api_key = key
    return stripe_sdk


class CheckoutResponse(BaseModel):
    url: str


@app.post("/checkout", response_model=CheckoutResponse)
def create_checkout() -> CheckoutResponse:
    """Open a Stripe Checkout for the one price this product sells.

    Takes no body on purpose. There is a single plan, and every parameter a
    caller could supply — the price, the quantity, where they land afterwards —
    is one a caller could tamper with.
    """
    price = os.environ.get("STRIPE_PRICE_ID")
    if not price:
        raise HTTPException(status_code=503, detail="Subscriptions are not configured.")
    stripe_sdk = _stripe()
    try:
        session = stripe_sdk.checkout.Session.create(
            mode="subscription",
            line_items=[{"price": price, "quantity": 1}],
            success_url=f"{SITE_ORIGIN}/get?session_id={{CHECKOUT_SESSION_ID}}",
            cancel_url=f"{SITE_ORIGIN}/get",
        )
    except Exception as exc:  # noqa: BLE001 - stripe raises a family of these
        # The TYPE travels, the message never does. A Stripe exception quotes
        # the request and the request carries the account's own identifiers, so
        # the message is unsafe — but the class name is not data, it is the
        # single fact that separates "the key is wrong"
        # (AuthenticationError) from "the price id is wrong"
        # (InvalidRequestError) from "the dependency did not ship"
        # (ModuleNotFoundError). Without it a misconfiguration is a 502 with
        # nothing to act on, which is what this cost the first time.
        kind = type(exc).__name__
        logger.error("stripe checkout create failed: %s", kind)
        raise HTTPException(
            status_code=502, detail=f"Could not open checkout ({kind})."
        ) from exc
    return CheckoutResponse(url=session.url)


class ClaimRequest(BaseModel):
    session_id: str


class ClaimResponse(BaseModel):
    licence: str


@app.post("/licence/claim", response_model=ClaimResponse)
def claim_licence(request: ClaimRequest) -> ClaimResponse:
    """A paid checkout session, in; a licence token, out. Nothing is stored.

    Idempotent by construction: the token is derived from the subscription id
    and the signing secret, so claiming twice returns an equally valid token
    and a doctor who loses theirs can revisit the link in their Stripe receipt.
    """
    secret = os.environ.get("FORMFILL_LICENCE_SECRET", "")
    if not secret:
        # The same refusal `verify_licence` makes. A deploy that forgot the
        # secret must issue nothing rather than sign with the empty string,
        # which is a valid HMAC key and would make every token forgeable.
        raise HTTPException(status_code=503, detail="Subscriptions are not configured.")

    stripe_sdk = _stripe()
    try:
        session = stripe_sdk.checkout.Session.retrieve(request.session_id)
    except Exception as exc:  # noqa: BLE001
        logger.error("stripe session lookup failed: %s", type(exc).__name__)
        # 404 and not 502: the overwhelmingly likely cause is a session id that
        # is not one of ours, and telling the caller the server broke sends
        # them to support over something they mistyped.
        raise HTTPException(status_code=404, detail="That checkout was not found.") from exc

    if session.get("payment_status") not in {"paid", "no_payment_required"}:
        # A session id exists from the moment checkout OPENS, so holding one
        # proves somebody started paying, never that they finished.
        raise HTTPException(status_code=402, detail="That checkout has not been paid.")

    subscription = session.get("subscription")
    if not isinstance(subscription, str):
        subscription = getattr(subscription, "id", None) or (subscription or {}).get("id")
    if not subscription:
        raise HTTPException(status_code=402, detail="That checkout has no subscription.")

    try:
        return ClaimResponse(licence=mint_licence(subscription, secret))
    except LicenceError as exc:
        logger.error("licence mint failed: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Subscriptions are not configured.") from exc


# ---------------------------------------------------------------------------
# Accounts: trial codes, sessions, and the account made after checkout
# ---------------------------------------------------------------------------
#
# Supabase does the authentication; these routes only carry it, so the browser
# needs no Supabase key and talks to one API. Passwords and tokens pass through
# and are never logged — errors are reported by class name only.


class EmailRequest(BaseModel):
    email: str


class VerifyRequest(BaseModel):
    email: str
    code: str


class LoginRequest(BaseModel):
    login: str  # username or email
    password: str


class RefreshRequest(BaseModel):
    refresh_token: str


class PasswordRequest(BaseModel):
    password: str


class SessionResponse(BaseModel):
    access_token: str
    refresh_token: str
    expires_in: int


class AccountResponse(BaseModel):
    email: str
    username: str | None
    paid: bool
    licence: str | None
    trial_used: int
    trial_limit: int


class CreateAccountRequest(BaseModel):
    session_id: str
    username: str
    email: str
    password: str


def _accounts_call(fn, *args):
    """Run an account operation, mapping its errors onto HTTP statuses."""
    try:
        return fn(*args)
    except AuthError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from None
    except AccountExists as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    except AccountsUnavailable as exc:
        logger.error("accounts call failed: %s", exc)
        raise HTTPException(status_code=503, detail="Accounts are unavailable just now.") from None


def _session_response(session) -> SessionResponse:
    return SessionResponse(
        access_token=session.access_token,
        refresh_token=session.refresh_token,
        expires_in=session.expires_in,
    )


class TrialStatus(BaseModel):
    used: int
    limit: int


@app.get("/trial/status", response_model=TrialStatus)
def trial_status(http_request: Request) -> TrialStatus:
    """How many of the anonymous free forms this network has used."""
    try:
        used = accounts_store().anon_trial_used(_ip_digest(http_request))
    except AccountsUnavailable:
        raise HTTPException(status_code=503, detail="The free trial is unavailable just now.") from None
    return TrialStatus(used=min(used, TRIAL_FORM_LIMIT), limit=TRIAL_FORM_LIMIT)


@app.post("/trial/code", status_code=204)
def trial_code(request: EmailRequest) -> Response:
    """Email a six-digit code. Creates the auth user on first use."""
    try:
        _accounts_call(accounts_store().send_code, request.email)
    except HTTPException as exc:
        if exc.status_code == 401:
            # Bad input, not bad credentials.
            raise HTTPException(status_code=400, detail=exc.detail) from None
        raise
    return Response(status_code=204)


@app.post("/auth/verify", response_model=SessionResponse)
def auth_verify(request: VerifyRequest) -> SessionResponse:
    return _session_response(_accounts_call(accounts_store().verify_code, request.email, request.code))


@app.post("/auth/login", response_model=SessionResponse)
def auth_login(request: LoginRequest) -> SessionResponse:
    return _session_response(_accounts_call(accounts_store().sign_in, request.login, request.password))


@app.post("/auth/refresh", response_model=SessionResponse)
def auth_refresh(request: RefreshRequest) -> SessionResponse:
    return _session_response(_accounts_call(accounts_store().refresh, request.refresh_token))


@app.post("/auth/logout", status_code=204)
def auth_logout(authorization: str | None = Header(default=None)) -> Response:
    try:
        accounts_store().sign_out(_bearer(authorization))
    except Exception as exc:  # noqa: BLE001 - signing out locally is what matters
        logger.error("sign out failed: %s", type(exc).__name__)
    return Response(status_code=204)


@app.post("/auth/reset", status_code=204)
def auth_reset(request: EmailRequest) -> Response:
    """Always 204: whether an address has an account is not for strangers."""
    try:
        accounts_store().send_reset(request.email, f"{SITE_ORIGIN}/reset")
    except Exception as exc:  # noqa: BLE001
        logger.error("password reset failed: %s", type(exc).__name__)
    return Response(status_code=204)


@app.post("/auth/password", status_code=204)
def auth_password(request: PasswordRequest, authorization: str | None = Header(default=None)) -> Response:
    token = _bearer(authorization)
    if not token:
        raise HTTPException(status_code=401, detail="That reset link has expired. Ask for a new one.")
    _accounts_call(accounts_store().set_password, token, request.password)
    return Response(status_code=204)


def _licence_secret() -> str:
    secret = os.environ.get("FORMFILL_LICENCE_SECRET", "")
    if not secret:
        raise HTTPException(status_code=503, detail="Subscriptions are not configured.")
    return secret


def _is_licence(token: str) -> bool:
    secret = os.environ.get("FORMFILL_LICENCE_SECRET", "")
    if not token or not secret:
        return False
    try:
        verify_licence(token, secret)
        return True
    except LicenceError:
        return False


@app.get("/account", response_model=AccountResponse)
def get_account(
    authorization: str | None = Header(default=None),
    accept: str | None = Header(default=None),
) -> AccountResponse | Response:
    """Who is signed in, whether they have paid, and how much trial is left.

    /account is also one of the website's screens. A browser opening the
    address asks for HTML and carries no token, so it gets the page; the
    page's own call carries one and gets the data.

    A paid account gets its licence key here, freshly minted, after Stripe has
    confirmed the subscription is live. The website then sends that key to the
    model routes exactly as the extension does.
    """
    page = FRONTEND_DIR / "index.html"
    if authorization is None and "text/html" in (accept or "") and page.is_file():
        return HTMLResponse(
            page.read_text(encoding="utf-8"),
            headers={"Vary": "Accept, Authorization", "Cache-Control": "no-store"},
        )

    token = _bearer(authorization)
    store = accounts_store()
    user = _accounts_call(store.user_for_token, token)
    profile = _accounts_call(store.profile, user.id)

    licence = None
    if profile is not None and profile.unlimited:
        # Master access: a key for the extension, so the owner's demos are
        # never counted there either. A year, so it is pasted once.
        licence = mint_licence(f"owner-{user.id}", _licence_secret(), lifetime_days=365)
    elif profile is not None and profile.subscription_id and _subscription_active(profile.subscription_id):
        licence = mint_licence(profile.subscription_id, _licence_secret())

    return AccountResponse(
        email=user.email,
        username=profile.username if profile else None,
        paid=licence is not None,
        licence=licence,
        trial_used=_accounts_call(store.trial_used, user.id),
        trial_limit=TRIAL_FORM_LIMIT,
    )


def _paid_checkout(session_id: str):
    stripe_sdk = _stripe()
    try:
        session = stripe_sdk.checkout.Session.retrieve(session_id)
    except Exception as exc:  # noqa: BLE001
        logger.error("stripe session lookup failed: %s", type(exc).__name__)
        raise HTTPException(status_code=404, detail="That checkout was not found.") from None
    if session.get("payment_status") not in {"paid", "no_payment_required"}:
        raise HTTPException(status_code=402, detail="That checkout has not been paid.")
    return session


class DoctorDetailsBody(BaseModel):
    full_name: str = ""
    mcr_number: str = ""
    clinic_name: str = ""
    clinic_address: str = ""
    clinic_phone: str = ""
    signature: str | None = None  # base64 PNG; null when skipped or removed


@app.get("/account/details", response_model=DoctorDetailsBody | None)
def get_details(authorization: str | None = Header(default=None)) -> DoctorDetailsBody | None:
    """The signed-in doctor's own details, or null if they have given none.

    Needs a real session. The licence key is deliberately not enough: it is
    pasted into panels and quoted in support email, and this is personal data.
    """
    store = accounts_store()
    user = _accounts_call(store.user_for_token, _bearer(authorization))
    found = _accounts_call(store.details, user.id)
    return DoctorDetailsBody(**asdict(found)) if found else None


@app.put("/account/details", status_code=204)
def put_details(request: DoctorDetailsBody, authorization: str | None = Header(default=None)) -> Response:
    """Replace the doctor's details. A null signature removes a saved one."""
    store = accounts_store()
    user = _accounts_call(store.user_for_token, _bearer(authorization))
    if _accounts_call(store.profile, user.id) is None:
        raise HTTPException(status_code=403, detail="Subscribe to save your clinic's details.")
    try:
        details = clean_details(**request.model_dump())
    except DetailsError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    _accounts_call(store.save_details, user.id, details)
    return Response(status_code=204)


@app.get("/account/checkout-email")
def checkout_email(session_id: str) -> dict:
    """The email the doctor paid with, to prefill the account form."""
    session = _paid_checkout(session_id)
    details = session.get("customer_details") or {}
    return {"email": (details.get("email") if hasattr(details, "get") else None) or ""}


@app.post("/account/create", response_model=SessionResponse)
def create_account(request: CreateAccountRequest) -> SessionResponse:
    """A paid checkout, in; an account and a signed-in session, out.

    The checkout is re-checked with Stripe: a session id exists from the moment
    checkout OPENS, so holding one proves nothing until Stripe says it was paid.
    One subscription makes one account; a second attempt is 409.
    """
    session = _paid_checkout(request.session_id)
    subscription = session.get("subscription")
    if not isinstance(subscription, str):
        subscription = getattr(subscription, "id", None) or (subscription or {}).get("id")
    if not subscription:
        raise HTTPException(status_code=402, detail="That checkout has no subscription.")

    store = accounts_store()
    _accounts_call(store.create_account, request.email, request.password, request.username, subscription)
    return _session_response(_accounts_call(store.sign_in, request.email, request.password))


@app.get("/health")
def health() -> dict:
    return {
        "status": "ok",
        "forms_loaded": len(FORM_SCHEMAS),
        "min_extension_version": MIN_EXTENSION_VERSION,
        # Configuration state, never a value. This is what makes "are the keys
        # in and working" answerable from outside without a live charge, and it
        # discloses nothing: whether a subscription product exists is already
        # on the pricing page.
        "subscriptions": bool(
            os.environ.get("STRIPE_SECRET_KEY")
            and os.environ.get("STRIPE_PRICE_ID")
            and os.environ.get("FORMFILL_LICENCE_SECRET")
        ),
        # Which bank this deployment has, by class name. "NullBank" means
        # nothing is kept — every upload re-derives, at a model call per page.
        #
        # Reported because that failure is SILENT BY DESIGN: the bank fails
        # open so a storage outage cannot stop a doctor working, which also
        # means an unprovisioned store looks exactly like a working one from
        # the outside. It shipped that way and cost a doctor the full derive on
        # every upload of the same form. A name is not a credential.
        "form_bank": type(bank()).__name__,
    }


# ---------------------------------------------------------------------------
# The extension itself
# ---------------------------------------------------------------------------
#
# Zipped from the source tree on request rather than built into a static file,
# so what a doctor downloads is always the code this server is running against
# — a stale .crx that expects an endpoint the backend no longer has is a
# support problem nobody would think to check for.
#
# Not signed and not a .crx: without a Chrome Web Store listing the install is
# "unzip, then load unpacked", and the landing page says so rather than
# implying a one-click install that does not exist.

EXTENSION_DIR = REPO_ROOT / "extension"
EXTENSION_ZIP_NAME = "breezefill-extension.zip"

# Tests and editor droppings are not part of an install. `node_modules` is
# excluded defensively: it is not supposed to exist under extension/, and a
# recursive walk that quietly picked one up would produce a huge download.
_NOT_SHIPPED = ("*.test.js", "*.map", ".DS_Store")
_NOT_SHIPPED_DIRS = {"node_modules", "__pycache__", ".git"}


def _ships_in_the_extension(path: Path) -> bool:
    if any(part in _NOT_SHIPPED_DIRS for part in path.parts):
        return False
    return not any(path.match(pattern) for pattern in _NOT_SHIPPED)


@app.get(f"/download/{EXTENSION_ZIP_NAME}")
def download_extension() -> Response:
    """The unpacked extension, as a zip the doctor loads into Chrome."""
    if not EXTENSION_DIR.is_dir():
        raise HTTPException(status_code=404, detail="extension not bundled in this build")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(EXTENSION_DIR.rglob("*")):
            if not path.is_file() or not _ships_in_the_extension(path):
                continue
            # Everything lands under one folder, so unzipping produces exactly
            # the directory Chrome's "Load unpacked" wants selected.
            archive.write(path, Path("breezefill-extension") / path.relative_to(EXTENSION_DIR))

    return Response(
        content=buffer.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{EXTENSION_ZIP_NAME}"'},
    )


# ---------------------------------------------------------------------------
# Static frontend
# ---------------------------------------------------------------------------
#
# In production the React build is served from this same app, so the doctor
# visits one URL and there is no cross-origin call to configure. Mounted LAST
# so every API route above wins; the catch-all only sees what they didn't
# match. Absent in local dev (Vite serves the frontend on :5173 instead).

class SiteFiles(StaticFiles):
    """StaticFiles that never answers an HTML page "not modified".

    Starlette derives a file's ETag and Last-Modified from its mtime and size
    only. On Vercel every deployed file has the same fixed mtime, and
    index.html is the same length in every build (the asset hashes inside it
    change, their length does not), so its ETag never changed across deploys:
    a returning visitor revalidated, got 304, and kept the previous site.
    Found 2026-12-04, when the redesign was live and the owner still saw the
    old page.

    Two halves, and the second is the one that fixed production. The app
    never answers HTML "not modified" itself — but Vercel's edge ALSO answers
    304 on its own whenever the browser's If-None-Match equals the ETag the
    function returned, so refusing in the app changed nothing while the ETag
    stayed the same. HTML therefore carries an ETag hashed from its CONTENT,
    which moves exactly when the page does, and no Last-Modified (the fixed
    mtime makes it meaningless). Hashed assets keep Starlette's behaviour and
    their 304s — a name that never changes content is what those are for.
    """

    # The website's screens, each at a real path since 2026-12-04 (they were
    # /#/get and so on, because there is no file called "get" here and this
    # mount answered 404), and the landing page's sections under /product/
    # (they were /#how and so on). Keep SECTION in step with SECTIONS in
    # frontend/src/App.tsx.
    # Keep in step with SCREENS in frontend/src/App.tsx.
    SCREENS = frozenset({"get", "demo", "app", "try", "signin", "signup", "account", "details", "install", "reset"})
    SECTION = re.compile(r"product/(how|privacy|pricing|faq)")

    async def get_response(self, path, scope):
        route = path.strip("/")
        if route in self.SCREENS or self.SECTION.fullmatch(route):
            return await super().get_response("index.html", scope)
        try:
            return await super().get_response(path, scope)
        except StarletteHTTPException as exc:
            # Anything else that looks like a page (no file extension) gets the
            # site's own "page not found", which has a way home, under a real
            # 404 status. /product by itself lands here on purpose: it exists
            # only to hold the sections. A missing FILE stays a plain 404 — an
            # asset answered with HTML is parsed as JavaScript and fails far
            # from the cause.
            if exc.status_code != 404 or "." in route.rsplit("/", 1)[-1]:
                raise
            full_path, stat_result = self.lookup_path("index.html")
            if stat_result is None:
                raise
            return self.file_response(full_path, stat_result, scope, status_code=404)

    def is_not_modified(self, response_headers, request_headers) -> bool:
        if response_headers.get("content-type", "").startswith("text/html"):
            return False
        return super().is_not_modified(response_headers, request_headers)

    def file_response(self, full_path, stat_result, scope, status_code=200):
        response = super().file_response(full_path, stat_result, scope, status_code)
        if response.headers.get("content-type", "").startswith("text/html"):
            digest = hashlib.md5(Path(full_path).read_bytes()).hexdigest()
            response.headers["etag"] = f'"{digest}"'
            if "last-modified" in response.headers:
                del response.headers["last-modified"]
        return response


if FRONTEND_DIR.is_dir():
    app.mount("/", SiteFiles(directory=FRONTEND_DIR, html=True), name="frontend")
