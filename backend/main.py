"""FastAPI app: map a note onto a form's fields, and fill the form.

**Every route here is stateless about patients, with one exception.** The
routes that read a note or fill a form hold nothing between requests, so what
they are sent exists only for that request. The exception is a signed-in
doctor's saved forms (saved_forms.py, 2026-12-24, the owner's call), which
arrive already encrypted by the browser and are kept until they are deleted.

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
purge timer together. Do not reintroduce it: mapping and filling must keep
working for a doctor with nothing saved.

Other rules enforced here:
- No patient data in logs or error messages.
- Nothing patient-related is stored readable. Saved forms are ciphertext.
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import zipfile
from collections import Counter
from contextlib import asynccontextmanager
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
from posthog.integrations.asgi import PosthogASGIMiddleware

from analytics import flush_logs, identify_user, ops_logger, posthog_client, track
from accounts import (
    AccountExists,
    AccountsUnavailable,
    AuthError,
    DemoRefused,
    DetailsError,
    NullAccounts,
    build_accounts,
    clean_details,
    demo_code,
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
from doctor_boxes import with_doctor_boxes
from form_bank import (
    HISTORICAL_FORMS,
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
from saved_forms import install_saved_forms, saving_is_on
from redaction import PatientRecord, redact, scrub_patterns
from redaction import _pass2_patterns, _pass3_llm_sweep

REPO_ROOT = Path(__file__).resolve().parent.parent
SCHEMAS_DIR = Path(__file__).resolve().parent / "schemas"
FRONTEND_DIR = REPO_ROOT / "frontend" / "dist"

# Exception *types* only ever reach this. See _review_rows: a message or
# traceback can quote the clinical text that caused it.
logger = logging.getLogger("formfill")

@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Emit and move on: the log batch is sent in the background, never awaited here.
    ops_logger.info("formfill backend started", extra={"vercel_env": os.environ.get("VERCEL_ENV", "local")})
    yield
    # Send what is queued before the process exits; analytics never fails shutdown.
    if posthog_client is not None:
        try:
            posthog_client.flush()
        except Exception:
            pass
    flush_logs()


app = FastAPI(title="FormFill", version="0.1.0", lifespan=lifespan)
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
if posthog_client is not None:
    app.add_middleware(PosthogASGIMiddleware, client=posthog_client)


# ---------------------------------------------------------------------------
# Form schema registry
# ---------------------------------------------------------------------------


# PDF interpretations are content-addressed in the form bank.
_web_schema = load_form_schema(SCHEMAS_DIR / "wizard_test.json")
FORM_SCHEMAS = {_web_schema.form_id: _web_schema}


# The bank of schemas derived from uploaded forms. Built once and held, because
# the Blob backend lists itself on first use and re-listing per request would
# turn one slow call into one per field. Tests replace it outright.
_BANK = None


def bank():
    global _BANK
    if _BANK is None:
        _BANK = build_bank()
    return _BANK


# Doctor accounts and demo codes (Supabase). Built once, like the bank; tests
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
        banked = _known_form(key)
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
    authorization: str | None = Header(default=None),
    x_demo_code: str | None = Header(default=None),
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
    # The gate also admits a demo code, which spends one of its forms here —
    # and gets it back if the mapping fails.
    access = _model_access(authorization, x_demo_code)
    schema = _get_schema(request.form_id, request.schema_)
    claimed = _claim_demo(access, "map")
    try:
        rows = _review_rows(schema, request.patient, website=True)
    except BaseException:
        _release_demo(claimed)
        raise
    track("form_fields_mapped", {
        "route": "map",
        "field_count": len(rows),
        "used_demo_code": access.demo_code is not None,
    })
    return MapResponse(form_id=schema.form_id, fields=rows)


# The structured-output grammar has a bounded total size, and a live page can
# carry far more controls than any insurer form has questions. Refused rather
# than truncated: a silently dropped field looks exactly like a field the model
# had nothing to say about.
MAX_LIVE_FIELDS = 50


# ---------------------------------------------------------------------------
# The gate: a paid account, or a demo code
# ---------------------------------------------------------------------------
#
# On every route that spends money on the model (/map, /map-redacted, /map-live,
# /forms/upload), because that is the only place it cannot be walked around: the
# Chrome Web Store listing is public, and `curl` reaches these routes just as
# well as the extension does.
#
# The bearer is a Supabase session, from the website or from the extension's own
# sign-in (it replaced the licence key on 2026-12-24):
#
#   - a paid account's. Never counted; Stripe is asked whether the subscription
#     is live, so a cancelled one stops at once.
#   - an account with no live subscription: 402.
#   - one that is not a live session: 401.
#
# Or no bearer and an `X-Demo-Code` (2026-12-24, the owner's call; it replaced
# the public free trial): a code the owner gave a doctor, counted against
# DEMO_FORM_LIMIT. Neither: 401. There are no free forms.
#
# OFF unless FORMFILL_REQUIRE_ACCOUNT is set (it is in production; local
# development runs without), and then FAILS CLOSED: Supabase or Stripe
# unconfigured or down is 503.


class _Access(BaseModel):
    # Set when a demo code is what lets this request in, and so is spent.
    demo_code: str | None = None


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


def _demo_refusal(exc: DemoRefused) -> HTTPException:
    message = {
        "expired": "This demo code has expired. Ask us for a new one.",
        "off": "This demo code has been switched off. Ask us for a new one.",
        "used": "This demo code has been used up. Ask us for a new one.",
    }.get(exc.reason, "That code was not recognised. Check it and try again.")
    return HTTPException(status_code=403, detail={"code": "demo_code", "message": message})


def _model_access(authorization: str | None, typed_code: str | None = None) -> _Access:
    if not os.environ.get("FORMFILL_REQUIRE_ACCOUNT"):
        return _Access()

    try:
        code = demo_code(typed_code) if typed_code else None
    except DemoRefused as exc:
        raise _demo_refusal(exc) from None

    token = _bearer(authorization)
    if not token:
        if code:
            return _Access(demo_code=code)
        raise HTTPException(status_code=401, detail="Sign in, or enter a demo code.")

    store = accounts_store()
    try:
        user = store.user_for_token(token)
        identify_user(user.id)
        profile = store.profile(user.id)
    except AuthError:
        raise HTTPException(status_code=401, detail="Sign in, or enter a demo code.") from None
    except AccountsUnavailable:
        raise HTTPException(status_code=503, detail="Accounts are unavailable just now.") from None

    # Master access (the owner's account only): never counted, no Stripe.
    if profile is not None and profile.unlimited:
        return _Access()
    if profile is not None and profile.subscription_id:
        if _subscription_active(profile.subscription_id):
            return _Access()
    # Signed in without a live subscription: a demo code still works.
    if code:
        return _Access(demo_code=code)
    raise HTTPException(status_code=402, detail={
        "code": "subscription_inactive",
        "message": "Your subscription is not active.",
    })


def _claim_demo(access: _Access, kind: str) -> tuple[str, str] | None:
    """Spend one use of the demo code, or refuse. None when nothing was spent."""
    if access.demo_code is None:
        return None
    try:
        accounts_store().claim_demo(access.demo_code, kind)
    except DemoRefused as exc:
        raise _demo_refusal(exc) from None
    except AccountsUnavailable:
        raise HTTPException(status_code=503, detail="Demo codes are unavailable just now.") from None
    track("demo_form_claimed", {"kind": kind})
    return (access.demo_code, kind)


def _release_demo(claimed: tuple[str, str] | None) -> None:
    if claimed is None:
        return
    try:
        accounts_store().release_demo(*claimed)
    except Exception as exc:  # noqa: BLE001 - best effort; the error the doctor sees is the original
        logger.error("demo release failed: %s", type(exc).__name__)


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


class PdfMappingRequest(BaseModel):
    model_config = {"extra": "forbid"}
    redacted_text: str
    schema_: FormSchema | None = Field(default=None, alias="schema")


def _backstop(redacted_text: str) -> tuple[str, dict[str, str]]:
    """Passes 2 and 3 again, over what the browser already redacted.

    Pass 2's tokens are renamed: the browser numbers its own [PHONE_1], and two
    different values under one token would be restored as each other.
    """
    seen: dict[str, str] = {}
    _pass2_patterns(redacted_text, seen)
    found: dict[str, str] = {}
    text = redacted_text
    for value in sorted(set(seen.values()), key=len, reverse=True):
        token = f"[HELD_{len(found) + 1}]"
        found[token] = value
        text = text.replace(value, token)
    if not os.environ.get("FORMFILL_DISABLE_SWEEP"):
        text = _pass3_llm_sweep(text, found, llm_sweep)
    return text, found


def _put_back(answer, found: dict[str, str]):
    """An answer in the words the browser sent: only the backstop's own tokens
    are undone. The browser's tokens stay for the browser to restore."""
    def undo(value):
        if isinstance(value, str):
            for token, original in found.items():
                value = value.replace(token, original)
        return value

    return answer.model_copy(update={
        "value": undo(answer.value),
        "source": undo(answer.source),
        "reasoning": undo(answer.reasoning),
        "sources": [undo(quote) for quote in answer.sources],
    })


