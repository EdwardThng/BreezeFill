"""Follow-up questions: "18a) ... Yes / No" and then "If yes, elaborate".

A follow-up only applies when its parent question has one particular answer.
The schema says so with `depends_on`, and three things follow from it:

- **The model is told**, so it does not write details under a "No".
- **The server never drops an answer.** When the parent and its follow-up
  disagree, which one is wrong is the doctor's call, so the parent is held for
  a click and the follow-up keeps what the notes said.
- **A proposed default does not survive a follow-up the notes answered.**
  "No" is offered because the notes are silent about the question; details in
  the notes mean they are not.

Greying a follow-up whose parent says "No" is the review page's job, and is
tested there. All offline: no model call is made anywhere in this file.
"""

from __future__ import annotations

import json
import sys
from datetime import date
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).parent))

from mapping import (
    DEFAULT_RECHECK,
    FOLLOW_UP_CONFLICT,
    FOLLOW_UP_CONFLICT_DETAIL,
    FOLLOW_UP_UNANSWERED_PARENT,
    SYSTEM_PROMPT,
    FieldAnswer,
    FormSchema,
    assemble_claim,
    assemble_redacted,
    load_form_schema,
    map_fields,
)
from redaction import PatientRecord

SCHEMAS = Path(__file__).parent / "fixtures" / "schemas"

NOTE = "Seen 07/03/2026. Tooth abscess, lower left molar. Referred to dentist."


def record() -> PatientRecord:
    return PatientRecord(full_name="Lim Wei Ling", dob=date(1988, 2, 4), insurer="AIA", clinical_text=NOTE)


def schema(**child) -> FormSchema:
    return FormSchema.model_validate(
        {
            "form_id": "follow_ups",
            "pdf_path": "forms/dev_sample.pdf",
            "fields": [
                {
                    "id": "dental",
                    "pdf_field_name": "D",
                    "type": "checkbox",
                    "source": "llm",
                    "label": "Dental treatment?",
                    "options": ["Yes", "No"],
                    "default_if_unmentioned": "No",
                },
                {
                    "id": "dental_detail",
                    "pdf_field_name": "DD",
                    "type": "text",
                    "source": "llm",
                    "label": "If yes, elaborate",
                    "depends_on": {"field": "dental", "equals": "Yes"},
                    **child,
                },
                {"id": "dx", "pdf_field_name": "X", "type": "text", "source": "llm"},
            ],
        }
    )


SCHEMA = schema()
DETAIL = FieldAnswer(value="Tooth abscess", status="extracted", sources=["Tooth abscess, lower left molar"])


def rows(answers: dict[str, FieldAnswer], **kwargs) -> dict:
    return {r.field_id: r for r in assemble_claim(SCHEMA, record(), answers, {}, **kwargs)}


# ---------------------------------------------------------------------------
# A link has to point somewhere real
# ---------------------------------------------------------------------------


def _with_link(link: dict, parent: dict | None = None) -> dict:
    return {
        "form_id": "bad",
        "pdf_path": "forms/dev_sample.pdf",
        "fields": [
            parent
            or {"id": "p", "pdf_field_name": "P", "type": "checkbox", "source": "llm", "options": ["Yes", "No"]},
            {"id": "c", "pdf_field_name": "C", "type": "text", "source": "llm", "depends_on": link},
        ],
    }


def test_a_follow_up_naming_a_question_the_form_does_not_have_is_refused():
    with pytest.raises(ValidationError, match="depends on"):
        FormSchema.model_validate(_with_link({"field": "nope", "equals": "Yes"}))


def test_a_follow_up_opened_by_an_answer_its_parent_does_not_offer_is_refused():
    with pytest.raises(ValidationError, match="does not offer"):
        FormSchema.model_validate(_with_link({"field": "p", "equals": "Maybe"}))


def test_a_follow_up_cannot_depend_on_itself():
    with pytest.raises(ValidationError, match="depends on"):
        FormSchema.model_validate(_with_link({"field": "c", "equals": "Yes"}))


def test_follow_ups_cannot_go_round_in_a_circle():
    data = _with_link({"field": "p", "equals": "Yes"})
    data["fields"][0] = {
        "id": "p",
        "pdf_field_name": "P",
        "type": "checkbox",
        "source": "llm",
        "options": ["Yes", "No"],
        "depends_on": {"field": "c2", "equals": "Yes"},
    }
    data["fields"].append(
        {
            "id": "c2",
            "pdf_field_name": "C2",
            "type": "checkbox",
            "source": "llm",
            "options": ["Yes", "No"],
            "depends_on": {"field": "p", "equals": "Yes"},
        }
    )
    with pytest.raises(ValidationError, match="circle"):
        FormSchema.model_validate(data)


