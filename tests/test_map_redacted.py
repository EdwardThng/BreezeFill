"""POST /map-redacted — the route that is never given a patient's identifiers.

The extension redacts in the browser now, so this endpoint receives a note
that already reads `[PATIENT] presents with…` and no PatientRecord at all.
These tests are about what that changes, and every one of them is about
something the server must NOT do: fill a demographic field it was not given,
re-merge a token it has no map for, or hand back what its own backstop caught.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import main
from mapping import FieldAnswer
from main import app

client = TestClient(app)

FIELDS = [
    {"label": "Patient name", "type": "text"},
    {"label": "Diagnosis of all conditions treated", "type": "text"},
    {"label": "Date of admission", "type": "date"},
]

REDACTED = (
    "[PATIENT], NRIC [NRIC], DOB [DOB]. Admitted 14/03/2026 with acute "
    "appendicitis. Laparoscopic appendicectomy 15/03/2026."
)


@pytest.fixture
def stub_llm(monkeypatch: pytest.MonkeyPatch):
    """Answers keyed by the slug the live schema builds, with the sweep off."""

    def fake_map_fields(schema, text, client=None, model=None):
        fake_map_fields.saw = text
        answers = {}
        for field in schema.fields:
            if "diagnosis" in field.id:
                answers[field.id] = FieldAnswer(
                    value="Acute appendicitis",
                    status="extracted",
                    source="[PATIENT] presented with acute appendicitis",
                )
            elif "admission" in field.id:
                answers[field.id] = FieldAnswer(
                    value="14/03/2026", status="extracted", source="Admitted 14/03/2026"
                )
        return answers

    fake_map_fields.saw = None
    monkeypatch.setattr(main, "map_fields", fake_map_fields)
    monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")
    return fake_map_fields


def post(text: str = REDACTED, fields=None):
    return client.post(
        "/map-redacted", json={"fields": fields or FIELDS, "redacted_text": text}
    )


class TestItIsNeverGivenIdentifiers:
    def test_the_request_has_nowhere_to_put_a_patient_record(self, stub_llm) -> None:
        # Not "the extension chooses not to send one" — the model has no field
        # for it, so a caller that tried would be refused by validation.
        body = {"fields": FIELDS, "redacted_text": REDACTED, "patient": {"full_name": "Chua Beng Huat"}}
        response = client.post("/map-redacted", json=body)
        assert response.status_code == 200
        # Accepted and ignored: pydantic drops what the model does not declare.
        assert "Chua Beng Huat" not in json.dumps(response.json())

    def test_a_demographic_row_comes_back_blank_and_says_what_it_needs(self, stub_llm) -> None:
        rows = post().json()["fields"]
        name_row = next(r for r in rows if r["fill_from"] == "full_name")
        assert name_row["value"] is None
        assert name_row["status"] == "demographic"

    def test_only_demographic_rows_carry_fill_from(self, stub_llm) -> None:
        rows = post().json()["fields"]
        for row in rows:
            if row["status"] == "demographic":
                assert row["fill_from"]
            else:
                assert row["fill_from"] is None


class TestItDoesNotReMerge:
    def test_tokens_travel_back_out_untouched(self, stub_llm) -> None:
        # The map stayed in the panel, so the server cannot substitute — and
        # must not blank the row for containing a token either, which is what
        # the PDF path does when re-merge fails.
        rows = post().json()["fields"]
        diagnosis = next(r for r in rows if "diagnosis" in r["field_id"])
        assert diagnosis["source"] == "[PATIENT] presented with acute appendicitis"
        assert diagnosis["value"] == "Acute appendicitis"


class TestTheBackstop:
    def test_an_identifier_the_browser_missed_never_reaches_the_model(self, stub_llm) -> None:
        # The one real risk of redacting in the browser: a shape the JS copy
        # misses. It reaches this process — that is the bug — and the second
        # pass stops it there.
        leaked = "[PATIENT] attended with S6234567C, who is her caregiver."
        post(leaked)
        assert "S6234567C" not in stub_llm.saw
        assert "[NRIC_" in stub_llm.saw

    def test_what_the_backstop_caught_is_not_handed_back(self, stub_llm) -> None:
        # Returning it would put the identifier on the wire a second time, to
        # no purpose: the caller cannot use a map it did not build.
        leaked = "[PATIENT] attended with S6234567C."
        body = json.dumps(post(leaked).json())
        assert "S6234567C" not in body

    def test_the_backstop_reads_the_same_file_the_browser_does(self) -> None:
        # If these two ever diverge the backstop stops being a backstop: it
        # would miss exactly what the browser missed.
        shared = Path(main.__file__).resolve().parents[1] / "extension" / "privacy" / "patterns.json"
        assert shared.exists()
        from redaction import PATTERN_FILE

        assert PATTERN_FILE == shared


class TestTheGuardsItKeeps:
    def test_a_page_with_no_labels_is_refused(self, stub_llm) -> None:
        assert post(fields=[{"label": "  ", "type": "text"}]).status_code == 422

    def test_too_many_questions_is_refused_rather_than_truncated(self, stub_llm) -> None:
        many = [{"label": f"Question {i}", "type": "text"} for i in range(main.MAX_LIVE_FIELDS + 1)]
        assert post(fields=many).status_code == 413

    def test_no_api_key_is_a_503_the_panel_can_explain(self, monkeypatch) -> None:
        def boom(*args, **kwargs):
            raise TypeError("Could not resolve authentication method")

        monkeypatch.setattr(main, "map_fields", boom)
        monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")
        monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
        assert post().status_code == 503

    def test_nothing_is_stored(self, stub_llm) -> None:
        # Two identical requests, no id, nothing to fetch afterwards.
        first = post().json()
        second = post().json()
        assert first == second
        assert "claim_id" not in json.dumps(first)


def _version(text: str) -> list[int]:
    """A version as numbers, so 0.10.0 sorts after 0.9.0.

    Lexical comparison gets that pair backwards, which is the mistake that
    turns a kill switch into a switch that kills the wrong builds.
    """
    return [int(part) for part in text.split(".")]


class TestTheKillSwitch:
    """The one gap redacting in the browser cannot close by itself.

    Chrome updates an extension on its own schedule and a store review takes
    days, so a redaction bug cannot be fixed in minutes the way a server one
    can. What the server can do is refuse the old build — and a panel that
    cannot map cannot send a note it redacted badly.
    """

    def test_health_publishes_the_oldest_build_it_will_answer(self) -> None:
        body = client.get("/health").json()
        assert body["min_extension_version"] == main.MIN_EXTENSION_VERSION

    def test_the_shipped_extension_is_not_already_disowned(self) -> None:
        # A floor above the version in the manifest would refuse every install
        # on the day it shipped.
        #
        # NECESSARY BUT NOT SUFFICIENT, and believing otherwise cost a day of
        # outage. The manifest is what the repo BUILDS; what doctors RUN is what
        # the store publishes, and the two are different numbers whenever an
        # upload is pending. This assertion was green throughout 2026-08-16 and
        # 17 while every public install was being refused. The test below is the
        # one that actually guards the users.
        manifest = json.loads(
            (Path(main.__file__).resolve().parents[1] / "extension" / "manifest.json").read_text()
        )
        installed = _version(manifest["version"])
        assert installed >= _version(main.MIN_EXTENSION_VERSION)

    @pytest.mark.xfail(
        strict=True,
        reason=(
            "KNOWN AND CHOSEN, 2026-08-17: the floor is 0.3.0 and the store still "
            "publishes 0.2.1, so every public install is refused. The owner chose to "
            "publish 0.3.0 rather than lower the floor, because 0.2.1 is the build "
            "that sends identifiers to the server. strict=True means this FAILS THE "
            "SUITE the moment it starts passing — update PUBLISHED_EXTENSION_VERSION "
            "when the upload goes live, then delete this marker."
        ),
    )
    def test_the_floor_never_exceeds_the_build_doctors_actually_have(self) -> None:
        # THE INVARIANT THAT MATTERS. Chrome hands out the published build; the
        # published build asks /health whether it is still supported; a floor
        # above it means every panel refuses to send before it does anything.
        assert _version(main.PUBLISHED_EXTENSION_VERSION) >= _version(main.MIN_EXTENSION_VERSION)

    def test_the_guard_would_actually_catch_an_inversion(self) -> None:
        # The mechanism, proved separately — because the assertion above is
        # currently expected to fail, and an xfail proves nothing about whether
        # the comparison works. Without this, a typo that made `_version` return
        # a constant would look exactly like the outage.
        assert _version("0.2.1") < _version("0.3.0")
        assert not _version("0.2.1") >= _version("0.3.0")
        # Numeric, not lexical: "0.10.0" is newer than "0.9.0" and a string
        # comparison says the opposite.
        assert _version("0.10.0") > _version("0.9.0")
        assert _version("0.3.0") >= _version("0.3.0")


def test_pdf_redacted_route_preserves_checked_quotes_and_demographic_sources(monkeypatch):
    quote = "[PATIENT_1] was admitted on 14/03/2026"
    def fake_map(schema, text):
        assert text == quote
        return {"hospitalisation_details": FieldAnswer(value=quote, status="extracted", sources=[quote])}

    monkeypatch.setattr(main, "map_fields", fake_map)
    monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")
    schema = json.loads((Path(__file__).parent / "fixtures/schemas/aia_medical_report.json").read_text())
    key = "a" * 32
    schema.update(form_id=f"upload_{key}", pdf_path=f"bank://{key}.pdf")
    route = f"/forms/upload_{key}/map-redacted"
    response = client.post(route, json={"redacted_text": quote, "schema": schema})
    assert response.status_code == 200
    result = response.json()
    rows = {row["field_id"]: row for row in result["fields"]}
    assert rows["patient_name"]["fill_from"] == "full_name"
    assert rows["patient_name"]["value"] is None
    assert rows["hospitalisation_details"]["spans"] == [[0, len(quote)]]
    assert rows["hospitalisation_details"]["needs_review"] is False
    assert result["placements"]["patient_name"]["box"]["page"] == 1
    for key in ("patient", "redaction_map", "pdf_base64"):
        assert client.post(route, json={"redacted_text": quote, key: {}}).status_code == 422


def test_the_website_route_redacts_again_and_answers_in_the_browsers_words(monkeypatch):
    """What the browser missed never reaches the model that answers the form,
    and its answer comes back as sent, with the browser's own tokens intact."""
    sent = "[PHONE_1] rang. Mira Velin, tel 91234567, had a fever."
    monkeypatch.delenv("FORMFILL_DISABLE_SWEEP", raising=False)
    swept = []
    monkeypatch.setattr(main, "llm_sweep", lambda text: swept.append(text) or ["Mira Velin"])

    def fake_map(schema, text):
        fake_map.saw = text
        return {"hospitalisation_details": FieldAnswer(value=text, status="extracted", sources=[text])}

    monkeypatch.setattr(main, "map_fields", fake_map)
    schema = json.loads((Path(__file__).parent / "fixtures/schemas/aia_medical_report.json").read_text())
    key = "a" * 32
    schema.update(form_id=f"upload_{key}", pdf_path=f"bank://{key}.pdf")
    response = client.post(f"/forms/upload_{key}/map-redacted", json={"redacted_text": sent, "schema": schema})
    assert response.status_code == 200, response.text
    assert "91234567" not in swept[0]
    assert "Mira" not in fake_map.saw and "91234567" not in fake_map.saw
    assert "[PHONE_1]" in fake_map.saw
    row = next(r for r in response.json()["fields"] if r["field_id"] == "hospitalisation_details")
    assert row["value"] == sent
    assert row["spans"] == [[0, len(sent)]]


