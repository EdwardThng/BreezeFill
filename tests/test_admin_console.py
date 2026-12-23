"""Exercise the catalog via both its doctor-facing and protected entry points."""

import base64
from concurrent.futures import ThreadPoolExecutor
import secrets
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

import main
from form_bank import LocalBank, key_for, form_id_for
from mapping import FormField, FormSchema

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = {"Origin": "https://testserver"}
PDF = (ROOT / "forms/dev_sample.pdf").read_bytes()
SCAN = (ROOT / "forms/scans_unsupported/henner_prior_agreement.pdf").read_bytes()


@pytest.fixture
def env(monkeypatch, tmp_path):
    store = LocalBank(tmp_path)
    secret = secrets.token_urlsafe(40)
    monkeypatch.setenv("BREEZEFILL_ADMIN_PASSWORD", secret)
    monkeypatch.setattr(main, "_BANK", store)
    return TestClient(main.app, base_url=ORIGIN["Origin"]), store, secret


def login(client, secret):
    response = client.post("/admin/login", headers=ORIGIN, json={"password": secret})
    assert response.status_code == 204
    cookie = response.headers["set-cookie"].lower()
    assert all(
        attr in cookie for attr in ("secure", "httponly", "samesite=strict", "max-age=")
    )


def schema(data, form_id, **kwargs):
    return FormSchema(
        form_id=form_id,
        fields=[FormField(id="name", type="text", source="llm", pdf_field_name="Name")],
        **kwargs,
    )


def upload(client, pdf, name="blank.pdf"):
    return client.post(
        "/forms/upload",
        json={"filename": name, "pdf_base64": base64.b64encode(pdf).decode()},
    )


def test_access_and_explicit_disable(env, monkeypatch):
    client, _, secret = env
    key = key_for(PDF)
    assert "Admin sign in" in client.get("/admin").text
    for path in [
        "forms",
        "console.js",
        *(f"forms/{key}/{s}" for s in ("json", "pdf", "geometry", "pages/1")),
    ]:
        assert client.get("/admin/" + path).status_code == 401
    assert client.post("/admin/login", json={"password": secret}).status_code == 403
    login(client, secret)
    assert "Mapping details" in client.get("/admin").text
    assert client.post("/admin/logout", headers=ORIGIN).status_code == 204
    assert client.get("/admin/forms").status_code == 401
    login(client, secret)
    monkeypatch.setenv("BREEZEFILL_ADMIN_DISABLED", "1")
    assert client.get("/admin/forms").status_code == 404
    monkeypatch.delenv("BREEZEFILL_ADMIN_DISABLED")
    monkeypatch.delenv("BREEZEFILL_ADMIN_PASSWORD")
    assert client.get("/admin").status_code == 404


def test_login_limit_is_shared_across_clients(env):
    client, _, secret = env
    for _ in range(5):
        assert (
            client.post(
                "/admin/login", headers=ORIGIN, json={"password": "wrong"}
            ).status_code
            == 401
        )
    assert (
        client.post(
            "/admin/login", headers=ORIGIN, json={"password": secret}
        ).status_code
        == 429
    )


def test_concurrent_arrivals_review_and_history(env, monkeypatch):
    client, store, secret = env
    monkeypatch.setattr(main, "derive_schema", schema)
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(
            pool.map(lambda i: upload(client, PDF, f"form {i}.pdf"), range(4))
        )
    assert all(r.status_code == 200 for r in results)
    key = key_for(PDF)
    login(client, secret)
    rows = client.get("/admin/forms").json()
    assert len(rows) == 1 and rows[0]["status"] == "Needs review"
    path = "/admin/forms/" + key
    assert client.get(path + "/json").content == store.read(key + ".json")
    assert client.get(path + "/pdf").content == PDF
    assert client.get(path + "/pages/1").headers["content-type"] == "image/jpeg"
    assert client.get(path + "/geometry").json()["pages"]
    assert client.get("/admin/forms").json() == rows
    assert client.post(path + "/review", json={"status": "Reviewed"}).status_code == 403
    client.post(
        path + "/review", headers=ORIGIN, json={"status": "Reviewed"}
    ).raise_for_status()
    assert upload(client, PDF, "renamed.pdf").json()["known"]
    history = key_for(b"historical")
    store.save(
        history, schema(PDF, form_id_for(history), pdf_path="historical.pdf"), PDF
    )
    rows = client.get("/admin/forms").json()
    assert rows[0]["status"] == "Reviewed" and rows[1]["arrived"] is None


