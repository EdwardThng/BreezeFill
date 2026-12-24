"""POST /forms/upload, and what the rest of the API does with what it returns.

The property worth proving here is the one that is easy to lose: an uploaded
form must reach the ordinary mapping and fill routes as an ordinary form, with
nothing remembered between the request that uploaded it and the request that
fills it.
"""

import base64
import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

import main  # noqa: E402
from form_bank import LocalBank  # noqa: E402
from pdf_fill import fill_pdf  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent
DEV_PDF = REPO_ROOT / "forms" / "dev_sample.pdf"
SCANNED = REPO_ROOT / "forms" / "scans_unsupported" / "henner_prior_agreement.pdf"


class StubVision:
    """The vision call, replaced. Two believable boxes on every page."""

    def __init__(self) -> None:
        self.calls = 0
        self.messages = self

    def create(self, **kwargs):
        self.calls += 1
        fields = [
            {"label": "Diagnosis", "description": "", "type": "text",
             "options": [], "x": 0.1, "y": 0.30, "w": 0.5, "h": 0.02},
            {"label": "NRIC / FIN", "description": "", "type": "text",
             "options": [], "x": 0.1, "y": 0.40, "w": 0.5, "h": 0.02},
        ]

        class Block:
            type = "text"

            def __init__(self, text):
                self.text = text

        class Response:
            stop_reason = "end_turn"

            def __init__(self, text):
                self.content = [Block(text)]

        return Response(json.dumps({"fields": fields}))

client = TestClient(main.app)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def not_curated(data: bytes) -> bytes:
    """The same form, but not byte-identical to the repo's own copy.

    The upload route recognises a hand-authored form by hashing its PDF, so
    every test about DERIVING a schema has to use a file that is not one of
    them. Trailing bytes after %%EOF are ignored by every reader — and this is
    the realistic case anyway: a form re-saved by a mail client, a scanner or
    the insurer's own website is the same form with different bytes.
    """
    return data + b"\n% a doctor's own copy, not the repo's\n"


class StubClient:
    """Anthropic, replaced. Names every box after the PDF field behind it."""

    def __init__(self) -> None:
        self.calls = 0
        self.messages = self

    def create(self, **kwargs):
        self.calls += 1
        import re

        prompt = next(part["text"] for part in kwargs["messages"][0]["content"] if part["type"] == "text")
        boxes = []
        for ref, name in re.findall(r'ref="(b\d+)" pdf_name="([^"]*)"', prompt):
            label = {
                "Text_PatientName": "Patient Name",
                "Text_DOB": "Date of Birth",
                "Text_Diagnosis1": "Diagnosis",
                "Date_FirstConsult": "Date of first consultation",
                "Check_PreExisting": "Pre-existing condition",
            }.get(name, name)
            boxes.append({
                "ref": ref,
                "label": label,
                "description": "",
                "type": "text",
                "options": [],
                "include": True,
            })

        class Block:
            type = "text"

            def __init__(self, text):
                self.text = text

        class Response:
            stop_reason = "end_turn"

            def __init__(self, text):
                self.content = [Block(text)]

        return Response(json.dumps({"boxes": boxes}))


@pytest.fixture
def bank(tmp_path, monkeypatch):
    """A bank on disk, per test. Also proves the route never touches the real
    one — a test that banked into production storage would be a leak of a
    different kind."""
    store = LocalBank(tmp_path)
    monkeypatch.setattr(main, "_BANK", store)
    return store


@pytest.fixture
def no_model(monkeypatch):
    """Derivation answered locally. Every test here is about the plumbing
    around the model call, not the call."""
    stub = StubClient()
    real = main.derive_schema

    def derive(data, form_id, **kwargs):
        return real(data, form_id, client=stub, **kwargs)

    monkeypatch.setattr(main, "derive_schema", derive)

    # The scanned path too, so a test that reaches it does not call Anthropic.
    vision = StubVision()
    real_overlay = main.derive_overlay_schema

    def derive_overlay(data, form_id, **kwargs):
        return real_overlay(data, form_id, client=vision, **kwargs)

    monkeypatch.setattr(main, "derive_overlay_schema", derive_overlay)
    # The stub answers in the model-placed shape, so every page reads that way
    # here; the measured path has its own tests in test_vision_intake.
    import vision_intake

    monkeypatch.setattr(vision_intake, "_measure", lambda data, max_pages: {})
    stub.vision = vision
    return stub


