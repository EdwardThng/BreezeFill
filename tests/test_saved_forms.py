"""Saved forms: whose they are, what Supabase is sent, and what is refused.

Supabase is replaced by an in-memory table and bucket behind the same transport
the real store uses. Everything saved here is made-up ciphertext.
"""

from __future__ import annotations

import json
import sys
import uuid
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

import main  # noqa: E402
import saved_forms  # noqa: E402
from accounts import SupabaseAccounts  # noqa: E402

client = TestClient(main.app)
FORM = str(uuid.uuid4())
A, B = {"Authorization": "Bearer at-a"}, {"Authorization": "Bearer at-b"}


class FakeSupabase:
    users = {"at-a": "user-a", "at-b": "user-b", "at-noprofile": "user-n"}

    def __init__(self):
        self.rows, self.files, self.broken = {}, {}, False

    def __call__(self, method, url, headers, body):
        if self.broken:
            return 500, b"{}"
        parts = urlsplit(url)
        q = {k: v[0].removeprefix("eq.") for k, v in parse_qs(parts.query).items()}
        status, data = self.answer(method, parts.path, q, headers, body)
        return status, data if isinstance(data, bytes) else json.dumps(data).encode()

    def answer(self, method, path, q, headers, body):
        if path == "/auth/v1/user":
            user = self.users.get(headers["Authorization"].removeprefix("Bearer "))
            return (200, {"id": user, "email": "x@example.com"}) if user else (401, {})
        if path == "/rest/v1/profiles":
            return 200, [] if q["user_id"] == "user-n" else [{"username": "dr", "subscription_id": None}]
        if path == "/rest/v1/saved_forms":
            if method == "POST":
                row = json.loads(body)
                key = (row["user_id"], row["id"])
                if key in self.rows:
                    return 409, {}
                self.rows[key] = row
                return 201, None
            hits = [r for (u, i), r in self.rows.items() if u == q["user_id"] and q.get("id", i) == i
                    and int(q.get("version", r["version"])) == r["version"]]
            if method == "PATCH":
                for row in hits:
                    row.update(json.loads(body))
            if method == "DELETE":
                for row in hits:
                    del self.rows[(row["user_id"], row["id"])]
            if "limit" in q:
                hits = hits[int(q["offset"]):][: int(q["limit"])]
            return 200, hits
        if path == "/storage/v1/object/list/saved-forms":
            prefix = json.loads(body)["prefix"] + "/"
            return 200, [{"name": k[len(prefix):]} for k in self.files if k.startswith(prefix)][:100]
        if method == "DELETE":
            gone = [k for k in json.loads(body)["prefixes"] if self.files.pop(k, None) is not None]
            return 200, [{"name": k} for k in gone]
        name = path.removeprefix("/storage/v1/object/saved-forms/")
        if method == "POST":
            self.files[name] = body
            return 200, {}
        return (200, self.files[name]) if name in self.files else (400, {})