def test_a_single_tick_box_opens_its_follow_up_when_ticked():
    parent = {"id": "p", "pdf_field_name": "P", "type": "checkbox", "source": "llm"}
    FormSchema.model_validate(_with_link({"field": "p", "equals": True}, parent))
    with pytest.raises(ValidationError, match="does not offer"):
        FormSchema.model_validate(_with_link({"field": "p", "equals": "Yes"}, parent))


def test_a_text_question_cannot_open_a_follow_up():
    parent = {"id": "p", "pdf_field_name": "P", "type": "text", "source": "llm"}
    with pytest.raises(ValidationError, match="does not offer"):
        FormSchema.model_validate(_with_link({"field": "p", "equals": "Yes"}, parent))


def test_a_well_formed_follow_up_loads():
    assert SCHEMA.fields[1].depends_on.field == "dental"
    assert SCHEMA.fields[1].depends_on.equals == "Yes"


# ---------------------------------------------------------------------------
# What the model is told
# ---------------------------------------------------------------------------


def _captured_prompt(schema: FormSchema) -> list[dict]:
    seen = {}

    def create(**kwargs):
        seen["prompt"] = kwargs["messages"][0]["content"]
        return SimpleNamespace(
            stop_reason="end_turn", content=[SimpleNamespace(type="text", text='{"fields": []}')]
        )

    map_fields(schema, "[PATIENT] seen.", client=SimpleNamespace(messages=SimpleNamespace(create=create)))
    listing = seen["prompt"].split("Form fields to fill:\n", 1)[1].split("\n\nDe-identified", 1)[0]
    return json.loads(listing)


def test_the_model_is_told_which_answer_a_follow_up_hangs_on():
    lines = {line["id"]: line for line in _captured_prompt(SCHEMA)}
    assert lines["dental_detail"]["only_if"] == {"field": "dental", "equals": "Yes"}


def test_an_ordinary_question_carries_no_condition():
    lines = {line["id"]: line for line in _captured_prompt(SCHEMA)}
    assert "only_if" not in lines["dental"]
    assert "only_if" not in lines["dx"]


def test_the_system_prompt_explains_only_if():
    assert '"only_if"' in SYSTEM_PROMPT


# ---------------------------------------------------------------------------
# The parent and its follow-up, after the model has answered
# ---------------------------------------------------------------------------


def test_yes_with_details_is_left_exactly_as_answered():
    # The positive case: nothing to reconcile, nothing held that was not held.
    answers = {
        "dental": FieldAnswer(value="Yes", status="extracted", sources=["Referred to dentist"]),
        "dental_detail": DETAIL,
    }
    out = rows(answers, defaults=True)
    assert out["dental"].value == "Yes"
    assert out["dental"].needs_review is False
    assert out["dental"].recheck is None
    assert out["dental_detail"].value == "Tooth abscess"
    assert out["dental_detail"].needs_review is False


def test_no_with_details_holds_the_parent_and_keeps_the_details():
    answers = {
        "dental": FieldAnswer(value="No", status="extracted", sources=["Referred to dentist"]),
        "dental_detail": DETAIL,
    }
    out = rows(answers)
    assert out["dental"].value == "No"
    assert out["dental"].needs_review is True
    assert out["dental"].recheck == FOLLOW_UP_CONFLICT
    # Never dropped by the server: which of the two is wrong is the doctor's call.
    assert out["dental_detail"].value == "Tooth abscess"
    assert out["dental_detail"].sources == ["Tooth abscess, lower left molar"]
    # Held too: a list view with no greying would otherwise write it under "No"
    # the moment the doctor confirms the parent.
    assert out["dental_detail"].needs_review is True
    assert out["dental_detail"].recheck == FOLLOW_UP_CONFLICT_DETAIL


def test_no_with_no_details_is_left_alone():
    answers = {"dental": FieldAnswer(value="No", status="extracted", sources=["Referred to dentist"])}
    out = rows(answers)
    assert out["dental"].needs_review is False
    assert out["dental"].recheck is None
    assert out["dental_detail"].value is None


def test_details_under_an_unanswered_question_are_held():
    out = rows({"dental_detail": DETAIL})
    assert out["dental_detail"].value == "Tooth abscess"
    assert out["dental_detail"].needs_review is True
    assert out["dental_detail"].recheck == FOLLOW_UP_UNANSWERED_PARENT