class TestUploadingABlankForm:
    def test_a_fillable_form_comes_back_as_a_list_of_questions(self, bank, no_model) -> None:
        response = client.post(
            "/forms/upload",
            json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes())), "filename": "dev_sample.pdf"},
        )
        assert response.status_code == 200
        body = response.json()
        assert body["form_id"].startswith("upload_")
        assert body["display_name"] == "dev sample"
        assert body["known"] is False
        assert {f["label"] for f in body["fields"]} >= {"Diagnosis", "Patient Name"}

    def test_the_demographics_are_marked_as_such(self, bank, no_model) -> None:
        # Shown to the doctor because these are the boxes answered from what
        # they typed rather than from the note — and they arrive already green.
        response = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))}
        )
        by_label = {f["label"]: f for f in response.json()["fields"]}
        assert by_label["Patient Name"]["source"] == "demographics.full_name"
        assert by_label["Diagnosis"]["source"] == "llm"

    def test_sending_the_same_form_twice_derives_it_once(self, bank, no_model) -> None:
        payload = {"pdf_base64": b64(not_curated(DEV_PDF.read_bytes())), "filename": "dev_sample.pdf"}
        first = client.post("/forms/upload", json=payload)
        after_first = no_model.calls
        second = client.post("/forms/upload", json=payload)

        assert no_model.calls == after_first, "the second upload paid for a model call"
        assert second.json()["known"] is True
        assert first.json()["form_id"] == second.json()["form_id"]

    def test_the_same_form_under_a_different_filename_is_still_the_same_form(
        self, bank, no_model
    ) -> None:
        # The key is the PDF's bytes. A doctor who renamed the file, or saved
        # it from a different mailbox, must not pay to derive it again.
        data = b64(not_curated(DEV_PDF.read_bytes()))
        one = client.post("/forms/upload", json={"pdf_base64": data, "filename": "a.pdf"})
        two = client.post("/forms/upload", json={"pdf_base64": data, "filename": "b.pdf"})
        assert one.json()["form_id"] == two.json()["form_id"]


class TestWhatIsRefused:
    def test_a_scan_is_refused_when_this_deployment_cannot_render(
        self, bank, no_model, monkeypatch
    ) -> None:
        # PyMuPDF was a calibration-only dependency for most of this project's
        # life. A deployment without it must refuse a scan the way it always
        # did, rather than raise ImportError on the first doctor who sends one.
        monkeypatch.setattr(main, "vision_available", lambda: False)
        response = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(SCANNED.read_bytes()))}
        )
        assert response.status_code == 422
        assert "scan" in response.json()["detail"]
        assert no_model.calls == 0, "a scan should cost nothing when it cannot be read"

    def test_a_filled_claim_is_refused_and_never_banked(self, bank, no_model) -> None:
        filled = fill_pdf(not_curated(DEV_PDF.read_bytes()), {"Text_PatientName": "A Synthetic Patient"})
        response = client.post("/forms/upload", json={"pdf_base64": b64(filled)})

        assert response.status_code == 422
        assert "blank form" in response.json()["detail"]
        # The check that matters: nothing about that claim reached storage.
        assert list(Path(bank.root).glob("*")) == []

    def test_something_that_is_not_a_pdf_is_refused(self, bank, no_model) -> None:
        response = client.post("/forms/upload", json={"pdf_base64": b64(b"not a pdf")})
        assert response.status_code == 422

    def test_an_empty_upload_is_refused(self, bank, no_model) -> None:
        response = client.post("/forms/upload", json={"pdf_base64": ""})
        assert response.status_code == 422

    def test_junk_that_is_not_base64_is_refused_rather_than_raising(self, bank, no_model) -> None:
        response = client.post("/forms/upload", json={"pdf_base64": "!!!! not base64 !!!!"})
        assert response.status_code == 422

    def test_an_oversized_upload_is_refused_before_it_is_parsed(self, bank, no_model) -> None:
        huge = b64(b"%PDF-1.4" + b"\\0" * (main.MAX_UPLOAD_BYTES + 1))
        response = client.post("/forms/upload", json={"pdf_base64": huge})
        assert response.status_code == 413