@pytest.fixture(autouse=True)
def supabase(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setenv("FORMFILL_FORMS_SECRET", "s" * 40)
    monkeypatch.setattr(main, "_ACCOUNTS", SupabaseAccounts("https://x.supabase.co", "svc", transport=fake))
    return fake


def save(version=0, headers=A, owner="user-a", form=FORM, **extra):
    return client.put(f"/saved-forms/{form}", headers=headers, json={
        "owner": owner, "version": version, "status": "draft", "summary": "c1", "body": "c2", **extra})


def put_file(name="blank.0", data=b"\x00\xffcipher", headers=A):
    return client.put(f"/saved-forms/{FORM}/files/{name}", content=data,
                      headers={**headers, "Content-Type": "application/octet-stream"})


def test_a_form_saved_is_read_back_from_anywhere_the_account_signs_in():
    assert save().json() == {"version": 1}
    assert save(1, status="done", body="c3").json() == {"version": 2}
    got = client.get(f"/saved-forms/{FORM}", headers=A)
    assert (got.json()["body"], got.json()["status"], got.json()["version"]) == ("c3", "done", 2)
    assert got.headers["cache-control"] == "no-store"
    assert [f["id"] for f in client.get("/saved-forms", headers=A).json()] == [FORM]


def test_the_list_is_whole_past_one_page(monkeypatch):
    monkeypatch.setattr(saved_forms, "PAGE", 2)
    for _ in range(5):
        assert save(form=str(uuid.uuid4())).status_code == 200
    assert len(client.get("/saved-forms", headers=A).json()) == 5


def test_another_account_cannot_see_change_or_delete_it(supabase):
    save()
    put_file()
    assert client.get("/saved-forms", headers=B).json() == []
    assert client.get(f"/saved-forms/{FORM}", headers=B).status_code == 404
    assert save(1, headers=B, owner="user-b").status_code == 409
    assert client.get(f"/saved-forms/{FORM}/files/blank.0", headers=B).status_code == 503
    assert put_file(headers=B).status_code == 409
    client.delete(f"/saved-forms/{FORM}", headers=B)
    assert client.get(f"/saved-forms/{FORM}", headers=A).json()["body"] == "c2"
    assert client.get(f"/saved-forms/{FORM}/files/blank.0", headers=A).content == b"\x00\xffcipher"


def test_every_route_needs_a_session():
    for method, path in [("get", "/key"), ("get", ""), ("get", f"/{FORM}"), ("delete", f"/{FORM}"),
                         ("get", f"/{FORM}/files/blank.0"), ("delete", f"/{FORM}/files/blank.0")]:
        for headers in ({}, {"Authorization": "Bearer nope"}, {"X-Demo-Code": "7K4M-Q2XP"}):
            assert getattr(client, method)(f"/saved-forms{path}", headers=headers).status_code == 401
    assert save(headers={}).status_code == 401
    assert put_file(headers={}).status_code == 401


def test_a_stale_tab_cannot_write_over_newer_work_or_bring_back_a_deleted_form():
    save()
    save(1, body="newer")
    assert save(1, body="stale").status_code == 409
    assert save(0, body="stale").status_code == 409
    assert client.get(f"/saved-forms/{FORM}", headers=A).json()["body"] == "newer"
    assert client.delete(f"/saved-forms/{FORM}", headers=A).status_code == 204
    assert save(2).status_code == 409
    assert put_file().status_code == 409
    assert client.get(f"/saved-forms/{FORM}", headers=A).status_code == 404


def test_deleting_a_form_deletes_every_file(supabase):
    save()
    for i in range(120):
        put_file(f"doc.{i}")
    assert len(supabase.files) == 120
    assert client.delete(f"/saved-forms/{FORM}", headers=A).status_code == 204
    assert (supabase.files, supabase.rows) == ({}, {})


def test_a_form_is_not_filed_under_whoever_signed_in_since(supabase):
    assert save(owner="user-a", headers=B).status_code == 409
    assert supabase.rows == {}


def test_the_key_is_per_account_and_steady(monkeypatch):
    first = client.get("/saved-forms/key", headers=A).json()
    assert first == client.get("/saved-forms/key", headers=A).json()
    assert first["owner"] == "user-a" and len(first["key"]) == 44
    assert first["key"] != client.get("/saved-forms/key", headers=B).json()["key"]
    monkeypatch.setenv("FORMFILL_FORMS_SECRET", "t" * 40)
    assert first["key"] != client.get("/saved-forms/key", headers=A).json()["key"]


@pytest.mark.parametrize("secret", ["", "too-short"])
def test_without_a_real_secret_nothing_is_saved(monkeypatch, supabase, secret):
    monkeypatch.setenv("FORMFILL_FORMS_SECRET", secret)
    assert client.get("/saved-forms/key", headers=A).status_code == 503
    assert save().status_code == 503
    assert supabase.rows == {}
    assert client.get("/account", headers=A).json()["saves_forms"] is False


def test_account_says_when_forms_are_saved():
    assert client.get("/account", headers=A).json()["saves_forms"] is True


def test_no_account_no_saving_and_odd_file_names_are_refused():
    assert save(headers={"Authorization": "Bearer at-noprofile"}, owner="user-n").status_code == 403
    save()
    for name in ("x", "..%2Fa.0", "A.0", "a.0000"):
        assert put_file(name).status_code in (404, 405)
    assert put_file(data=b"x" * (saved_forms.MAX_PART_BYTES + 1)).status_code == 413


def test_an_outage_is_a_503(supabase):
    supabase.broken = True
    assert client.get("/saved-forms", headers=A).status_code == 503


def test_the_table_is_closed_to_browsers():
    sql = (Path(__file__).resolve().parent.parent / "backend/sql/006_saved_forms.sql").read_text()
    assert "enable row level security" in sql and "create policy" not in sql
    assert "revoke all on public.saved_forms from anon, authenticated" in sql
    assert "'saved-forms', 'saved-forms', false" in sql