def test_details_in_the_notes_stop_the_parent_proposing_no():
    # "No" is proposed because the notes are silent. These ones are not.
    out = rows({"dental_detail": DETAIL}, defaults=True)
    assert out["dental"].value is None
    assert out["dental"].status == "missing"
    assert out["dental"].recheck != DEFAULT_RECHECK
    assert out["dental_detail"].value == "Tooth abscess"
    assert out["dental_detail"].recheck == FOLLOW_UP_UNANSWERED_PARENT


def test_an_empty_follow_up_still_lets_the_parent_propose_no():
    out = rows({}, defaults=True)
    assert out["dental"].value == "No"
    assert out["dental"].status == "default"
    assert out["dental_detail"].value is None


def test_the_extension_rows_are_reconciled_the_same_way():
    answers = {
        "dental": FieldAnswer(value="No", status="extracted", sources=["Referred to dentist"]),
        "dental_detail": DETAIL,
    }
    out = {r.field_id: r for r in assemble_redacted(SCHEMA, answers)}
    assert out["dental"].needs_review is True
    assert out["dental"].recheck == FOLLOW_UP_CONFLICT
    assert out["dental_detail"].value == "Tooth abscess"


# ---------------------------------------------------------------------------
# The real form
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("letter", "abcde")
def test_aia_question_18s_elaboration_hangs_on_its_yes(letter):
    form = load_form_schema(SCHEMAS / "aia_group_hs_claim.json")
    detail = next(f for f in form.fields if f.id == f"related_{letter}_detail")
    assert detail.depends_on is not None
    assert detail.depends_on.field == f"related_{letter}"
    assert detail.depends_on.equals == "Yes"


@pytest.mark.parametrize(
    "child, parent, answer",
    [
        ("prior_symptoms_detail", "prior_symptoms", "Yes"),
        ("similar_condition_detail", "similar_condition", "Yes"),
        ("prior_doctor_name", "prior_treatment", "Yes"),
        ("prior_consult_date", "prior_treatment", "Yes"),
        ("prior_clinic_name", "prior_treatment", "Yes"),
        ("prior_clinic_address", "prior_treatment", "Yes"),
        # "If 'No' please give date service was terminated": opened by No.
        ("followup_status", "still_under_care", "No"),
    ],
)
def test_aia_details_hang_on_the_answer_that_asks_for_them(child, parent, answer):
    form = load_form_schema(SCHEMAS / "aia_group_hs_claim.json")
    detail = next(f for f in form.fields if f.id == child)
    assert detail.depends_on is not None, f"{child} stays red after {parent} is answered against it"
    assert (detail.depends_on.field, detail.depends_on.equals) == (parent, answer)


def _question_number(label: str) -> str | None:
    import re

    m = re.match(r"\s*(\d+[a-z]?)\)", label or "")
    return m.group(1) if m else None


@pytest.mark.parametrize("path", sorted([*SCHEMAS.glob("*.json"), *(Path(__file__).parent.parent / "backend/schemas").glob("*.json")]), ids=lambda p: p.stem)
def test_every_written_answer_under_a_tick_question_carries_a_link(path):
    # A box printed under "10) ... Yes / No" belongs to that question. Without
    # a link, ticking the answer that skips it leaves it red, demanding an
    # answer the form does not ask for. Matched by the printed question number
    # on the same page: numbering restarts per section ("3)" on page 1 is the
    # employee's, "3)" on page 2 the doctor's).
    form = load_form_schema(path)
    parents = {
        (f.box.page if f.box else None, _question_number(f.label)): f
        for f in form.fields
        if f.type == "checkbox" and f.options and _question_number(f.label)
    }
    unlinked = [
        f.id
        for f in form.fields
        if f.type != "checkbox"
        and not f.signature
        and (f.box.page if f.box else None, _question_number(f.label)) in parents
        and f.depends_on is None
    ]
    assert unlinked == []


def test_the_link_check_sees_a_missing_link():
    # The positive case for the check above: drop one link and it is caught.
    raw = json.loads((SCHEMAS / "aia_group_hs_claim.json").read_text())
    for f in raw["fields"]:
        if f["id"] == "related_c_detail":
            f.pop("depends_on")
    form = FormSchema.model_validate(raw)
    assert _question_number("18c) If yes, elaborate") == "18c"
    parents = {_question_number(f.label) for f in form.fields if f.type == "checkbox" and f.options}
    assert any(
        f.id == "related_c_detail" and f.depends_on is None and _question_number(f.label) in parents
        for f in form.fields
    )