def test_partial_write_can_be_retried(env, monkeypatch):
    client, store, secret = env
    monkeypatch.setattr(main, "derive_schema", schema)
    write = store.write

    def fail_mapping(name, data, overwrite=False):
        if name.endswith(".json"):
            raise OSError("unavailable")
        return write(name, data, overwrite)

    monkeypatch.setattr(store, "write", fail_mapping)
    assert upload(client, PDF).json()["schema"]["fields"]
    login(client, secret)
    assert client.get("/admin/forms").json()[0]["status"] == "Storage incomplete"
    monkeypatch.setattr(store, "write", write)
    assert upload(client, PDF).status_code == 200
    assert client.get("/admin/forms").json()[0]["status"] == "Needs review"


def test_uncertain_scan_replacement_and_positive_scan(env, monkeypatch):
    client, store, secret = env

    def overlay(data, form_id, **kwargs):
        mapping = FormSchema(form_id=form_id, fill_mode="overlay", fields=[], **kwargs)
        mapping._confirmed_blank = data.endswith(b"confirmed")
        return mapping

    monkeypatch.setattr(main, "derive_overlay_schema", overlay)
    key = key_for(SCAN)
    assert upload(client, SCAN, "patient 123.pdf").status_code == 200
    assert store.names() == {key + ".arrival"}
    assert b"patient" not in store.read(key + ".arrival")
    login(client, secret)
    assert client.get("/admin/forms").json()[0]["status"] == "Blank copy needed"
    monkeypatch.setattr("admin_console.derive_schema", schema)
    response = client.post(
        "/admin/forms/" + key + "/blank",
        content=PDF,
        headers={**ORIGIN, "x-confirmed-blank": "yes"},
    )
    assert response.json()["target"] == key_for(PDF)
    assert store.get_pdf(key) is None
    assert client.get("/admin/forms").json()[0]["status"] == "Needs review"
    clean = SCAN + b"confirmed"
    assert upload(client, clean).status_code == 200
    assert client.post("/forms/known", json={"sha256": key_for(clean)}).json()["known"]
    assert store.get_pdf(key_for(clean)) == clean


@pytest.mark.parametrize(
    "verdict,occupied,expected",
    [
        (True, False, True),
        (True, True, False),
        (False, False, False),
        (None, False, False),
    ],
)
def test_scan_retention_uses_whole_page_evidence(
    verdict, occupied, expected, monkeypatch
):
    from types import SimpleNamespace
    import json
    import vision_intake

    field = dict(
        label="Diagnosis",
        already_filled=occupied,
        type="text",
        x=0.1,
        y=0.2,
        w=0.3,
        h=0.02,
    )
    result = {"fields": [field], "page_blank": verdict}
    reply = SimpleNamespace(
        stop_reason="end_turn",
        content=[SimpleNamespace(type="text", text=json.dumps(result))],
    )
    client = SimpleNamespace(messages=SimpleNamespace(create=lambda **kwargs: reply))
    monkeypatch.setattr(vision_intake, "_measure", lambda *args: {})
    mapping = vision_intake.derive_overlay_schema(
        SCAN, "test", pdf_path="test.pdf", client=client
    )
    assert mapping._confirmed_blank is expected


def test_configured_bank_includes_original_insurer_forms(env, monkeypatch, tmp_path):
    from form_bank import build_bank

    client, _, secret = env
    monkeypatch.setenv("BREEZEFILL_FORM_BANK_DIR", str(tmp_path))
    monkeypatch.setattr(main, "_BANK", build_bank())
    login(client, secret)
    rows = client.get("/admin/forms").json()
    assert {r["insurer"] for r in rows} == {"AIA", "Great Eastern"}
    for row in rows:
        assert row["arrived"] is None and row["status"] == "Needs review"
        path = "/admin/forms/" + row["key"]
        pdf = client.get(path + "/pdf").content
        assert key_for(pdf) == row["key"]
        raw = client.get(path + "/json").content
        assert raw == (ROOT / "backend/historical_forms" / (row["key"] + ".json")).read_bytes()
        assert upload(client, pdf, "renamed.pdf").json()["known"]
        client.post(path + "/review", headers=ORIGIN, json={"status":"Reviewed"}).raise_for_status()
    assert all(r["arrived"] is None and r["status"] == "Reviewed" for r in client.get("/admin/forms").json())