class TestAnUploadedFormIsAnOrdinaryForm:
    """The requests after the upload must find it without anything having been
    remembered between them."""

    def test_the_form_is_found_again_by_its_id_alone(self, bank, no_model) -> None:
        form_id = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))}
        ).json()["form_id"]

        # A different machine would have this and nothing else. Everything
        # cached in the process is thrown away to prove the id is sufficient.
        main.FORM_SCHEMAS.pop(form_id, None)
        schema = main._get_schema(form_id)
        assert schema.form_id == form_id
        assert schema.fill_mode == "acroform"

    def test_the_filled_pdf_comes_back_from_the_banked_blank(self, bank, no_model) -> None:
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))}
        ).json()
        diagnosis = next(f for f in uploaded["fields"] if f["label"] == "Diagnosis")

        response = client.post(
            f"/forms/{uploaded['form_id']}/pdf",
            json={"values": {diagnosis["id"]: "Acute tonsillitis"}},
        )
        assert response.status_code == 200
        assert response.headers["content-type"] == "application/pdf"
        assert response.content.startswith(b"%PDF-")

    def test_a_radio_answer_is_written_as_the_option_chosen(self, bank, no_model) -> None:
        # 2026-12-23: "Yes" on an uploaded No/Yes radio question went on the
        # PDF as "No" — the group was filled as a checkbox, first state wins.
        import io

        from pypdf import PdfReader
        from radio_pdf import radio_form_pdf

        uploaded = client.post("/forms/upload", json={"pdf_base64": b64(radio_form_pdf())}).json()
        referral = [f for f in uploaded["fields"] if f["options"] == ["No", "Yes"]]
        assert len(referral) == 1

        response = client.post(
            f"/forms/{uploaded['form_id']}/pdf",
            json={"values": {referral[0]["id"]: "Yes"}},
        )
        assert response.status_code == 200
        assert PdfReader(io.BytesIO(response.content)).get_fields()["Radio_Referral"]["/V"] == "/Yes"

    def test_a_radio_option_is_written_through_its_own_pdf_state(self, bank, no_model) -> None:
        # Export names are often meaningless ("/Choice2"); the doctor's answer
        # is the printed wording, and the schema says which state that is.
        import io

        from pypdf import PdfReader
        from radio_pdf import radio_form_pdf

        data = radio_form_pdf()
        uploaded = client.post("/forms/upload", json={"pdf_base64": b64(data)}).json()
        schema = uploaded["schema"]
        onset = next(f for f in schema["fields"] if f["pdf_field_name"] == "Radio_Onset")
        onset["options"] = ["By date", "By duration"]
        onset["option_states"] = {"By date": "/Choice1", "By duration": "/Choice2"}
        onset["option_boxes"] = {}

        response = client.post(
            f"/forms/{uploaded['form_id']}/pdf",
            json={"values": {onset["id"]: "By duration"}, "schema": schema, "pdf_base64": b64(data)},
        )
        assert response.status_code == 200
        assert PdfReader(io.BytesIO(response.content)).get_fields()["Radio_Onset"]["/V"] == "/Choice2"

    def test_an_uploaded_form_names_its_insurer(self, bank, no_model) -> None:
        # The filled PDF is named "<insurer>_<patient>.pdf" in the browser,
        # and the browser learns the insurer from the schema handed back here.
        from radio_pdf import radio_form_pdf

        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(radio_form_pdf()), "filename": "aia_preauth.pdf"}
        ).json()
        assert uploaded["schema"]["insurer"] == "AIA"
        assert uploaded["insurer"] == "AIA"

    def test_a_fill_for_a_form_no_longer_in_the_bank_says_so(self, bank, no_model) -> None:
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))}
        ).json()
        schema = main._get_schema(uploaded["form_id"])
        for path in Path(bank.root).glob("*.pdf"):
            path.unlink()
        main.FORM_SCHEMAS[schema.form_id] = schema  # schema survives, blank does not

        response = client.post(
            f"/forms/{uploaded['form_id']}/pdf", json={"values": {}}
        )
        main.FORM_SCHEMAS.pop(schema.form_id, None)
        assert response.status_code == 410
        assert "Upload it again" in response.json()["detail"]

    def test_an_unknown_upload_id_is_a_404_not_a_crash(self, bank) -> None:
        response = client.post(f"/forms/upload_{'a' * 32}/pdf", json={"values": {}})
        assert response.status_code == 404

    def test_uploaded_forms_stay_out_of_the_public_picker(self, bank, no_model) -> None:
        # `/forms` is the curated bank a doctor is offered. One clinic's upload
        # is not something to put in front of another's.
        client.post("/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))})
        listed = [f["form_id"] for f in client.get("/forms").json()]
        assert not any(f.startswith("upload_") for f in listed)


class TestAScannedFormTakesTheVisionPath:
    """Five of the seven real insurer forms have no fields and no text. This is
    the only way to read them, and the only one whose geometry rests on nothing
    but the model's word."""

    def test_a_scan_becomes_an_overlay_schema(self, bank, no_model) -> None:
        response = client.post(
            "/forms/upload",
            json={"pdf_base64": b64(not_curated(SCANNED.read_bytes())), "filename": "henner.pdf"},
        )
        assert response.status_code == 200
        body = response.json()
        assert body["fill_mode"] == "overlay"
        assert {f["label"] for f in body["fields"]} == {"Diagnosis", "NRIC / FIN"}

    def test_the_doctor_is_told_which_kind_of_reading_this_was(self, bank, no_model) -> None:
        # Only one of the two needs its geometry checked, so the difference has
        # to reach the surface that decides whether to show a proof sheet.
        scan = client.post("/forms/upload", json={"pdf_base64": b64(not_curated(SCANNED.read_bytes()))})
        fillable = client.post("/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))})
        assert scan.json()["fill_mode"] == "overlay"
        assert fillable.json()["fill_mode"] == "acroform"

    def test_a_fillable_form_never_reaches_the_vision_path(self, bank, no_model) -> None:
        # It costs a model call per page and its geometry is guessed. A PDF
        # that states where its own boxes are must never be read by looking.
        client.post("/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))})
        assert no_model.vision.calls == 0

    def test_a_scanned_form_is_read_for_each_upload(self, bank, no_model) -> None:
        payload = {"pdf_base64": b64(not_curated(SCANNED.read_bytes()))}
        client.post("/forms/upload", json=payload)
        before = no_model.vision.calls
        second = client.post("/forms/upload", json=payload)

        assert no_model.vision.calls > before
        assert second.json()["known"] is False

    def test_the_filled_scan_comes_back_as_a_pdf(self, bank, no_model) -> None:
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(SCANNED.read_bytes()))}
        ).json()
        diagnosis = next(f for f in uploaded["fields"] if f["label"] == "Diagnosis")

        response = client.post(
            f"/forms/{uploaded['form_id']}/pdf",
            json={"values": {diagnosis["id"]: "Acute tonsillitis"}, "schema": uploaded["schema"],
                  "pdf_base64": b64(not_curated(SCANNED.read_bytes()))},
        )
        assert response.status_code == 200
        assert response.content.startswith(b"%PDF-")


