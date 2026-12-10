"""What the form-shaped review page needs from the mapping layer.

The website's step 2 is the blank form itself, with every answer shaded into
its own box and the notes beside it. That asks four things of mapping that the
row list never did:

- **Every quote is found in the doctor's own note, or it is not shown.** The
  page lights up the words an answer came from. A quote that is not in the
  note lights up nothing, and an "extracted" answer with nothing to point at
  is not one the doctor can check at a glance, so it is held.
- **An answer can rest on more than one quote.** An admission period is two
  dates from two sentences; hovering it has to show both.
- **Who writes a box is the schema's call, never the model's.** A box the
  patient or employer fills is never sent to the model at all.
- **A yes/no question the notes never touch can propose its form's default**
  ("No"), but only as a held answer the doctor has to click.

All offline. No model call is made anywhere in this file.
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
    QUOTE_NOT_FOUND,
    SYSTEM_PROMPT,
    FieldAnswer,
    FormSchema,
    assemble_claim,
    build_output_schema,
    map_fields,
)
from redaction import PatientRecord

NOTE = (
    "Seen 07/03/2026. C/o fever, sore throat x 3/7.\n"
    "Admitted   to ward 02/08/2026.\n"
    "Discharged 04/08/2026, well.\n"
    "Dx: Acute tonsillitis."
)


def record(**overrides) -> PatientRecord:
    base = {
        "full_name": "Lim Wei Ling",
        "dob": date(1988, 2, 4),
        "insurer": "AIA",
        "clinical_text": NOTE,
    }
    base.update(overrides)
    return PatientRecord(**base)


SCHEMA = FormSchema.model_validate(
    {
        "form_id": "review_shape",
        "pdf_path": "forms/dev_sample.pdf",
        "fields": [
            {"id": "name", "pdf_field_name": "N", "type": "text", "source": "demographics.full_name"},
            {
                "id": "dob_short",
                "pdf_field_name": "D",
                "type": "date",
                "source": "demographics.dob",
                "description": "Date of birth (DD/MM/YY)",
            },
            {"id": "dx", "pdf_field_name": "X", "type": "text", "source": "llm"},
            {"id": "admission_period", "pdf_field_name": "A", "type": "text", "source": "llm"},
            {
                "id": "other_insurer",
                "pdf_field_name": "O",
                "type": "checkbox",
                "source": "llm",
                "options": ["Yes", "No"],
                "default_if_unmentioned": "No",
            },
            {
                "id": "bank_name",
                "pdf_field_name": "B",
                "type": "text",
                "source": "manual",
                "filled_by": "patient",
            },
            {
                "id": "dependant_name",
                "pdf_field_name": "DN",
                "type": "text",
                "source": "manual",
                "hint": "Only if the patient is a dependant.",
            },
        ],
    }
)


def rows(answers: dict[str, FieldAnswer], **kwargs) -> dict:
    return {r.field_id: r for r in assemble_claim(SCHEMA, kwargs.pop("rec", record()), answers, {}, **kwargs)}


# ---------------------------------------------------------------------------
# Who writes a box
# ---------------------------------------------------------------------------


def test_only_the_doctors_llm_boxes_reach_the_model():
    assert [f.id for f in SCHEMA.llm_fields] == ["dx", "admission_period", "other_insurer"]


def test_a_patient_box_is_never_in_the_output_grammar():
    grammar = build_output_schema(SCHEMA.llm_fields)
    ids = grammar["properties"]["fields"]["items"]["properties"]["id"]["enum"]
    assert "bank_name" not in ids
    assert "dependant_name" not in ids


def test_a_patient_box_marked_llm_is_still_kept_from_the_model():
    # Belt and braces: whoever writes a schema may leave source as "llm" on a
    # box they also marked as the patient's. The model still never sees it.
    schema = FormSchema.model_validate(
        {
            "form_id": "s",
            "pdf_path": "forms/dev_sample.pdf",
            "fields": [
                {"id": "a", "pdf_field_name": "A", "type": "text", "source": "llm", "filled_by": "employer"},
                {"id": "b", "pdf_field_name": "B", "type": "text", "source": "llm"},
            ],
        }
    )
    assert [f.id for f in schema.llm_fields] == ["b"]


def test_the_patients_own_details_can_never_be_greyed_out():
    # A demographic box is the doctor's by definition: it is copied from what
    # they typed. Greying it would hide the one box that cannot be wrong.
    with pytest.raises(ValidationError):
        FormSchema.model_validate(
            {
                "form_id": "s",
                "pdf_path": "forms/dev_sample.pdf",
                "fields": [
                    {
                        "id": "n",
                        "pdf_field_name": "N",
                        "type": "text",
                        "source": "demographics.full_name",
                        "filled_by": "patient",
                    }
                ],
            }
        )


def test_a_tick_position_must_be_one_of_the_questions_options():
    with pytest.raises(ValidationError):
        FormSchema.model_validate(
            {
                "form_id": "s",
                "pdf_path": "forms/x.pdf",
                "fill_mode": "overlay",
                "fields": [
                    {
                        "id": "q",
                        "type": "checkbox",
                        "source": "llm",
                        "options": ["Yes", "No"],
                        "box": {"page": 1, "x": 1, "y": 1, "w": 10, "h": 10},
                        "option_boxes": {"Maybe": {"page": 1, "x": 1, "y": 1, "w": 5, "h": 5}},
                    }
                ],
            }
        )


def test_a_default_must_be_one_of_the_questions_options():
    with pytest.raises(ValidationError):
        FormSchema.model_validate(
            {
                "form_id": "s",
                "pdf_path": "forms/dev_sample.pdf",
                "fields": [
                    {
                        "id": "q",
                        "pdf_field_name": "Q",
                        "type": "checkbox",
                        "source": "llm",
                        "options": ["Yes", "No"],
                        "default_if_unmentioned": "Nope",
                    }
                ],
            }
        )


def test_a_manual_box_starts_empty_and_says_nothing():
    row = rows({})["dependant_name"]
    assert row.value is None
    assert row.status == "missing"
    assert row.sources == []


# ---------------------------------------------------------------------------
# Quotes: several per answer, each found in the note or dropped
# ---------------------------------------------------------------------------


def test_the_grammar_asks_for_a_list_of_quotes():
    item = build_output_schema(SCHEMA.llm_fields)["properties"]["fields"]["items"]
    assert set(item["required"]) == {"id", "value", "status", "sources", "reasoning"}
    assert item["properties"]["sources"] == {"type": "array", "items": {"type": "string"}}


def test_the_prompt_asks_for_one_verbatim_quote_per_fact():
    assert "sources" in SYSTEM_PROMPT
    assert "one quote per" in SYSTEM_PROMPT
    assert "..." in SYSTEM_PROMPT  # it names the ellipsis it forbids


def _client(reply: dict):
    response = SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text=json.dumps(reply))])
    return SimpleNamespace(messages=SimpleNamespace(create=lambda **_: response))


def test_a_list_of_quotes_is_parsed_and_the_first_is_still_the_source():
    reply = {
        "fields": [
            {
                "id": "admission_period",
                "value": "02/08/2026 - 04/08/2026",
                "status": "extracted",
                "sources": ["Admitted to ward 02/08/2026", "Discharged 04/08/2026"],
                "reasoning": "",
            }
        ]
    }
    answer = map_fields(SCHEMA, "redacted", client=_client(reply))["admission_period"]
    assert answer.sources == ["Admitted to ward 02/08/2026", "Discharged 04/08/2026"]
    # The extension panel reads `source`; it keeps working on the first quote.
    assert answer.source == "Admitted to ward 02/08/2026"


def test_a_reply_in_the_old_single_quote_shape_still_parses():
    reply = {"fields": [{"id": "dx", "value": "Acute tonsillitis", "status": "extracted", "source": "Dx: Acute tonsillitis."}]}
    answer = map_fields(SCHEMA, "redacted", client=_client(reply))["dx"]
    assert answer.sources == ["Dx: Acute tonsillitis."]


def test_two_quotes_give_two_highlights_in_the_doctors_own_note():
    answers = {
        "admission_period": FieldAnswer(
            value="25/08/2026 - 28/08/2026",
            status="extracted",
            sources=["Admitted to ward 02/08/2026", "Discharged 04/08/2026"],
        )
    }
    row = rows(answers)["admission_period"]
    assert row.sources == ["Admitted to ward 02/08/2026", "Discharged 04/08/2026"]
    # Found despite the note's double space: spacing and case are forgiven,
    # and the highlight covers the note's own characters.
    first, second = row.spans
    assert NOTE[first[0] : first[1]] == "Admitted   to ward 02/08/2026"
    assert NOTE[second[0] : second[1]] == "Discharged 04/08/2026"


def test_a_quote_that_is_not_in_the_note_is_dropped_and_the_answer_held():
    answers = {"dx": FieldAnswer(value="Acute tonsillitis", status="extracted", sources=["Diagnosis: tonsillitis"])}
    row = rows(answers)["dx"]
    assert row.sources == []
    assert row.spans == []
    assert row.needs_review is True
    assert row.recheck == QUOTE_NOT_FOUND


def test_an_extracted_answer_whose_quote_is_found_is_settled():
    # The positive case beside the refusal above.
    answers = {"dx": FieldAnswer(value="Acute tonsillitis", status="extracted", sources=["dx: acute TONSILLITIS"])}
    row = rows(answers)["dx"]
    assert row.needs_review is False
    assert row.recheck is None
    assert NOTE[row.spans[0][0] : row.spans[0][1]] == "Dx: Acute tonsillitis"


def test_spans_count_utf16_units_so_the_browser_marks_the_same_characters():
    # JavaScript indexes strings in UTF-16 code units. A character outside the
    # BMP is one Python index and two JavaScript ones, and every highlight
    # after it would land a character early.
    note = "\U0001F912 febrile. Dx: Acute tonsillitis."
    answers = {"dx": FieldAnswer(value="Acute tonsillitis", status="extracted", sources=["Dx: Acute tonsillitis"])}
    row = rows(answers, rec=record(clinical_text=note))["dx"]
    start, end = row.spans[0]
    utf16 = note.encode("utf-16-le")
    assert utf16[start * 2 : end * 2].decode("utf-16-le") == "Dx: Acute tonsillitis"


# ---------------------------------------------------------------------------
# Dates inside free text
# ---------------------------------------------------------------------------


def test_a_text_answer_holding_an_ambiguous_date_is_held():
    answers = {
        "admission_period": FieldAnswer(
            value="02/08/2026 - 04/08/2026",
            status="extracted",
            sources=["Admitted to ward 02/08/2026", "Discharged 04/08/2026"],
        )
    }
    row = rows(answers)["admission_period"]
    assert row.needs_review is True
    assert row.recheck is not None


def test_a_text_answer_whose_dates_read_one_way_only_is_not_held():
    note = "Admitted 25/08/2026. Discharged 28/08/2026."
    answers = {
        "admission_period": FieldAnswer(
            value="25/08/2026 - 28/08/2026",
            status="extracted",
            sources=["Admitted 25/08/2026", "Discharged 28/08/2026"],
        )
    }
    row = rows(answers, rec=record(clinical_text=note))["admission_period"]
    assert row.needs_review is False
    assert row.recheck is None


# ---------------------------------------------------------------------------
# The typed name and date of birth
# ---------------------------------------------------------------------------


def test_the_typed_name_is_copied_byte_for_byte():
    row = rows({})["name"]
    assert row.value == "Lim Wei Ling"
    assert row.status == "demographic"
    assert row.needs_review is False


def test_a_typed_date_of_birth_follows_the_boxes_short_year():
    assert rows({})["dob_short"].value == "04/02/88"


def test_a_date_of_birth_from_a_date_picker_is_not_held():
    # 04/02/1988 could be read either way round if it had been parsed out of
    # prose. Picked from a calendar, it could not: the browser sent 1988-02-04.
    row = rows({}, dob_from_picker=True)["dob_short"]
    assert row.needs_review is False
    assert row.recheck is None


def test_without_the_picker_a_day_first_date_of_birth_is_still_held():
    # Every other caller keeps the guardrail.
    row = rows({})["dob_short"]
    assert row.needs_review is True


# ---------------------------------------------------------------------------
# The default answer to a yes/no question the notes never mention
# ---------------------------------------------------------------------------


def test_an_unmentioned_yes_no_question_proposes_its_default_held():
    row = rows({}, defaults=True)["other_insurer"]
    assert row.value == "No"
    assert row.status == "default"
    assert row.needs_review is True
    assert row.recheck == DEFAULT_RECHECK


def test_an_answered_question_keeps_its_answer():
    answers = {"other_insurer": FieldAnswer(value="Yes", status="extracted", sources=["Dx: Acute tonsillitis"])}
    row = rows(answers, defaults=True)["other_insurer"]
    assert row.value == "Yes"
    assert row.status == "extracted"


def test_no_default_is_proposed_unless_the_caller_asks():
    # The extension's paths share this function and never asked for one.
    row = rows({})["other_insurer"]
    assert row.value is None
    assert row.status == "missing"


def test_a_question_with_no_declared_default_stays_empty():
    row = rows({}, defaults=True)["dx"]
    assert row.value is None
