"""LLM mapping call: form schema + redacted clinical text -> validated field
answers (README section 5).

Rules enforced here:
- The LLM only ever sees redacted text. Callers must pass text that has been
  through redaction.redact() — this module never touches PatientRecord
  demographics except for deterministic direct-copy fields.
- Every LLM answer carries a status (extracted/inferred/missing) and a source
  snippet. No silent guesses: anything the model omits or malforms becomes
  status="missing".
- Re-merged values containing an unresolvable [TOKEN] are flagged for manual
  review — never allowed through to a PDF.
- No patient data in logs or exceptions.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field, PrivateAttr, model_validator

from overlay_fill import FieldBox
from redaction import PatientRecord, remerge

# Top-tier model on both calls: the sweep is the last line of defence against
# an identifier reaching the LLM-facing text, so it is worth Opus rates.
# Overridable via env — drop the sweep to a cheaper model if cost bites.
MAPPING_MODEL = os.environ.get("FORMFILL_MAPPING_MODEL", "claude-opus-5")
SWEEP_MODEL = os.environ.get("FORMFILL_SWEEP_MODEL", "claude-opus-5")

# Where inference runs. The API accepts only "us" and "global" today —
# there is no Singapore value, so in-region SG inference is NOT reachable
# from the first-party API and would need Bedrock ap-southeast-1 instead.
# Unset means the workspace default (global routing). "us" costs 1.1x.
# Requires a 4.6+ model: older models 400 on this parameter.
INFERENCE_GEO = os.environ.get("FORMFILL_INFERENCE_GEO") or None


def _geo_kwargs() -> dict[str, str]:
    return {"inference_geo": INFERENCE_GEO} if INFERENCE_GEO else {}

SYSTEM_PROMPT = """\
You fill medical insurance forms from clinical notes. You will receive a form \
schema and de-identified clinical notes in which identifiers appear as tokens \
like [PATIENT] or [NRIC]. Return a JSON object with a "fields" array holding \
exactly one entry per form field id. Each entry has:
- id: the form field id
- value: the answer as a string, formatted per the field type (text: plain \
string; date: DD/MM/YYYY; checkbox: "true" or "false" — UNLESS the field lists \
"options", in which case answer with one of those options for every field \
type, checkbox included)
- status: "extracted" (directly stated in the notes) | "inferred" (a \
reasonable clinical inference from the notes) | "missing" (not determinable)
- sources: the verbatim snippets from the notes that support the value, as a \
list — one quote per fact the value rests on. A value built from two \
statements (an admission period from the admission date and the discharge \
date, a treatment from two lines of the plan) has two quotes, one for each. \
Each quote is one contiguous stretch of the notes copied character for \
character: never join two stretches with "..." or any other mark, and never \
shorten a quote to a bare date or number that could appear elsewhere in the \
notes — take the words around it too. An empty list when status is "missing".
- reasoning: ONLY when status is "inferred", one sentence saying why that \
value follows from those snippets — naming the value and what it was worked out \
from. Empty string for "extracted" and "missing". An extracted value is \
already in its snippet and needs no argument; an inferred one is not, and the \
doctor is signing it as their own clinical statement, so they have to be able \
to see the step you took. Example: for value "J03.90" from "Dx acute \
tonsillitis", reasoning is "J03.90 is the ICD-10 code for acute tonsillitis."

The costs here are not symmetric. A field you leave blank costs the doctor a \
few seconds to write in by hand. A field you fill wrongly can be signed and \
submitted to an insurer as the doctor's own clinical statement. Leaving a \
field blank is always the safe choice; filling one is a claim you are making \
on the doctor's behalf. Prefer fewer, correct answers over complete coverage.

Rules:
- For a conditional field, return "missing" unless the notes establish both
  the printed condition and the requested answer. Silence about an event does
  not establish that it did not happen. Cite the words establishing applicability
  in sources as well as the treatment itself. For example, physiotherapy can
  follow surgery. "Physiotherapy was provided" alone leaves a question asking
  for treatment *if no surgery was done* missing.
