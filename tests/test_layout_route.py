"""POST /forms/{id}/layout, and what /map and the fill route do for the
form-shaped review page.

The layout route is the page's picture of the blank form. It reads no patient
data and calls no model, so a test needs no stub for either — and it asserts
that, by failing loudly if the model is reached.
"""

from __future__ import annotations

import io
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

pytest.importorskip("pymupdf")

import main
from mapping import FieldAnswer

client = TestClient(main.app)

SCAN = "aia_group_hs_claim"

NOTE = (
    "Name: Lim Wei Ling\n"
    "07/03/26 - Seen at clinic. C/o fever, sore throat x 3/7.\n"
    "Dx: Acute tonsillitis (J03.9)."
)
PATIENT = {
    "full_name": "Lim Wei Ling",
    "dob": "1988-02-04",
    "insurer": "AIA",
    "clinical_text": NOTE,
}


@pytest.fixture(autouse=True)
def no_model(monkeypatch):
    schema = main.load_form_schema(Path(__file__).parent / "fixtures/schemas/aia_group_hs_claim.json")
    monkeypatch.setitem(main.FORM_SCHEMAS, schema.form_id, schema)
    monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")

    def fake_map_fields(schema, redacted_text, client=None, model=None):
        return {
            "final_diagnosis": FieldAnswer(
                value="Acute tonsillitis", status="extracted", sources=["Dx: Acute tonsillitis"]
            ),
            "icd_code_1": FieldAnswer(
                value="J03.9", status="extracted", sources=["Acute tonsillitis (J03.9)"]
            ),
        }

    monkeypatch.setattr(main, "map_fields", fake_map_fields)


# ---------------------------------------------------------------------------
# The layout route
# ---------------------------------------------------------------------------


def test_the_layout_of_a_form_in_the_repo_needs_nothing_sent(monkeypatch):
    def boom(*args, **kwargs):
        raise AssertionError("the layout route reached the model")

    monkeypatch.setattr(main, "map_fields", boom)
    response = client.post(f"/forms/{SCAN}/layout", json={})
    assert response.status_code == 200, response.text
    body = response.json()
    assert len(body["pages"]) == 2
    ids = {f["id"] for f in body["fields"]}
    assert {"bank_name", "bank_account_no", "patient_name"} <= ids
    # Which answer opens a follow-up is part of the form, and the page greys
    # the follow-up live as the doctor changes that answer.
    by_id = {f["id"]: f for f in body["fields"]}
    assert by_id["related_a_detail"]["depends_on"] == {"field": "related_a", "equals": "Yes"}
    assert by_id["bank_name"]["depends_on"] is None


def test_a_web_form_has_no_layout():
    response = client.post("/forms/wizard_test_v1/layout", json={})
    assert response.status_code == 422


def test_an_unknown_form_has_no_layout():
    assert client.post("/forms/nope/layout", json={}).status_code == 404


# ---------------------------------------------------------------------------
# /map, as the website calls it
# ---------------------------------------------------------------------------


def _rows() -> dict:
    response = client.post("/map", json={"form_id": SCAN, "patient": PATIENT})
    assert response.status_code == 200, response.text
    return {r["field_id"]: r for r in response.json()["fields"]}


def test_the_typed_name_and_birth_date_fill_their_boxes_settled():
    rows = _rows()
    assert rows["patient_name"]["value"] == "Lim Wei Ling"
    assert rows["employee_name"]["value"] == "Lim Wei Ling"
    assert rows["patient_name"]["needs_review"] is False
    # 04/02/88 could be read either way round from prose; from the website's
    # date picker it could not, so it is not held.
    assert rows["employee_dob"]["value"] == "04/02/88"
    assert rows["employee_dob"]["needs_review"] is False


def test_each_answer_says_where_in_the_note_it_came_from():
    row = _rows()["final_diagnosis"]
    start, end = row["spans"][0]
    assert NOTE[start:end] == "Dx: Acute tonsillitis"


def test_an_unmentioned_yes_no_question_is_proposed_as_no_and_held():
    row = _rows()["other_insurers"]
    assert row["value"] == "No"
    assert row["status"] == "default"
    assert row["needs_review"] is True


def test_a_patients_box_comes_back_empty():
    row = _rows()["bank_name"]
    assert row["value"] is None


# ---------------------------------------------------------------------------
# The download
# ---------------------------------------------------------------------------


def test_a_tick_and_a_comb_code_land_in_their_printed_squares():
    import pymupdf

    values = {"other_insurers": "No", "icd_code_1": "J03.9", "final_diagnosis": "Acute tonsillitis"}
    response = client.post(f"/forms/{SCAN}/pdf", json={"values": values})
    assert response.status_code == 200, response.text
    with pymupdf.open(stream=response.content, filetype="pdf") as doc:
        page1 = [(w[0], w[1], w[4]) for w in doc[0].get_text("words")]
        page2 = [(w[0], w[1], w[4]) for w in doc[1].get_text("words")]

    schema = main.FORM_SCHEMAS[SCAN]
    no_box = next(f for f in schema.fields if f.id == "other_insurers").option_boxes["No"]
    ticks = [w for w in page1 if w[2] == "X"]
    assert len(ticks) == 1
    x, y, _ = ticks[0]
    assert no_box.x - 1 <= x <= no_box.x + no_box.w
    # The word itself is never written across the question.
    assert not any(w[2] == "No" and w[1] > 300 for w in page1)

    icd = next(f for f in schema.fields if f.id == "icd_code_1").box
    chars = sorted(w for w in page2 if icd.y <= w[1] <= icd.y + icd.h and icd.x <= w[0] <= icd.x + icd.w)
    assert [c for _, _, c in chars] == ["J", "0", "3", "9"]


# ---------------------------------------------------------------------------
# A carried schema cannot point the server at its own files
# ---------------------------------------------------------------------------


def _forged(pdf_path: str, form_id: str = "aia_group_hs_claim") -> dict:
    """An uploaded form's schema, edited to name a file on the server."""
    schema = main.FORM_SCHEMAS[SCAN].model_dump(by_alias=True)
    schema["form_id"] = form_id
    schema["pdf_path"] = pdf_path
    return schema


UPLOAD_ID = "upload_" + "0" * 32


@pytest.mark.parametrize("route", ["layout", "pdf"])
def test_a_carried_schema_cannot_name_a_file_on_the_server(route):
    # The path is a real PDF in this checkout, reached the long way round: if
    # the server opened it, any PDF the process can read would be served back.
    forged = _forged("forms/../forms/scans_unsupported/aia_group_hs_claim.pdf")
    body = {"schema": forged} if route == "layout" else {"schema": forged, "values": {}}
    response = client.post(f"/forms/{UPLOAD_ID}/{route}", json=body)
    assert response.status_code == 422, response.text


def test_a_carried_schema_must_be_for_the_form_it_was_sent_with():
    forged = _forged(f"bank://{'1' * 32}.pdf", form_id="upload_" + "1" * 32)
    response = client.post(f"/forms/{UPLOAD_ID}/layout", json={"schema": forged})
    assert response.status_code == 422, response.text


def test_an_uploaded_forms_own_schema_is_still_honoured():
    # The positive case beside the refusals: the schema an upload hands back
    # gets past the check, as far as needing its PDF — which this test did not
    # send, and an empty bank does not hold.
    own = _forged(f"bank://{'0' * 32}.pdf", form_id=UPLOAD_ID)
    response = client.post(f"/forms/{UPLOAD_ID}/layout", json={"schema": own})
    assert response.status_code == 410, response.text