class TestTheProofSheet:
    """The answer to the one thing review cannot show a doctor: a box that is
    in the wrong place. They cannot audit a schema; they can look at their own
    form with the boxes drawn on it."""

    def test_the_proof_sheet_is_the_form_with_the_boxes_stamped_on_it(
        self, bank, no_model
    ) -> None:
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(SCANNED.read_bytes()))}
        ).json()

        response = client.post(f"/forms/{uploaded['form_id']}/proof", json={
            "schema": uploaded["schema"], "pdf_base64": b64(not_curated(SCANNED.read_bytes()))})
        assert response.status_code == 200
        assert response.headers["content-type"] == "application/pdf"
        assert response.content.startswith(b"%PDF-")

    def test_it_is_shown_in_the_browser_rather_than_downloaded(self, bank, no_model) -> None:
        # A doctor checks it and goes back. Putting it in Downloads beside the
        # filled forms is a way to sign the wrong file later.
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(SCANNED.read_bytes()))}
        ).json()
        response = client.post(f"/forms/{uploaded['form_id']}/proof", json={
            "schema": uploaded["schema"], "pdf_base64": b64(not_curated(SCANNED.read_bytes()))})
        assert response.headers["content-disposition"].startswith("inline")

    def test_every_field_id_is_stamped_somewhere(self, bank, no_model) -> None:
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(SCANNED.read_bytes()))}
        ).json()
        proof = client.post(f"/forms/{uploaded['form_id']}/proof", json={
            "schema": uploaded["schema"], "pdf_base64": b64(not_curated(SCANNED.read_bytes()))}).content

        import io

        from pypdf import PdfReader

        text = "".join(page.extract_text() or "" for page in PdfReader(io.BytesIO(proof)).pages)
        for f in uploaded["fields"]:
            assert f["id"] in text, f"{f['id']} was not drawn on the proof sheet"

    def test_a_fillable_form_has_no_geometry_to_check(self, bank, no_model) -> None:
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(not_curated(DEV_PDF.read_bytes()))}
        ).json()
        response = client.post(f"/forms/{uploaded['form_id']}/proof")
        assert response.status_code == 422
        assert "own fillable boxes" in response.json()["detail"]

    def test_an_unknown_form_is_a_404(self, bank) -> None:
        assert client.post(f"/forms/upload_{'b' * 32}/proof").status_code == 404