- Never invent clinical facts. Answer only from what the notes actually say.
- When in doubt, return "missing". Ambiguity, a plausible-but-unstated \
detail, or a value you would have to reason towards are all "missing".
- Use "extracted" only when the notes state the answer directly, and quote \
that statement verbatim in sources.
- sources are QUOTES, for "inferred" exactly as much as for "extracted". Copy \
each out of the notes character for character — never paraphrase it, never \
describe it, never leave the list empty because the value is not written in \
there. An inferred value was worked out FROM a sentence, and that sentence is \
what goes in sources; what you worked out goes in reasoning. The doctor is shown \
the note with your quote marked in it, so a quote that is not in the notes \
word for word cannot be marked at all, and the value arrives looking as \
though it came from nowhere.
- Use "inferred" sparingly: only where a clinician reading these notes would \
reach the same conclusion without hesitation (for example an ICD code for an \
explicitly named diagnosis). If two reasonable clinicians might answer \
differently, it is "missing".
- Do not stretch a value to fit a field. If the notes answer a neighbouring \
question but not this one, this field is "missing".
- A note that says something did not happen or was not given ("Not \
admitted", "No MC issued", "No surgery") answers nothing for a field asking \
for a detail of that thing — a date, a period, a place, a name, a \
description. That field is "missing". Do not write the absence into it: \
"Not admitted" in an admission-period box reads as an answer on a signed \
form. A field that asks a yes/no question is still answered Yes or No as usual.
- NEVER infer symptoms, or when symptoms began. If the notes do not state a \
symptom or its date outright, the field is "missing" — do not work a date back \
from a duration. "3 days sore throat, seen 02/08" does NOT mean symptoms began \
on 30/07: "3 days" is a patient's estimate the doctor wrote down loosely, and \
the answer goes onto the claim as the doctor's own statement of when the \
illness started. Insurers decide pre-existing-condition questions on exactly \
that date.
- Dates are DD/MM/YYYY unless the field's own description states a different \
format. The field wins: its format is the shape of the box on the printed \
form, so a field asking for DD/MM/YY wants exactly two year digits. Never \
assume a year that is not in the notes.
- Use [TOKENS] exactly as they appear if a token belongs in a field.
- For status "missing", set value to an empty string.
- When a field lists "options", the answer must be one of them, copied \
character for character. Do not paraphrase, reorder or abbreviate an option, \
and do not answer with wording the form does not offer. If none of the options \
is right, the field is "missing" — a near-miss is rejected, not rounded to the \
closest one.
- A field with "only_if" is a follow-up ("If yes, elaborate"): it applies only \
when the field it names has the answer given. If the notes support a different \
answer to that field, the follow-up is "missing". Answer the two consistently: \
never "No" to a question whose follow-up you have filled in.
"""


class MappingError(Exception):
    """LLM call failed or returned unusable output. Message must never
    contain clinical text or patient data."""


class FollowUp(BaseModel):
    """Which question a follow-up hangs on, and the answer that opens it."""

    field: str
    # An option of the parent, verbatim, or True for a lone tick box.
    equals: str | bool


class FormField(BaseModel):
    already_filled: bool = False
    id: str
    # AcroForm forms address fields by name; overlay forms address them by
    # box, so exactly one of these is set (enforced on FormSchema below).
    pdf_field_name: str = ""
    box: FieldBox | None = None
    type: Literal["text", "date", "checkbox"]
    source: str  # "llm" or "demographics.<attr>"
    description: str | None = None
    # Human wording for the review screen. Falls back to a prettified id so a
    # half-written schema still renders something readable.
    label: str | None = None
    # The answers this field actually accepts, verbatim as the form words them
    # ("B1 (4-bedded)", not "Ward B1"). Empty means free text.
    #
    # Declaring them does two things, and the second is the one that matters.
    # The model is shown the list, so it chooses wording instead of guessing at
    # it. And an answer that is not on the list is downgraded to "missing"
    # rather than carried forward — see _coerce_answer. Without that, a
    # near-miss survives all the way to the browser, where applySelect finds no
    # matching option and skips the field silently: the doctor reviewed a value,
    # approved it, and nothing was written.
    #
    # Validated after parsing rather than constrained in the output grammar.
    # A per-field enum would mean per-field properties, which is the shape that
    # blows the structured-output grammar limits on a real 24-field form (see
    # build_output_schema). This gets the same guarantee with no grammar risk.
    options: list[str] = []
    # Which step of a multi-step form this field appears on. Empty for a form
    # that shows everything at once.
    #
    # A wizard renders one step at a time, so a plan spanning two of them finds
    # about half its fields in the DOM on either — under MIN_MATCH_RATE, so the
    # filler writes nothing and the guard systematically answers "wrong page"
    # about the right page. Grouping by this lets the guard be evaluated per
    # step, which is the fix that does not involve loosening it.
    #
    # The value is free text and only ever compared for equality, so it can be
    # whatever `<legend>` the learn-mode dumper recorded for that step.
    step: str | None = None

    # --- What the form-shaped review page needs. All optional: a schema that
    # sets none of them behaves exactly as it did.

    # Who writes this box. Anything but "doctor" is shown greyed out on the
    # review page — still fillable by the clinic, never sent to the model.
    #
    # SET BY A PERSON, NEVER BY A MODEL. A wrong grey hides a question the
    # doctor has to answer and does not block the download, so it is the one
    # mistake the page cannot surface. The default is the doctor's, which is
    # the safe direction: a box wrongly left as theirs shows red and costs a
    # glance.
    filled_by: Literal["doctor", "patient", "employer"] = "doctor"
    # A signature, a date beside one, or a stamp. Drawn, never typed into.
    signature: bool = False
    # Which of the doctor's OWN saved details this box asks for, in the order
    # they are written; ["signature"] for the box the doctor signs, and
    # ["sign_date"] for the date beside it, which the page fills with today's. SET BY A
    # PERSON, like filled_by: most boxes naming a doctor mean somebody else
    # (the referring doctor, the patient's regular one), and this doctor's name
    # there is a false statement on a signed claim. The website's review page
    # copies the details in, in the browser; the mapping call never reads this.
    practitioner: list[
        Literal["full_name", "mcr_number", "clinic_name", "clinic_address", "clinic_phone",
                "signature", "sign_date"]
    ] = []
    # Where each option's own printed tick box is, for an overlay form whose
    # question is answered by ticking. Keys are options, verbatim.
    option_boxes: dict[str, FieldBox] = {}
    # A fillable PDF's radio group: each option's own on-state, as the PDF
    # names it ("Yes" -> "/Yes", "By duration" -> "/Choice2"). The group is
    # written by naming the chosen option's state, never by a bare True — that
    # ticked the group's FIRST state and wrote "Yes" as "No" (2026-12-23).
    option_states: dict[str, str] = {}
    # How many printed character squares the box is divided into (an ICD code,
    # an account number). The ruled lines between them are part of one answer,
    # not boundaries between answers.
    comb: int | None = Field(default=None, ge=2)
    # The box spans several ruled writing lines. Horizontal rules inside it are
    # writing lines, not boundaries between answers.
    multiline: bool = False
    # The answer proposed when the notes do not mention the question at all —
    # "No" for "has the patient claimed from another insurer?". Only ever
    # offered as a held answer the doctor clicks; never settled on its own.
    default_if_unmentioned: str | None = None
    # One line for the margin, written by whoever wrote the schema: "Only if
    # the patient is a dependant."
    hint: str | None = None
    # A follow-up ("18a) If yes, elaborate") applies only when another question
    # has one particular answer. The model is told, the two answers are
    # reconciled after it replies (see _reconcile_follow_ups), and the review
    # page greys the follow-up while its parent says otherwise.
    depends_on: FollowUp | None = None

    @model_validator(mode="after")
    def _check_review_shape(self) -> FormField:
        if self.source.startswith("demographics.") and (self.filled_by != "doctor" or self.signature):
            # Copied from what the doctor typed, so theirs by definition.
            raise ValueError(f"demographic field {self.id!r} cannot be someone else's box")
        if "signature" in self.practitioner and not (self.signature and self.practitioner == ["signature"]):
            raise ValueError(f"field {self.id!r} takes a signature but is not a signature box")
        if self.practitioner and self.filled_by != "doctor":
            raise ValueError(f"field {self.id!r} is someone else's box, not the doctor's own")
        stray = sorted(set(self.option_boxes) - set(self.options))
        if stray:
            raise ValueError(f"field {self.id!r} has tick boxes for undeclared options: {stray}")
        stray = sorted(set(self.option_states) - set(self.options))
        if stray:
            raise ValueError(f"field {self.id!r} has radio states for undeclared options: {stray}")
        if self.default_if_unmentioned is not None and self.default_if_unmentioned not in self.options:
            raise ValueError(f"field {self.id!r} defaults to an answer it does not offer")
        return self

    @property
    def display_label(self) -> str:
        if self.label:
            return self.label
        words = self.id.replace("_", " ")
        return words[:1].upper() + words[1:]



class FormSchema(BaseModel):
    _confirmed_blank: bool = PrivateAttr(default=False)
    widget_inventory: list[dict] = []
    form_id: str
    # Empty for fill_mode="web": there is no PDF to write into.
    pdf_path: str = ""
    fields: list[FormField]
    # "acroform" writes into the PDF's own fields; "overlay" stamps text at
    # coordinates, for insurers who publish no fillable version; "web" is
    # filled in place in the browser by the extension, for insurers who send a
    # link instead of a form. A web schema is the same rows and the same
    # review — only the target differs, which is why it is a mode here rather
    # than a second kind of object.
    fill_mode: Literal["acroform", "overlay", "web"] = "acroform"
    # Shown in the form picker instead of the raw form_id.
    display_name: str | None = None
    insurer: str | None = None
    # Hosts this form is served from, for the browser extension: the doctor is
    # already standing on the insurer's page, so asking them which insurer form
    # they are looking at is a question the page can answer itself. Matched on
    # the host alone — never the path or query, because a ClaimEZ URL's `?pid=`
    # is a bearer credential for one patient's claim.
    hosts: list[str] = []
    # Test/dev fixtures stay usable by form_id but are kept out of the picker,
    # so a doctor is never offered a form that isn't a real insurer's.
    internal: bool = False

    @property
    def llm_fields(self) -> list[FormField]:
        # Only the doctor's boxes. A patient's or employer's box is never sent
        # to the model even if its source was left as "llm" — who writes a box
        # is decided by the schema, and the model is not asked.
        return [
            f
            for f in self.fields
            if f.source == "llm" and f.filled_by == "doctor" and not f.signature
        ]

    @property
    def boxes(self) -> dict[str, FieldBox]:
        return {f.id: f.box for f in self.fields if f.box is not None}

    @model_validator(mode="after")
    def _check_addressing(self) -> FormSchema:
        """Catch a half-written schema at load time rather than at the moment
        a doctor clicks Approve."""
        # A web form is located at fill time by matching the schema's labels
        # against the live page, so there is nothing to address here — and
        # nothing to open either. Requiring a pdf_path would mean pointing a
        # web schema at some unrelated PDF, which is the kind of untrue field
        # that later gets believed.
        if self.fill_mode == "web":
            if self.pdf_path:
                raise ValueError("web form has a pdf_path; it has no PDF to fill")
            return self

        if not self.pdf_path:
            raise ValueError(f"{self.fill_mode} form has no pdf_path")
        for field in self.fields:
            if self.fill_mode == "overlay" and field.box is None:
                raise ValueError(f"overlay field {field.id!r} has no box")
            if self.fill_mode == "acroform" and not field.pdf_field_name:
                raise ValueError(f"acroform field {field.id!r} has no pdf_field_name")
        return self

    @model_validator(mode="after")
    def _check_follow_ups(self) -> FormSchema:
        """A follow-up must hang on a real question, by an answer it offers.

        Refused at load rather than ignored: a link to nothing would leave the
        follow-up permanently open or permanently grey, and neither looks wrong
        on the page.
        """
        by_id = {f.id: f for f in self.fields}
        for field in self.fields:
            link = field.depends_on
            if link is None:
                continue
            parent = by_id.get(link.field)
            if parent is None or parent is field:
                raise ValueError(f"field {field.id!r} depends on {link.field!r}, which is not another question")
            if parent.options:
                ok = isinstance(link.equals, str) and link.equals in parent.options
            else:
                ok = parent.type == "checkbox" and link.equals is True
            if not ok:
                raise ValueError(f"field {field.id!r} opens on an answer {link.field!r} does not offer")
            seen = {field.id}
            step = parent
            while step.depends_on is not None:
                if step.id in seen:
                    raise ValueError(f"follow-ups from {field.id!r} go round in a circle")
                seen.add(step.id)
                step = by_id[step.depends_on.field]
            if step.id in seen:
                raise ValueError(f"follow-ups from {field.id!r} go round in a circle")
        return self


def _remerged_or_none(text: str | None, redaction_map: dict[str, str] | None) -> str | None:
    """A supporting string, restored to the doctor's own words — or nothing.

    Unlike a value, there is no half-answer worth keeping here: a citation
    carrying a token nobody can resolve cannot be checked against the note, so
    it is dropped. Losing a highlight costs the doctor a moment; showing one
    that points at "[REDACTED_9]" costs them their trust in the rest.
    """
    if not text:
        return None
    if redaction_map is None:
        return text
    merged, unresolved = remerge(text, redaction_map)
    return None if unresolved else merged


class FieldAnswer(BaseModel):
    value: str | bool | None
    status: Literal["extracted", "inferred", "missing"]
    # Every quote the value rests on, in the model's order. An admission
    # period is two dates from two sentences, and a single string could only
    # ever point at one of them.
    sources: list[str] = []
    # The first quote, kept because the extension panel reads one string.
    # Derived from `sources` unless given; given alone, it becomes the list.
    source: str | None = None
    # Why an inferred value follows from the sentence it quotes. Only ever set
    # for status="inferred" — see assemble_claim, which drops it otherwise.
    reasoning: str | None = None

    @model_validator(mode="after")
    def _one_source_of_truth(self) -> FieldAnswer:
        if self.sources and self.source is None:
            self.source = self.sources[0]
        elif self.source and not self.sources:
            self.sources = [self.source]
        return self


class MappedField(BaseModel):
    """One row in the review UI: the re-merged value plus everything the
    doctor needs to accept or correct it."""

    field_id: str
    pdf_field_name: str
    field_type: Literal["text", "date", "checkbox"]
    # What the doctor reads: a plain label plus the question the form asks.
    label: str
    help: str | None
    value: str | bool | None
    # "demographic" = deterministic copy, pre-approved green in the UI.
    # "default" = the notes never mention this yes/no question, and the value
    # is the schema's declared default — always held for a click.
    status: Literal["extracted", "inferred", "missing", "demographic", "default"]
    # The sentence in the doctor's own note that supports this value, remerged
    # out of the redacted copy the model read. The panel marks it.
    source: str | None
    # Every quote this value rests on, restored to the doctor's words and
    # checked against their note. A quote the note does not contain is dropped
    # here rather than shown: the page lights up the words an answer came
    # from, and a quote that lights up nothing reads as an answer from nowhere.
    sources: list[str] = []
    # Where each kept quote sits in the note the caller sent, as
    # [start, end) offsets in UTF-16 code units — what a browser's string
    # indexes count. Same order as `sources`; a quote found twice has a span
    # for each place.
    spans: list[tuple[int, int]] = []
    # Set only when status is "inferred": why that value follows from that
    # sentence. An extracted value is IN its sentence and needs no argument;
    # an inferred one is not, and is the value the doctor is most at risk of
    # signing without noticing it was never written down.
    reasoning: str | None = None
    # Guardrail 3: anything not directly extracted (or containing an
    # unresolved token) requires an explicit click to accept.
    needs_review: bool
    # Why this row is held for the doctor when its status alone would not hold
    # it. Rendered in place of the status note, because a confirm box with
    # nothing to check becomes a box that gets clicked: "Copied from what you
    # wrote" above a Confirm button tells the doctor there is nothing to do.
    # None for every row whose status already explains itself.
    recheck: str | None = None
    # Set only when the CALLER redacted the note itself and therefore holds the
    # demographics. The server was never told the patient's name, so it cannot
    # fill this row — it names the field the browser must copy in, and the
    # browser is the only place that value exists.
    fill_from: str | None = None
    # Copied from the schema so the review screen can offer the real choices
    # instead of a free-text box, and so a doctor correcting a value picks
    # something the control will accept rather than retyping the near-miss the
    # model was just refused for.
    options: list[str] = []
    # Which wizard step this field lives on. The panel groups the fill plan by
    # it so the match guard is evaluated against the step on screen rather than
    # against a whole form that is never in the DOM at once.
    step: str | None = None


def load_form_schema(path: str | Path) -> FormSchema:
    return FormSchema.model_validate_json(Path(path).read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# Structured-output schema, built per form
# ---------------------------------------------------------------------------

def build_output_schema(fields: list[FormField]) -> dict[str, Any]:
    # One shared array-item definition with the field ids as an enum, instead
    # of a per-field object property. The structured-output API compiles the
    # schema to a grammar with hard size limits (no more than 16 union-typed
    # parameters, bounded total grammar size) — a real insurer form has 20+
    # fields and blows both limits under the per-field-object shape. Values
    # are always strings ("true"/"false" for checkboxes, "" for no answer)
    # and get coerced back to their real types on parse.
    return {
        "type": "object",
        "properties": {
            "fields": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "enum": [f.id for f in fields]},
                        "value": {"type": "string"},
                        "status": {
                            "type": "string",
                            "enum": ["extracted", "inferred", "missing"],
                        },
                        # A list, because one answer can rest on two
                        # sentences. Plain strings inside: no unions.
                        "sources": {"type": "array", "items": {"type": "string"}},
                        # A plain string like everything else here. The panel
                        # marks `source` in the note beside the value, and for
                        # an inference the value is NOT in that sentence —
                        # "J03.90" is nowhere in "Dx acute tonsillitis." This
                        # is the sentence that closes that gap.
                        "reasoning": {"type": "string"},
                    },
                    "required": ["id", "value", "status", "sources", "reasoning"],
                    "additionalProperties": False,
                },
            }
        },
        "required": ["fields"],
        "additionalProperties": False,
    }


def _build_user_prompt(schema: FormSchema, redacted_text: str) -> str:
    field_lines = []
    for f in schema.llm_fields:
        line: dict[str, Any] = {
            "id": f.id,
            "type": f.type,
            "label": f.display_label,
            "description": f.description or "",
        }
        # Only when the field has them: an empty "options": [] reads as "this
        # field accepts nothing" to a model skimming a 24-entry list.
        if f.options:
            line["options"] = f.options
        if f.depends_on is not None:
            line["only_if"] = f.depends_on.model_dump()
        field_lines.append(line)
    return (
        "Form fields to fill:\n"
        f"{json.dumps(field_lines, indent=2)}\n\n"
        "De-identified clinical notes:\n"
        f"<notes>\n{redacted_text}\n</notes>"
    )


# ---------------------------------------------------------------------------
# LLM calls
# ---------------------------------------------------------------------------


def _default_client():
    import anthropic

    return anthropic.Anthropic()


def map_fields(
    schema: FormSchema,
    redacted_text: str,
    client=None,
    model: str = MAPPING_MODEL,
) -> dict[str, FieldAnswer]:
    """One structured-output call per form. Returns an answer for every
    source=llm field; anything the model omitted or malformed comes back as
    status="missing" rather than being silently dropped."""
    client = client or _default_client()
    llm_fields = schema.llm_fields
    if not llm_fields:
        return {}

    response = client.messages.create(
        model=model,
        max_tokens=16000,
        thinking={"type": "adaptive"},
        system=SYSTEM_PROMPT,
        output_config={"format": {"type": "json_schema", "schema": build_output_schema(llm_fields)}},
        messages=[{"role": "user", "content": _build_user_prompt(schema, redacted_text)}],
        **_geo_kwargs(),
    )

    if response.stop_reason == "refusal":
        raise MappingError("mapping call was refused by the model")
    if response.stop_reason == "max_tokens":
        raise MappingError("mapping call hit max_tokens; output incomplete")

    text = next((b.text for b in response.content if b.type == "text"), None)
    if text is None:
        raise MappingError("mapping call returned no text block")
    try:
        raw = json.loads(text)
    except json.JSONDecodeError as exc:
        raise MappingError("mapping call returned invalid JSON") from exc

    items = raw.get("fields") if isinstance(raw, dict) else None
    by_id: dict[str, Any] = {}
    if isinstance(items, list):
        for item in items:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                by_id.setdefault(item["id"], item)

    return {field.id: _coerce_answer(field, by_id.get(field.id)) for field in llm_fields}


def _match_option(value: str, options: list[str]) -> str | None:
    """An answer mapped onto one of the field's declared options, or None.

    Case and surrounding whitespace are forgiven because they carry no meaning
    on a dropdown; nothing else is. In particular this does NOT try to find the
    closest option — "Ward B1" against "B1 (4-bedded)" returns None, and the
    field ends up missing.

    That is the whole point rather than a limitation to fix later. The options
    come off the form itself, so an answer that does not appear in them is one
    the model composed. Snapping it to whichever option looks nearest is a
    guess at what the doctor is about to sign, made by string distance, and it
    would be indistinguishable in review from an answer the notes supported.
    """
    wanted = " ".join(value.split()).casefold()
    for option in options:
        if " ".join(option.split()).casefold() == wanted:
            # The form's own wording, not the model's rendering of it. What
            # gets written must be a string the control actually offers, and
            # applySelect matches option text exactly.
            return option
    return None


# A description asking for a two-digit year: "DD/MM/YY" but not "DD/MM/YYYY".
_WANTS_SHORT_YEAR = re.compile(r"DD/MM/YY(?!Y)", re.IGNORECASE)
_FULL_DATE = re.compile(r"^(\d{2}/\d{2}/)(\d{2})(\d{2})$")


def _apply_date_format(field: FormField, value: str) -> str:
    """A date answer rendered in the format the field's own boxes expect.

    The prompt asks for this, and asking is not enough: on the one form that
    wants DD/MM/YY, a real run produced two fields in DD/MM/YY and two in
    DD/MM/YYYY — the same date written two ways on one signed claim. So the
    format is enforced here rather than hoped for.

    Only the century is dropped, and only when the field asked for a short
    year. That direction is lossless: 14/03/2026 -> 14/03/26 is the same date.

    The reverse is NOT done. Expanding 14/03/26 would mean choosing a century
    for it, and a claim form carries dates of birth as readily as dates of
    admission — "26" is 2026 or 1926 depending on which box it sits in, and
    that is not a guess worth making silently on a document a doctor signs.
    A field wanting a full year that receives a short one keeps what the model
    returned, and the doctor sees it in review.
    """
    if not _WANTS_SHORT_YEAR.search(field.description or ""):
        return value
    match = _FULL_DATE.match(value.strip())
    return f"{match.group(1)}{match.group(3)}" if match else value


def _coerce_answer(field: FormField, item: Any) -> FieldAnswer:
    """One parsed array entry -> FieldAnswer. Anything malformed, empty, or
    marked missing collapses to a clean status="missing" answer — never a
    crash, never a silent guess."""
    missing = FieldAnswer(value=None, status="missing", source=None)
    if not isinstance(item, dict):
        return missing
    status = item.get("status")
    value = item.get("value")
    if status not in ("extracted", "inferred") or not isinstance(value, str) or value == "":
        return missing
    parsed: str | bool = value
    # OPTIONS WIN OVER TYPE, and the order here is the whole of that rule.
    #
    # It used to be the other way round, which made `options` unreachable on a
    # checkbox field: the type branch demanded "true"/"false", the model
    # answered "Ward B1" or "Emergency", and every such answer collapsed to
    # missing without the option list ever being consulted. That is wrong for
    # the common insurer shape — a question answered by ticking one box out of
    # several, where the answer is the box's own wording and not a boolean.
    #
    # A checkbox with no options is still a plain yes/no toggle and still
    # coerces to a bool below.
    if field.options:
        # An off-list answer is treated exactly like a malformed one, which is
        # the same thing it is: the model was given the permitted set and
        # returned something outside it, so what it returned is not an answer
        # to this question.
        canonical = _match_option(value, field.options)
        if canonical is None:
            return missing
        parsed = canonical
    elif field.type == "checkbox":
        flag = value.strip().lower()
        if flag not in ("true", "false"):
            return missing
        parsed = flag == "true"
    elif field.type == "date":
        parsed = _apply_date_format(field, value)
    raw_sources = item.get("sources")
    sources = (
        [q for q in raw_sources if isinstance(q, str) and q.strip()]
        if isinstance(raw_sources, list)
        else []
    )
    if not sources:
        # The single-string shape the grammar asked for until the form-shaped
        # review page needed more than one quote per answer.
        legacy = item.get("source")
        if isinstance(legacy, str) and legacy.strip():
            sources = [legacy]
    reasoning = item.get("reasoning")
    return FieldAnswer(
        value=parsed,
        status=status,
        sources=sources,
        reasoning=reasoning if isinstance(reasoning, str) and reasoning else None,
    )


def llm_sweep(text: str, client=None, model: str = SWEEP_MODEL) -> list[str]:
    """Pass-3 redaction safety net (spec 3.3): ask a cheap model whether any
    identifiers survived passes 1-2. Only ever called with already-redacted
    text. Returns verbatim strings to tokenize, or [] when clean."""
    client = client or _default_client()
    response = client.messages.create(
        model=model,
        max_tokens=1024,
        messages=[
            {
                "role": "user",
                "content": (
                    "Does the following text contain any person names, ID "
                    "numbers, phone numbers, email addresses, or street "
                    "addresses that are NOT already replaced by [TOKENS]? "
                    "List each one verbatim on its own line, or reply NONE.\n\n"
                    # The patients are Singaporean, so the ID number this pass
                    # most needs to catch has one fixed shape. Pass 2's regex
                    # is deliberately tighter than this — it restricts the
                    # first letter to the five prefixes actually issued — so
                    # anything reaching here is by definition something that
                    # shape did not match: a typo, an unusual prefix, an odd
                    # separator. Describing the general form is what lets this
                    # pass be the safety net rather than a second copy of the
                    # regex.
                    "An NRIC or FIN is nine characters: a letter, then seven "
                    "digits, then a letter. Treat anything of that shape as an "
                    "ID number even if it is spaced, hyphenated, or partly "
                    "obscured.\n\n"
                    f"<text>\n{text}\n</text>"
                ),
            }
        ],
        **_geo_kwargs(),
    )
    reply = next((b.text for b in response.content if b.type == "text"), "").strip()
    if not reply or reply.upper() == "NONE":
        return []
    lines = [line.strip().lstrip("-• ").strip() for line in reply.splitlines()]
    return [line for line in lines if line and line.upper() != "NONE"]


# ---------------------------------------------------------------------------
# Claim assembly: demographics direct-copy + re-merged LLM answers
# ---------------------------------------------------------------------------


# An ambiguous date goes back to the doctor to re-read, whatever status it
# carries. `extracted` means the notes stated it — not that they stated it
# unambiguously, and a bare DD/MM is not an unambiguous statement of anything.
#
# "03/07" is 3 July to a Singapore GP and 7 March to a CMS exporting US-format
# dates, and both readings render as a perfectly plausible date on a claim
# form. Nothing downstream can separate them: the note is the only evidence
# and the note is precisely what is ambiguous, so re-reading it harder does not
# help. `_apply_date_format` only reshapes what the model returned — it cannot
# know which of two dates was meant.
#
# Ambiguity is the whole trigger, and it has a hard boundary: a day over 12
# cannot be read as a month, so `25/07` says one thing to everybody. Those are
# left alone — see `_date_recheck`.
#
# This is therefore not a check the pipeline can do on the doctor's behalf, and
# it is the one place where the usual asymmetry inverts: a swapped date is not
# a blank the doctor notices and writes in, it is a *wrong answer that looks
# right*, signed and sent to the insurer as their own statement of when the
# patient was admitted.
DATE_RECHECK = (
    "Check the day and month are the right way round — a date written 03/07 "
    "is 3 July here and 7 March elsewhere."
)


# A date as everything upstream writes it: day first, then month, then a two-
# or four-digit year.
_DAY_FIRST_DATE = re.compile(r"^\s*(\d{1,2})/(\d{1,2})/\d{2}(?:\d{2})?\s*$")


def _date_recheck(field: FormField, value: str | bool | None) -> str | None:
    """The recheck reason for a row, or None if there is nothing to re-read.

    Held only where the two readings are *both possible*, which is exactly
    where the day is 12 or under. `25/07` is 25 July however the writer thinks
    about date order, because there is no 25th month — so asking the doctor to
    check it is asking them to confirm something that has only one answer, and
    a confirm click that is never the interesting one is how the clicks that
    are get skimmed past.

    A day of 12 or under is held even when the *month* is over 12 (`03/25`).
    That is not ambiguous either, but it is worse: it is a value written
    month-first, which the form will read day-first, and the message —
    check the day and month are the right way round — is precisely correct.

    Two other cases return None. A date with no value is written by hand
    anyway; on the 96-field AIA medical report that alone is the difference
    between confirming the two or three dates a note supported and confirming
    twenty-two. And a value that is not a `d/m/y` string at all gets no
    recheck, because the sentence would not describe it — that row keeps
    whatever review its status earned.
    """
    if field.type != "date":
        return None
    if not isinstance(value, str):
        return None
    match = _DAY_FIRST_DATE.match(value)
    if not match:
        return None
    if int(match.group(1)) > 12:
        return None
    return DATE_RECHECK


# A day-first date anywhere inside free text: "02/08/2026 - 04/08/2026".
_DATE_IN_TEXT = re.compile(r"(?<![\d/])(\d{1,2})/(\d{1,2})/\d{2}(?:\d{2})?(?![\d/])")


def _text_date_recheck(field: FormField, value: str | bool | None) -> str | None:
    """The same hold as `_date_recheck`, for a date written inside a text box.

    An admission period is a text field holding two dates, and a treatment box
    often starts with one. Typed as text, they slipped past the date-only
    check and arrived settled — the same swapped-date risk, unchecked. Held on
    the same boundary: only where a day of 12 or under makes both readings
    possible.
    """
    if field.type != "text" or not isinstance(value, str):
        return None
    for match in _DATE_IN_TEXT.finditer(value):
        if int(match.group(1)) <= 12:
            return DATE_RECHECK
    return None


QUOTE_NOT_FOUND = (
    "BreezeFill couldn't find where your notes say this, so check it against "
    "them before you confirm."
)

DEFAULT_RECHECK = (
    "Your notes don't mention this, so it's set to the usual answer. Check it "
    "before you confirm."
)
FOLLOW_UP_CONFLICT = (
    "Your notes give details for the follow-up to this question, which only "
    "applies to a different answer. Check which is right."
)
FOLLOW_UP_CONFLICT_DETAIL = (
    "The question this follows has a different answer, so this may not apply. "
    "Check which is right."
)
FOLLOW_UP_UNANSWERED_PARENT = (
    "This only applies to one answer of the question before it, and your notes "
    "don't answer that question. Check both."
)


def _has_answer(value: str | bool | None) -> bool:
    if isinstance(value, str):
        return value.strip() != ""
    return value is True


def _reconcile_follow_ups(schema: FormSchema, rows: list[MappedField]) -> list[MappedField]:
    """Make a follow-up and the question it hangs on agree, or say they don't.

    NEVER drops an answer. When "No" sits above details the notes gave, one of
    the two is wrong and only the doctor can say which, so the parent is held
    with the reason and the details stay where the doctor can see them. The
    review page greys a follow-up whose parent says otherwise; that is a
    display decision the doctor can reverse with a click, not a deletion here.

    Only ever raises the bar: a row is held, never released.
    """
    at = {r.field_id: i for i, r in enumerate(rows)}
    for field in schema.fields:
        link = field.depends_on
        if link is None or field.id not in at or link.field not in at:
            continue
        child = rows[at[field.id]]
        if not _has_answer(child.value):
            continue
        parent = rows[at[link.field]]
        if parent.status == "default":
            # "No" was proposed because the notes are silent about this
            # question. They are not: they answered its follow-up.
            parent = parent.model_copy(
                update={"value": None, "status": "missing", "needs_review": True, "recheck": None}
            )
            rows[at[link.field]] = parent
        if parent.value is None or parent.value == "":
            rows[at[field.id]] = child.model_copy(
                update={"needs_review": True, "recheck": child.recheck or FOLLOW_UP_UNANSWERED_PARENT}
            )
        elif parent.value != link.equals:
            rows[at[link.field]] = parent.model_copy(
                update={"needs_review": True, "recheck": FOLLOW_UP_CONFLICT}
            )
            # Both held: a view that cannot grey the follow-up would otherwise
            # write it under "No" as soon as the parent is confirmed.
            rows[at[field.id]] = child.model_copy(
                update={"needs_review": True, "recheck": child.recheck or FOLLOW_UP_CONFLICT_DETAIL}
            )
    return rows


def _utf16_offset(text: str, index: int) -> int:
    """A Python string index as a JavaScript one. They differ after any
    character outside the Basic Multilingual Plane, which JavaScript counts
    as two."""
    return len(text[:index].encode("utf-16-le")) // 2


def _find_quote(note: str, quote: str) -> list[tuple[int, int]]:
    """Every place `quote` appears in `note`, as UTF-16 [start, end) spans.

    Case and runs of whitespace are forgiven — a note pasted out of a clinic
    system wraps and double-spaces freely, and the model normalises both when
    it copies. Nothing else is: a quote with a word changed is not found, and
    finding a near-miss would light up words the answer did not come from.
    """
    words = quote.split()
    if not words:
        return []
    pattern = re.compile(r"\s+".join(re.escape(w) for w in words), re.IGNORECASE)
    return [
        (_utf16_offset(note, m.start()), _utf16_offset(note, m.end()))
        for m in pattern.finditer(note)
    ]


def _checked_quotes(
    quotes: list[str], note: str, redaction_map: dict[str, str] | None
) -> tuple[list[str], list[tuple[int, int]]]:
    """The quotes that are really in the doctor's note, and where.

    Remerged first: the model quoted the redacted copy, so "[PATIENT] seen
    02/08" has to become the doctor's own words before it can be found.
    """
    kept: list[str] = []
    spans: list[tuple[int, int]] = []
    for quote in quotes:
        merged = _remerged_or_none(quote, redaction_map)
        if not merged:
            continue
        found = _find_quote(note, merged)
        if found and merged not in kept:
            kept.append(merged)
            spans.extend(found)
    return kept, spans


def _demographic_value(record: PatientRecord, attr: str) -> str | None:
    if attr == "dob":
        return f"{record.dob.day:02d}/{record.dob.month:02d}/{record.dob.year}"
    value = getattr(record, attr, None)
    return value if value is None or isinstance(value, str) else str(value)


def assemble_redacted(
    schema: FormSchema,
    answers: dict[str, FieldAnswer],
    *,
    redacted_note: str = "",
) -> list[MappedField]:
    """Rows for a caller that redacted the note in its own browser.

    Two things this does NOT do, and both are the point.

    It does not fill a demographic field, because it was not given one. The
    row comes back blank with `fill_from` naming the value the browser holds,
    and the browser copies it in. That is the difference between a server that
    is trusted with a patient's name and a server that never receives it.

    It does not re-merge. Tokens travel back out exactly as the model wrote
    them — "[PATIENT] was admitted on [DOB]" — because the map from token to
    real value stayed in the panel. Substituting them is the last thing that
    happens before a doctor reads the row, and it happens on their machine.

    The unresolved-token rule therefore moves to the caller too. Anything that
    still reads as a token after the panel has done its substitution is a token
    the model invented, and must be blanked and held exactly as it is here.

    `redacted_note` is the text the model read, tokens included, so a quote can
    be looked for as the model wrote it. Dates and quotes are held on the same
    terms as in assemble_claim. A date behind a token is the caller's to check.
    """
    rows: list[MappedField] = []
    for field in schema.fields:
        if field.source.startswith("demographics."):
            rows.append(
                MappedField(
                    field_id=field.id,
                    pdf_field_name=field.pdf_field_name,
                    field_type=field.type,
                    label=field.display_label,
                    help=field.description,
                    value=None,
                    status="demographic",
                    source=None,
                    needs_review=False,
                    fill_from=field.source.removeprefix("demographics."),
                    options=field.options,
                    step=field.step,
                )
            )
            continue

        answer = answers.get(field.id) or FieldAnswer(value=None, status="missing", source=None)
        recheck = _date_recheck(field, answer.value) or _text_date_recheck(field, answer.value)
        if (
            redacted_note
            and answer.status == "extracted"
            and answer.value is not None
            and recheck is None
            and not _checked_quotes(answer.sources, redacted_note, None)[1]
        ):
            recheck = QUOTE_NOT_FOUND
        rows.append(
            MappedField(
                field_id=field.id,
                pdf_field_name=field.pdf_field_name,
                field_type=field.type,
                label=field.display_label,
                help=field.description,
                value=answer.value,
                status=answer.status,
                source=answer.source,
                reasoning=answer.reasoning if answer.status == "inferred" else None,
                needs_review=answer.status != "extracted" or recheck is not None,
                recheck=recheck,
                options=field.options,
                step=field.step,
            )
        )
    return _reconcile_follow_ups(schema, rows)


def assemble_claim(
    schema: FormSchema,
    record: PatientRecord | None,
    answers: dict[str, FieldAnswer],
    redaction_map: dict[str, str] | None,
    *,
    redacted_note: str = "",
    dob_from_picker: bool = False,
    defaults: bool = False,
) -> list[MappedField]:
    """Merge deterministic demographics with re-merged LLM answers into the
    row list the review UI renders. LLM values have tokens substituted back;
    any unresolved token forces needs_review with the value blanked.

    `dob_from_picker`: the caller's date of birth came from a calendar control
    (the website's `<input type="date">`), not out of prose, so it cannot be
    the wrong way round and is not held for it.

    `defaults`: propose each unmentioned yes/no question's declared default,
    held for a click. Only the website asks; the extension's paths do not.
    """
    note = record.clinical_text if record else redacted_note
    llm_ids = {f.id for f in schema.llm_fields}
    rows: list[MappedField] = []
    for field in schema.fields:
        if field.source.startswith("demographics."):
            attr = field.source.removeprefix("demographics.")
            value = _demographic_value(record, attr) if record else None
            # The insurer is the one exception to "demographics come from the
            # note", and it is the only field where the form knows better than
            # the paste. A note names its insurer in passing if at all — "(AIA
            # Singapore)" after the policy number — while the schema states it
            # outright, and the insurer that belongs on a claim form is the one
            # whose form it is. A note naming a different insurer than the form
            # being filled is answering a question nobody asked.
            #
            # Only ever fills a blank. A doctor who typed one has decided, and
            # this is a fallback rather than a correction. A live schema
            # carries no insurer, so that path is unchanged and still blank.
            if attr == "insurer" and not value:
                value = schema.insurer
            # The box's own shape, as for a model's date: a form printing
            # DD/MM/YY gets two year digits. Lossless in this direction.
            if field.type == "date" and isinstance(value, str):
                value = _apply_date_format(field, value)
            # A demographic date is held too, and it is the one with the least
            # excuse for being trusted: it was not read by a model that could
            # be asked to reconsider, it was assigned by `parse_demographics`,
            # which resolves DD/MM by *rule* — Singapore writes day first — and
            # a note that did not is misread silently and identically every
            # time. The doctor sees it in the details drawer, but seeing a
            # pre-filled box is not the same as checking it, and a wrong date
            # of birth is what an insurer rejects the whole claim on.
            recheck = None if (attr == "dob" and dob_from_picker) else _date_recheck(field, value)
            # A blank demographic is held, not settled. The website asks for
            # name and date of birth only, so NRIC, phone, address and policy
            # arrive empty; marked settled, the review screen would start the
            # row confirmed and the PDF would print a box nobody looked at.
            # Held rather than filled: demographics are never inferred.
            blank = value is None or (isinstance(value, str) and not value.strip())
            rows.append(
                MappedField(
                    field_id=field.id,
                    pdf_field_name=field.pdf_field_name,
                    field_type=field.type,
                    label=field.display_label,
                    help=field.description,
                    value=None if blank else value,
                    fill_from=attr if record is None else None,
                    status="missing" if blank else "demographic",
                    source=None,
                    needs_review=blank or recheck is not None,
                    recheck=recheck,
                    options=field.options,
                    # Demographics carry a step too: on a wizard they are
                    # usually the verification step, and a plan grouped by step
                    # has to account for them or that step looks empty.
                    step=field.step,
                )
            )
            continue

        answer = answers.get(field.id) or FieldAnswer(value=None, status="missing", source=None)
        value = answer.value
        status = answer.status
        needs_review = status != "extracted"
        if isinstance(value, str) and redaction_map is not None:
            merged, unresolved = remerge(value, redaction_map)
            if unresolved:
                # Never let a raw token near the PDF; make the doctor fill it.
                value, status, needs_review = None, "missing", True
            else:
                value = merged
        # Never lowers the bar: a row already held stays held. The unresolved
        # token branch above blanked the value, so that row gets no recheck
        # reason and keeps the one its status gives it.
        recheck = _date_recheck(field, value) or _text_date_recheck(field, value)

        # The citation and its argument get the same treatment the value got.
        # Both were written against the REDACTED note, so a sentence naming the
        # patient comes back as "[PATIENT] seen 02/08" and can never be found
        # in the doctor's own paste — the citation fails silently on exactly
        # the sentences that carry an identifier. And an unresolved token is
        # worse than no citation at all: it is a citation the doctor cannot
        # check, rendered exactly like one they can. So it is dropped rather
        # than shown, which costs a highlight and never a wrong one.
        source = _remerged_or_none(answer.source, redaction_map)
        # Each quote is then looked for in the note the doctor actually sent.
        # An extracted answer with nothing to point at is held: "extracted"
        # is the model's claim that the notes say it, and this is the check.
        sources, spans = _checked_quotes(answer.sources, note, redaction_map) if note else ([], [])
        if note and status == "extracted" and value is not None and not spans and recheck is None:
            recheck = QUOTE_NOT_FOUND
        # Only an inference argues for itself. An extracted value is in the
        # sentence it quotes, so a sentence explaining it is the model
        # rationalising something it read straight off the page.
        reasoning = (
            _remerged_or_none(answer.reasoning, redaction_map)
            if status == "inferred"
            else None
        )

        rows.append(
            MappedField(
                field_id=field.id,
                pdf_field_name=field.pdf_field_name,
                field_type=field.type,
                label=field.display_label,
                help=field.description,
                value=value,
                status=status,
                source=source,
                sources=sources,
                spans=spans,
                reasoning=reasoning,
                needs_review=needs_review or recheck is not None,
                recheck=recheck,
                options=field.options,
                step=field.step,
            )
        )
        # Nothing in the notes, and the form says what silence usually means.
        # Offered, never settled: the row is held exactly like a guess.
        if (
            defaults
            and field.id in llm_ids
            and field.default_if_unmentioned is not None
            and status == "missing"
        ):
            rows[-1] = rows[-1].model_copy(
                update={
                    "value": field.default_if_unmentioned,
                    "status": "default",
                    "needs_review": True,
                    "recheck": DEFAULT_RECHECK,
                }
            )
    return _reconcile_follow_ups(schema, rows)
