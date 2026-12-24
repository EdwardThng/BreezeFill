"""The doctor's own boxes on a form: which they are, and signing one.

Of the ~23 doctor-ish labels on the real forms only a handful mean the doctor
filling the form in. Putting this doctor's name in "Referring doctor" is a
false statement on a signed claim, so which boxes are theirs is an exact list,
and the refusals are asserted beside the matches.
"""

from __future__ import annotations

import base64
import io
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))
pymupdf = pytest.importorskip("pymupdf")

import main
from form_layout import practitioner_for
from mapping import FormField

client = TestClient(main.app)
FIXTURES = Path(__file__).parent / "fixtures" / "schemas"


@pytest.fixture(autouse=True)
def checked_forms(monkeypatch):
    """The hand-checked forms, which the server no longer loads itself."""
    for path in FIXTURES.glob("*.json"):
        schema = main.load_form_schema(path)
        monkeypatch.setitem(main.FORM_SCHEMAS, schema.form_id, schema)


def _png() -> str:
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGBA", (300, 100), (200, 0, 0, 255)).save(out, "PNG")
    return base64.b64encode(out.getvalue()).decode()


def _field(label, **over):
    return FormField(id="x", type="text", source="llm", label=label, pdf_field_name="x", **over)


EXPECTED = {
    "aia_ghs_claim": {
        "doctor_name_designation": ["full_name"],
        "clinic_name_address": ["clinic_name", "clinic_address"],
        "physician_signature": ["signature"],
        "physician_date": ["sign_date"],
    },
    "aia_group_hs_claim": {"physician_signature": ["signature"], "physician_date": ["sign_date"]},
    "aia_medical_report": {
        "attending_doctor_name": ["full_name"],
        "attending_doctor_mcr": ["mcr_number"],
        "attending_doctor_signature": ["signature"],
        "attending_doctor_date": ["sign_date"],
    },
    "ge_ghs_claim": {
        "doctor_details": ["full_name", "clinic_address"],
        "doctor_signature": ["signature"],
        "doctor_date": ["sign_date"],
    },
    "henner_prior_agreement": {
        "attending_physician": ["full_name", "clinic_address", "clinic_phone"],
        "physician_signature": ["signature"],
    },
    "prudential_medical_report": {
        "specialist_name": ["full_name"],
        "mcr_no": ["mcr_number"],
        "medical_institution": ["clinic_name"],
        "specialist_signature": ["signature"],
        "specialist_date": ["sign_date"],
    },
}


@pytest.mark.parametrize("form_id", EXPECTED)
def test_exactly_these_boxes_are_the_doctors_own(form_id):
    # Exact, both ways: a box added here by accident (Referring doctor,
    # Patient's regular doctor) fails as loudly as one that went missing.
    fields = client.post(f"/forms/{form_id}/layout", json={}).json()["fields"]
    assert {f["id"]: f["practitioner"] for f in fields if f["practitioner"]} == EXPECTED[form_id]
    assert not any(f["practitioner_by_label"] for f in fields)


@pytest.mark.parametrize("label,parts", [
    ("Your MCR number", ["mcr_number"]),
    ("Name of attending doctor", ["full_name"]),
    ("Attending doctor's name:", ["full_name"]),
    ("Name and address of your clinic", ["clinic_name", "clinic_address"]),
])
def test_an_uploaded_forms_box_is_matched_by_exact_label(label, parts):
    assert practitioner_for(_field(label)) == (parts, True)


@pytest.mark.parametrize("label", [
    "Referring doctor", "Patient's regular doctor", "Name of doctor", "Name of clinic",
    "Doctor who made that diagnosis", "Previous / referring doctor", "MCR number of referring doctor",
    "Name of attending doctor at the hospital", "Name of patient", "Address",
])
def test_anyone_elses_box_is_refused(label):
    assert practitioner_for(_field(label)) == ([], False)


def test_a_patients_box_is_never_the_doctors_whatever_it_says():
    assert practitioner_for(_field("Your MCR number", filled_by="patient")) == ([], False)


def _red_pixels(pdf: bytes, page: int, box: dict) -> int:
    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        clip = pymupdf.Rect(box["x"], box["y"], box["x"] + box["w"], box["y"] + box["h"])
        pix = doc[page - 1].get_pixmap(clip=clip, colorspace=pymupdf.csRGB)
        s = pix.samples
        return sum(1 for i in range(0, len(s), 3) if s[i] > 150 and s[i + 1] < 60 and s[i + 2] < 60)