@app.post("/forms/{form_id}/map-redacted")
def map_pdf_redacted(
    form_id: str,
    request: PdfMappingRequest,
    authorization: str | None = Header(default=None),
    x_demo_code: str | None = Header(default=None),
) -> dict:
    """The website's mapping route: a note redacted in the browser, no patient.

    Gated and counted like every route that spends money on the model, and the
    server redacts again before the model that answers the form sees anything.
    """
    access = _model_access(authorization, x_demo_code)
    schema = _get_schema(form_id, request.schema_)
    occupied = {f.id: f.display_label for f in schema.fields if f.already_filled}
    eligible = [
        f.model_copy(update={"depends_on": None}) if f.depends_on and f.depends_on.field in occupied else f
        for f in schema.fields if f.id not in occupied
    ]
    schema = schema.model_copy(update={"fields": eligible})
    claimed = _claim_demo(access, "map")
    try:
        answers = {}
        if schema.llm_fields:
            text, found = _backstop(request.redacted_text)
            answers = map_fields(schema, text)
            if found:
                answers = {key: _put_back(answer, found) for key, answer in answers.items()}
        rows = assemble_claim(schema, None, answers, None,
                              redacted_note=request.redacted_text, defaults=True)
    except Exception as exc:
        _release_demo(claimed)
        logger.error("PDF mapping failed: %s", type(exc).__name__)
        if not os.environ.get("ANTHROPIC_API_KEY"):
            raise HTTPException(
                status_code=503,
                detail="This server has no ANTHROPIC_API_KEY configured.",
            ) from exc
        raise HTTPException(status_code=502, detail="Clinical mapping failed") from exc
    track("form_fields_mapped", {
        "route": "pdf_map_redacted",
        "field_count": len(rows),
        "fill_mode": schema.fill_mode,
        "used_demo_code": access.demo_code is not None,
    })
    return {"form_id": form_id, "already_filled": occupied, "fields": rows, "fill_mode": schema.fill_mode,
            "placements": {field.id: {"box": field.box, "option_boxes": field.option_boxes,
                                      "option_states": field.option_states,
                                      "comb": field.comb} for field in schema.fields}}