class TestUploadingAnInsurerPDF:
    def test_first_upload_derives_fields_from_widgets(self, bank, no_model) -> None:
        data = (REPO_ROOT / "forms/aia_ghs_claim.pdf").read_bytes()
        response = client.post("/forms/upload", json={"pdf_base64": b64(data)})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["form_id"] == main.form_id_for(main.key_for(data))
        assert body["fields"] and body["schema"]["widget_inventory"]
        assert body["known"] is False
        assert no_model.calls > 0
        assert no_model.vision.calls == 0

    def test_a_curated_scan_still_checks_the_uploaded_pages(self, bank, no_model) -> None:
        assert client.post("/forms/known", json={"sha256": main.key_for(SCANNED.read_bytes())}).status_code == 404
        response = client.post("/forms/upload", json={"pdf_base64": b64(SCANNED.read_bytes())})
        assert response.json()["schema"]["fill_mode"] == "overlay"
        assert no_model.vision.calls > 0

    def test_it_is_not_banked_a_second_time(self, bank, no_model) -> None:
        payload = {"pdf_base64": b64((REPO_ROOT / "forms/aia_ghs_claim.pdf").read_bytes())}
        first = client.post("/forms/upload", json=payload).json()
        calls = no_model.calls
        second = client.post("/forms/upload", json=payload).json()
        assert second["known"] and second["form_id"] == first["form_id"]
        assert no_model.calls == calls

    def test_the_filled_pdf_still_comes_back(self, bank, no_model) -> None:
        aia = REPO_ROOT / "forms" / "aia_ghs_claim.pdf"
        uploaded = client.post(
            "/forms/upload", json={"pdf_base64": b64(aia.read_bytes())}
        ).json()
        response = client.post(
            f"/forms/{uploaded['form_id']}/pdf", json={"values": {}}
        )
        assert response.status_code == 200
        assert response.content.startswith(b"%PDF-")