@pytest.mark.parametrize("form_id", EXPECTED)
def test_a_signed_box_carries_the_signature_and_an_unsigned_one_does_not(form_id):
    fields = client.post(f"/forms/{form_id}/layout", json={}).json()["fields"]
    sign = next(f for f in fields if f["practitioner"] == ["signature"])
    box = sign["boxes"][0]
    signed = client.post(f"/forms/{form_id}/pdf", json={
        "values": {}, "signature": _png(), "signed": [sign["id"]],
    })
    assert signed.status_code == 200, signed.text
    assert _red_pixels(signed.content, box["page"], box) > 50
    # Sending a signature without naming a box signs nothing.
    unsigned = client.post(f"/forms/{form_id}/pdf", json={"values": {}, "signature": _png()})
    assert _red_pixels(unsigned.content, box["page"], box) == 0


@pytest.mark.parametrize("target", ["employee_signature", "physician_date", "final_diagnosis", "nonsense"])
def test_only_the_doctors_own_signature_box_can_be_signed(target):
    response = client.post("/forms/aia_group_hs_claim/pdf", json={
        "values": {}, "signature": _png(), "signed": [target],
    })
    assert response.status_code == 422


def test_a_bad_signature_is_refused_rather_than_left_off_silently():
    for signature in (None, base64.b64encode(b"nope").decode()):
        response = client.post("/forms/aia_group_hs_claim/pdf", json={
            "values": {}, "signature": signature, "signed": ["physician_signature"],
        })
        assert response.status_code == 422


@pytest.mark.parametrize("form_id", [f for f in EXPECTED if f != "henner_prior_agreement"])  # prints no date
def test_the_signing_date_is_written_on_its_own_line(form_id):
    fields = client.post(f"/forms/{form_id}/layout", json={}).json()["fields"]
    date = next(f for f in fields if f["practitioner"] == ["sign_date"])
    assert date["signature"] is False
    assert date["id"] not in {f.id for f in main.FORM_SCHEMAS[form_id].llm_fields}
    pdf = client.post(f"/forms/{form_id}/pdf", json={"values": {date["id"]: "23/12/26"}})
    assert pdf.status_code == 200, pdf.text
    box = date["boxes"][0]
    with pymupdf.open(stream=pdf.content, filetype="pdf") as doc:
        page = doc[box["page"] - 1]
        found = page.search_for("23/12/26") or [w.rect for w in page.widgets() if w.field_value == "23/12/26"]
    assert len(found) == 1
    assert abs(found[0].x0 - box["x"]) < 12 and box["y"] - 4 <= found[0].y1 <= box["y"] + box["h"] + 4


# The website's forms are derived, not hand-written: the checked boxes are laid
# over them by the PDF's own hash (doctor_boxes.py).


def _id(stem: str) -> str:
    return main.load_form_schema(FIXTURES / f"{stem}.json").form_id


SHIPPED = {
    "ad14e1c147c67caf3bcb63fb412f94de": "aia_ghs_claim",
    "e11f178b85e92757b21c5406ea97cd37": "ge_ghs_claim",
}


@pytest.mark.parametrize("key", SHIPPED)
def test_a_shipped_form_keeps_its_own_fields_and_gains_the_doctors_boxes(key, monkeypatch):
    from form_bank import build_bank

    for name in ("BLOB_READ_WRITE_TOKEN", "BREEZEFILL_FORM_BANK_DIR"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(main, "_BANK", build_bank())  # production today: no store
    derived = main.bank().get_schema(key)
    body = client.post("/forms/known", json={"sha256": key + "0" * 32}).json()
    assert body["known"] is True
    assert body["insurer"] in ("AIA", "Great Eastern")
    got = {f["pdf_field_name"]: f["practitioner"] for f in body["schema"]["fields"] if f["practitioner"]}
    checked = main.FORM_SCHEMAS[_id(SHIPPED[key])]
    assert got == {f.pdf_field_name: f.practitioner for f in checked.fields if f.practitioner}
    assert {f.id for f in derived.fields} <= {f["id"] for f in body["schema"]["fields"]}


def test_a_derived_scan_gains_the_signature_and_date_it_leaves_out():
    from doctor_boxes import with_doctor_boxes

    checked = main.FORM_SCHEMAS[_id("aia_group_hs_claim")]
    bare = checked.model_copy(update={"fields": [f for f in checked.fields if not f.practitioner]})
    out = with_doctor_boxes("951dae28bbd12b77712b1ec7b9925571", bare)
    assert [f.practitioner for f in out.fields if f.practitioner] == [["signature"], ["sign_date"]]
    # Any other PDF is left exactly as it was read.
    assert with_doctor_boxes("0" * 32, bare) is bare