@app.post("/map-redacted", response_model=MapResponse)
def map_redacted(
    request: MapRedactedRequest,
    authorization: str | None = Header(default=None),
    x_demo_code: str | None = Header(default=None),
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
    # spends money, so it is the route the gate is on.
    access = _model_access(authorization, x_demo_code)

    schema = _live_schema(request.fields)
    if not schema.fields:
        raise HTTPException(status_code=422, detail="no labelled fields on this page")
    if len(schema.fields) > MAX_LIVE_FIELDS:
        raise HTTPException(
            status_code=413,
            detail=f"too many fields to map in one call ({len(schema.fields)} > {MAX_LIVE_FIELDS})",
        )

    # A demo form is claimed once the request is known to be mappable and
    # before the first model call (the sweep) it pays for; every failure
    # below gives it back.
    claimed = _claim_demo(access, "map")

    # Backstop, then the sweep. The map is deliberately discarded: an entry in
    # it is an identifier the browser missed, and handing those back would put
    # them on the wire a second time to no purpose.
    backstop: dict[str, str] = {}
    try:
        text = _pass2_patterns(request.redacted_text, backstop)
        if not os.environ.get("FORMFILL_DISABLE_SWEEP"):
            text = _pass3_llm_sweep(text, backstop, llm_sweep)
    except BaseException:
        _release_demo(claimed)
        raise

    try:
        answers = map_fields(schema, text)
    except MappingError as exc:
        _release_demo(claimed)
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except (anthropic.APIError, anthropic.APIConnectionError) as exc:
        _release_demo(claimed)
        raise HTTPException(status_code=502, detail="LLM call failed") from exc
    except Exception as exc:
        _release_demo(claimed)
        # Same reasoning as _review_rows: the type only, never the message,
        # and always an HTTPException so the response keeps its CORS headers.
        logger.error("mapping failed: %s", type(exc).__name__)
        if not os.environ.get("ANTHROPIC_API_KEY"):
            raise HTTPException(
                status_code=503,
                detail="This server has no ANTHROPIC_API_KEY configured.",
            ) from exc
        raise HTTPException(status_code=502, detail="LLM call failed") from exc

    rows = assemble_redacted(schema, answers)
    track("form_fields_mapped", {
        "route": "map_redacted",
        "field_count": len(rows),
        "used_demo_code": access.demo_code is not None,
    })
    return MapResponse(form_id=schema.form_id, fields=rows)


@app.post("/map-live", response_model=MapResponse)
def map_live(
    request: MapLiveRequest,
    authorization: str | None = Header(default=None),
    x_demo_code: str | None = Header(default=None),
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
    access = _model_access(authorization, x_demo_code)
    if access.demo_code:
        raise HTTPException(status_code=402, detail="This needs an active subscription.")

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

    by_id = {field.id: None if field.already_filled else request.values.get(field.id) for field in schema.fields}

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

    track("form_pdf_filled", {
        "fill_mode": schema.fill_mode,
        "field_count": len(schema.fields),
        "signed": bool(request.signed),
    })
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

    Render the uploaded pages, including any handwritten marks, for review.
    This uses the original PDF independently of the answer mapping call.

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
        # Uploaded pages may carry handwriting. Log only the exception type.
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
    already_filled: bool = False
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


def _request_blank(key):
    try:
        bank().arrive(key, blank_needed=True)
    except Exception:
        logger.warning("blank-copy notification could not be stored")


def _known_form(key) -> FormSchema | None:
    schema = bank().get_schema(key)
    return with_doctor_boxes(key, schema) if schema else None


def _upload_response(
    schema: FormSchema, display_name: str, *, known: bool
) -> UploadFormResponse:
    return UploadFormResponse(
        form_id=schema.form_id,
        display_name=schema.display_name or display_name,
        known=known,
        fill_mode=schema.fill_mode,
        insurer=schema.insurer
        or HISTORICAL_FORMS.get(key_from_form_id(schema.form_id), (None, None))[1],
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
        already_filled=field.already_filled,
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
    authorization: str | None = Header(default=None),
    x_demo_code: str | None = Header(default=None),
) -> UploadFormResponse:
    """Read printed fields and per-upload occupancy from the submitted PDF."""
    access = _model_access(authorization, x_demo_code)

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
        track("form_uploaded", {
            "known": True,
            "fill_mode": known.fill_mode,
            "field_count": len(known.fields),
        })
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
    # A demo code spends an upload only here, when the model is about to read the
    # form: a refused file or a banked form above cost it nothing.
    claimed = _claim_demo(access, "upload")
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
        _release_demo(claimed)
        raise HTTPException(status_code=422, detail=str(exc)) from None
    except Exception as exc:
        _release_demo(claimed)
        # Type only. A message or traceback from this path can quote the
        # form's own text, and the same rule applies to it as to a note.
        logger.error("form derivation failed: %s", type(exc).__name__)
        ops_logger.error("form derivation failed", extra={"error_type": type(exc).__name__})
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
    if probe.fillable or schema._confirmed_blank:
        bank().put(key, schema, data)
        schema = _known_form(key) or schema
    else:
        _request_blank(key)
    schema = with_doctor_boxes(key, schema)
    ops_logger.info(
        "form derived from upload",
        extra={"fill_mode": schema.fill_mode, "field_count": len(schema.fields)},
    )
    track("form_uploaded", {
        "known": False,
        "fill_mode": schema.fill_mode,
        "field_count": len(schema.fields),
    })
    return _upload_response(schema, display_name, known=False)


@app.post("/forms/{form_id}/proof")
def form_proof(form_id: str, request: LayoutRequest | None = None) -> Response:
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
    schema = _get_schema(form_id, request.schema_ if request else None)
    if schema.fill_mode != "overlay":
        raise HTTPException(
            status_code=422,
            detail="This form has its own fillable boxes, so there is no geometry to check.",
        )

    blank = _blank_form_bytes(schema, request.pdf_base64 if request else None)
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
# Subscribing
# ---------------------------------------------------------------------------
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
    track("checkout_started")
    return CheckoutResponse(url=session.url)


# ---------------------------------------------------------------------------
# Accounts: demo codes, sessions, and the account made after checkout
# ---------------------------------------------------------------------------
#
# Supabase does the authentication; these routes only carry it, so the browser
# needs no Supabase key and talks to one API. Passwords and tokens pass through
# and are never logged — errors are reported by class name only.


class EmailRequest(BaseModel):
    email: str


class DemoCodeRequest(BaseModel):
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
    # Master access (the owner's account): there is no subscription to name.
    unlimited: bool = False
    # Whether forms are saved to the account (saved_forms.py).
    saves_forms: bool = False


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


@app.post("/demo/check", status_code=204)
def check_demo_code(request: DemoCodeRequest) -> Response:
    """Whether a demo code works now. The page's gate, not the enforcement:
    every route that spends money checks the code again."""
    try:
        accounts_store().check_demo(demo_code(request.code))
    except DemoRefused as exc:
        raise _demo_refusal(exc) from None
    except AccountsUnavailable:
        raise HTTPException(status_code=503, detail="Demo codes are unavailable just now.") from None
    return Response(status_code=204)


def _track_for_session(store, session, event: str) -> None:
    """Capture `event` for the account a fresh session belongs to.

    Login and sign-up return only a session, so the account id is looked up from
    its token. Skipped without PostHog, and never fails the request.
    """
    if posthog_client is None:
        return
    try:
        user = store.user_for_token(session.access_token)
        identify_user(user.id)
        track(event, distinct_id=user.id)
    except Exception:  # noqa: BLE001 - analytics never fails sign-in
        pass


@app.post("/auth/login", response_model=SessionResponse)
def auth_login(request: LoginRequest) -> SessionResponse:
    store = accounts_store()
    session = _accounts_call(store.sign_in, request.login, request.password)
    _track_for_session(store, session, "user_signed_in")
    return _session_response(session)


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


@app.get("/account", response_model=AccountResponse)
def get_account(
    authorization: str | None = Header(default=None),
    accept: str | None = Header(default=None),
) -> AccountResponse | Response:
    """Who is signed in, and whether they have paid.

    /account is also one of the website's screens. A browser opening the
    address asks for HTML and carries no token, so it gets the page; the
    page's own call carries one and gets the data.

    `paid` is true only while Stripe says the subscription is live.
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
    identify_user(user.id)
    profile = _accounts_call(store.profile, user.id)

    # Master access (the owner's account) has no subscription to check.
    paid = profile is not None and (
        profile.unlimited
        or bool(profile.subscription_id and _subscription_active(profile.subscription_id))
    )

    # Person properties for the signed-in doctor, set against the account id.
    # The email lives on the person only, never on an event.
    if posthog_client is not None:
        try:
            posthog_client.set(
                distinct_id=str(user.id),
                properties={
                    "email": user.email,
                    "username": profile.username if profile else None,
                    "paid": paid,
                },
            )
        except Exception:  # noqa: BLE001 - analytics never fails the request
            pass

    return AccountResponse(
        email=user.email,
        username=profile.username if profile else None,
        paid=paid,
        unlimited=profile is not None and profile.unlimited,
        saves_forms=profile is not None and saving_is_on(),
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

    """
    store = accounts_store()
    user = _accounts_call(store.user_for_token, _bearer(authorization))
    identify_user(user.id)
    found = _accounts_call(store.details, user.id)
    return DoctorDetailsBody(**asdict(found)) if found else None


@app.put("/account/details", status_code=204)
def put_details(request: DoctorDetailsBody, authorization: str | None = Header(default=None)) -> Response:
    """Replace the doctor's details. A null signature removes a saved one."""
    store = accounts_store()
    user = _accounts_call(store.user_for_token, _bearer(authorization))
    identify_user(user.id)
    if _accounts_call(store.profile, user.id) is None:
        raise HTTPException(status_code=403, detail="Subscribe to save your clinic's details.")
    try:
        details = clean_details(**request.model_dump())
    except DetailsError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from None
    _accounts_call(store.save_details, user.id, details)
    track("doctor_details_saved", {"has_signature": bool(details.signature)})
    return Response(status_code=204)


class SignInChange(BaseModel):
    password: str  # the current one
    email: str
    username: str
    new_password: str


@app.put("/account/sign-in", response_model=SessionResponse)
def change_sign_in(request: SignInChange, authorization: str | None = Header(default=None)) -> SessionResponse:
    """Correct the email, username or password, from the last page of sign-up."""
    store = accounts_store()
    user = _accounts_call(store.user_for_token, _bearer(authorization))
    identify_user(user.id)
    _accounts_call(store.change_sign_in, user, request.password, request.email,
                   request.username, request.new_password)
    # A changed password ends the old session.
    return _session_response(_accounts_call(store.sign_in, request.email, request.new_password))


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
    session = _accounts_call(store.sign_in, request.email, request.password)
    _track_for_session(store, session, "account_created")
    return _session_response(session)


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

    track("extension_downloaded")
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
    SCREENS = frozenset({"get", "demo", "app", "try", "signin", "signup", "account", "details", "install", "reset", "my-forms"})
    SECTION = re.compile(r"product/(how|privacy|try|pricing|faq)")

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


from admin_console import install_admin
install_admin(app, bank, FRONTEND_DIR)
install_saved_forms(app, accounts_store)

if FRONTEND_DIR.is_dir():
    app.mount("/", SiteFiles(directory=FRONTEND_DIR, html=True), name="frontend")