class TestAskingWithoutUploading:
    """The second time a form is sent in, the PDF should not travel at all.

    A doctor waiting on a 3 MB upload to be told something a 32-character
    string settles is the difference between "cached" and "fast".
    """

    def sha(self, data: bytes) -> str:
        import hashlib

        return hashlib.sha256(data).hexdigest()

    def test_insurer_pdf_requires_upload_before_it_is_known(self, bank, no_model) -> None:
        aia = REPO_ROOT / "forms/aia_ghs_claim.pdf"
        response = client.post("/forms/known", json={"sha256": self.sha(aia.read_bytes())})
        assert response.status_code == 404

    def test_a_banked_form_is_recognised_from_its_hash_alone(self, bank, no_model) -> None:
        data = not_curated(DEV_PDF.read_bytes())
        uploaded = client.post("/forms/upload", json={"pdf_base64": b64(data)}).json()

        response = client.post("/forms/known", json={"sha256": self.sha(data)})
        assert response.status_code == 200
        assert response.json()["form_id"] == uploaded["form_id"]

    def test_a_form_nobody_has_sent_in_is_a_plain_404(self, bank, no_model) -> None:
        # An ordinary answer, not a fault: the caller follows it with the
        # real upload.
        response = client.post("/forms/known", json={"sha256": "f" * 64})
        assert response.status_code == 404

    def test_it_costs_no_model_call_and_no_upload(self, bank, no_model) -> None:
        aia = REPO_ROOT / "forms" / "aia_ghs_claim.pdf"
        client.post("/forms/known", json={"sha256": self.sha(aia.read_bytes())})
        assert no_model.calls == 0
        assert no_model.vision.calls == 0

    def test_a_fingerprint_that_is_not_one_is_refused(self, bank) -> None:
        for bad in ["", "nonsense", "../../etc/passwd", "g" * 64, "abc"]:
            assert client.post("/forms/known", json={"sha256": bad}).status_code == 422

    def test_the_answer_matches_what_uploading_would_have_returned(
        self, bank, no_model
    ) -> None:
        # The two routes must not drift: a doctor who takes the fast path has
        # to get the same schema, or the fill will disagree with the review.
        data = not_curated(DEV_PDF.read_bytes())
        uploaded = client.post("/forms/upload", json={"pdf_base64": b64(data)}).json()
        asked = client.post("/forms/known", json={"sha256": self.sha(data)}).json()

        assert asked["form_id"] == uploaded["form_id"]
        assert asked["fill_mode"] == uploaded["fill_mode"]
        assert asked["fields"] == uploaded["fields"]


class TestTheHitPathDoesNoWorkItDoesNotNeedTo:
    def test_a_known_form_is_not_parsed_again_on_upload(self, bank, no_model, monkeypatch) -> None:
        # Even the full upload route short-circuits on the hash now. Probing a
        # PDF the server can already describe is work with no answer in it.
        data = not_curated(DEV_PDF.read_bytes())
        client.post("/forms/upload", json={"pdf_base64": b64(data)})

        def explode(*args, **kwargs):
            raise AssertionError("a known form was parsed again")

        monkeypatch.setattr(main, "probe_pdf", explode)
        response = client.post("/forms/upload", json={"pdf_base64": b64(data)})
        assert response.status_code == 200
        assert response.json()["known"] is True