class TestWhatHoldsAnAnswerForTheDoctor:
    """The browser path makes the same two checks the PDF path does.

    "Extracted" is the model's word that the notes say it. That does not settle
    which way round a date is, and it is not proof the quote exists.
    """

    NOTE = "[PATIENT] admitted 03/07/2026. Discharged 25/07/2026."

    def row(self, monkeypatch, *, kind="date", note=NOTE, **answer):
        def fake_map(schema, text):
            return {schema.fields[0].id: FieldAnswer(status="extracted", **answer)}

        monkeypatch.setattr(main, "map_fields", fake_map)
        monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")
        response = post(note, fields=[{"label": "Period of stay", "type": kind}])
        assert response.status_code == 200, response.text
        return response.json()["fields"][0]

    def test_an_ambiguous_date_is_held_with_the_reason(self, monkeypatch) -> None:
        row = self.row(monkeypatch, value="03/07/2026", sources=["admitted 03/07/2026"])
        assert row["value"] == "03/07/2026"
        assert row["needs_review"] is True
        assert "day and month" in row["recheck"]

    def test_an_ambiguous_date_inside_text_is_held_too(self, monkeypatch) -> None:
        row = self.row(monkeypatch, kind="text", value="03/07/2026 - 25/07/2026",
                       sources=["admitted 03/07/2026", "Discharged 25/07/2026"])
        assert row["needs_review"] is True
        assert "day and month" in row["recheck"]

    def test_a_date_with_one_reading_and_a_real_quote_is_settled(self, monkeypatch) -> None:
        row = self.row(monkeypatch, value="25/07/2026", sources=["Discharged 25/07/2026"])
        assert row["needs_review"] is False
        assert row["recheck"] is None

    def test_a_quote_the_note_does_not_contain_is_held(self, monkeypatch) -> None:
        row = self.row(monkeypatch, value="25/07/2026", sources=["Sent home on 25/07/2026"])
        assert row["value"] == "25/07/2026"
        assert row["needs_review"] is True
        assert "find where your notes" in row["recheck"]

    def test_no_quote_at_all_is_held(self, monkeypatch) -> None:
        assert self.row(monkeypatch, value="25/07/2026")["needs_review"] is True

    def test_a_quote_is_looked_for_in_what_the_model_read(self, monkeypatch) -> None:
        # The backstop renamed the number, so the model's true quote carries
        # the backstop's token and is not in the text the browser sent.
        row = self.row(monkeypatch, kind="text", value="Fever",
                       note="Caregiver S6234567C reports fever.",
                       sources=["Caregiver [NRIC_2] reports fever."])
        assert row["needs_review"] is False