class TestTheClaimSurvivesWithNoBankAtAll:
    """The bug of 2026-08-18: `unknown form_id: upload_9868ee…`.

    A doctor uploaded a form, pasted the notes, filled in the patient, and got
    a 404 from /map. The server had derived that schema, handed back an id for
    it, and thrown it away — `bank().put()` was a no-op because no Blob store
    had been created.

    The unprovisioned store was not the bug. The bug was that the bank had been
    made load-bearing for CORRECTNESS when it is only ever a speed cache: an
    outage, an eviction or a store nobody made all produce the same 404 in the
    middle of a claim. A schema the client is holding cannot be evicted.
    """

    @pytest.fixture
    def no_bank(self, monkeypatch):
        from form_bank import NullBank

        monkeypatch.setattr(main, "_BANK", NullBank())
        return NullBank()

    def upload(self, data: bytes) -> dict:
        return client.post("/forms/upload", json={"pdf_base64": b64(data)}).json()

    def test_the_upload_hands_back_the_whole_schema(self, no_bank, no_model) -> None:
        body = self.upload(not_curated(DEV_PDF.read_bytes()))
        assert body["schema"] is not None
        assert body["schema"]["form_id"] == body["form_id"]
        assert body["schema"]["fill_mode"] == "acroform"

    def test_a_repository_pdf_also_carries_its_derived_schema(self, no_bank, no_model) -> None:
        data = DEV_PDF.read_bytes()
        body = self.upload(data)
        assert body["form_id"] == main.form_id_for(main.key_for(data))
        assert body["schema"]["form_id"] == body["form_id"]

    def test_the_form_is_found_again_from_the_carried_schema(self, no_bank, no_model) -> None:
        body = self.upload(not_curated(DEV_PDF.read_bytes()))
        # Exactly the request that 404'd: nothing on the server remembers this
        # form, and there is no bank to have kept it.
        found = main._get_schema(body["form_id"], main.FormSchema.model_validate(body["schema"]))
        assert found.form_id == body["form_id"]

    def test_without_the_carried_schema_it_is_still_a_404(self, no_bank, no_model) -> None:
        # The positive case above is worthless without this: it proves the
        # carried copy is what rescued it, not something else.
        body = self.upload(not_curated(DEV_PDF.read_bytes()))
        with pytest.raises(main.HTTPException) as caught:
            main._get_schema(body["form_id"], None)
        assert caught.value.status_code == 404

    def test_the_404_tells_the_caller_what_to_do(self, no_bank) -> None:
        with pytest.raises(main.HTTPException) as caught:
            main._get_schema(f"upload_{'c' * 32}", None)
        assert "send it again" in caught.value.detail

    def test_the_pdf_fills_from_the_carried_form(self, no_bank, no_model) -> None:
        data = not_curated(DEV_PDF.read_bytes())
        body = self.upload(data)
        diagnosis = next(f for f in body["fields"] if f["label"] == "Diagnosis")

        response = client.post(
            f"/forms/{body['form_id']}/pdf",
            json={
                "values": {diagnosis["id"]: "Acute tonsillitis"},
                "schema": body["schema"],
                "pdf_base64": b64(data),
            },
        )
        assert response.status_code == 200
        assert response.content.startswith(b"%PDF-")

    def test_a_carried_pdf_that_is_not_that_form_is_refused(self, no_bank, no_model) -> None:
        # The key is the content hash, so this is checkable. Without it a
        # caller could pair one form's boxes with another form's pages, and an
        # overlay fill would stamp answers at coordinates measured elsewhere.
        body = self.upload(not_curated(DEV_PDF.read_bytes()))
        response = client.post(
            f"/forms/{body['form_id']}/pdf",
            json={
                "values": {},
                "schema": body["schema"],
                "pdf_base64": b64(not_curated(SCANNED.read_bytes())),
            },
        )
        assert response.status_code == 422
        assert "not the form" in response.json()["detail"]

    def test_a_caller_cannot_redefine_a_hand_authored_form(self, no_bank) -> None:
        # A carried schema is honoured for an `upload_*` id only. What
        # the bundled web form means is decided in this repository.
        forged = main.FormSchema(
            form_id="wizard_test_v1",
            pdf_path="bank://x.pdf",
            fill_mode="acroform",
            fields=[
                main.FormField(
                    id="x", pdf_field_name="X", type="text", source="llm", label="X"
                )
            ],
        )
        assert main._get_schema("wizard_test_v1", forged) is main.FORM_SCHEMAS["wizard_test_v1"]


@pytest.mark.parametrize("ruled", [False, True], ids=["image-only", "measured"])
def test_partial_scan_occupancy_is_local_to_upload(ruled, monkeypatch, bank):
    monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")  # counts the answering calls only
    import pymupdf
    import mapping
    import vision_intake
    from types import SimpleNamespace

    labels = ["Patient Name", "Signature", "Consent", "Symptoms", "Treatment", "Outcome"]
    states = [{0, 1, 2}, {4}, set(range(len(labels))), set()]
    uploads = []
    answer_requests = []

    def response(fields):
        return SimpleNamespace(stop_reason="end_turn", content=[
            SimpleNamespace(type="text", text=json.dumps({"fields": fields}))])

    def answer(**kwargs):
        answer_requests.append(kwargs)
        return response([])

    monkeypatch.setattr(mapping, "_default_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=answer)))
    for occupied in states:
        with pymupdf.open() as doc:
            page = doc.new_page(width=300, height=400)
            fields = []
            for i, label in enumerate(labels):
                y = 20 + 50*i
                page.insert_text((10, y + 15), label)
                if ruled:
                    page.draw_rect((100, y, 220, y + 22))
                if i in occupied:
                    points = [(104, y+12), (109, y+17), (118, y+4)]
                    if i != 2:
                        points += [(115, y+16), (127, y+9), (131, y+14), (138, y+11)]
                    page.draw_polyline(points, width=1.5)
                elif i == 3:
                    page.draw_circle((112, y+10), .3)
                fields.append(dict(label=label, description="", type="checkbox" if i == 2 else "text",
                                   options=[], boxes=[], x=1/3, y=y/400, w=.4, h=22/400,
                                   already_filled=i in occupied))
            # Flatten to a scan, discarding the drawing commands and text layer.
            with pymupdf.open() as scan:
                scan.new_page(width=300, height=400).insert_image(page.rect, pixmap=page.get_pixmap())
                data = scan.tobytes()

        def vision(**kwargs):
            items = kwargs["output_config"]["format"]["schema"]["properties"]["fields"]["items"]
            assert "already_filled" in items["required"]
            assert ("boxes" in items["properties"]) == ruled
            return response(fields)

        monkeypatch.setattr(vision_intake, "_default_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=vision)))
        upload = client.post("/forms/upload", json={"pdf_base64": b64(data)}).json()
        assert [f["label"] for f in upload["fields"] if f["already_filled"]] == [labels[i] for i in sorted(occupied)]
        assert [f["label"] for f in upload["fields"]] == labels
        layout = client.post(f"/forms/{upload['form_id']}/layout", json={
            "schema": upload["schema"], "pdf_base64": b64(data)}).json()
        from form_layout import _render
        assert layout["pages"] == _render(data)
        uploads.append((upload, occupied))

    for upload, occupied in uploads:
        before = len(answer_requests)
        result = client.post(f"/forms/{upload['form_id']}/map-redacted", json={
            "schema": upload["schema"], "redacted_text": "Clinical note."}).json()
        protected = {f["id"] for i, f in enumerate(upload["fields"]) if i in occupied}
        assert set(result["already_filled"]) == protected
        assert {row["field_id"] for row in result["fields"]} == {f["id"] for f in upload["fields"]} - protected
        expected = {f["id"] for f in upload["fields"] if f["source"] == "llm"} - protected
        assert len(answer_requests) == before + bool(expected)
        if expected:
            request = answer_requests[-1]
            items = request["output_config"]["format"]["schema"]["properties"]["fields"]["items"]
            assert set(items["properties"]["id"]["enum"]) == expected
            assert all(f'"id": "{key}"' not in request["messages"][0]["content"] for key in protected)
