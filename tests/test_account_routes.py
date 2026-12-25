"""Sign-in, account creation and the demo-code gate, through the HTTP routes.

Supabase is replaced by an in-memory FakeAccounts with the same methods as
accounts.SupabaseAccounts; Stripe by a fake module, as in
test_checkout_routes.py. The model is never called: `_review_rows` is stubbed.
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

import main  # noqa: E402
from accounts import (  # noqa: E402
    DEMO_FORM_LIMIT,
    AccountExists,
    AccountsUnavailable,
    AuthError,
    DemoRefused,
    Profile,
    Session,
    User,
)

client = TestClient(main.app)
FORM = "dev_sample_v1"
CODE = "7K4M-Q2XP"
PATIENT = {  # synthetic, as in test_api.py
    "full_name": "Synthetic Patient",
    "dob": "1980-01-01",
    "insurer": "Sample Insurance",
    "clinical_text": "Seen for cough. Dx: viral URTI.",
}


@pytest.fixture(autouse=True)
def sample_form(monkeypatch):
    schema = main.load_form_schema(Path(__file__).parent / "fixtures/schemas/dev_sample.json")
    monkeypatch.setitem(main.FORM_SCHEMAS, schema.form_id, schema)


class FakeAccounts:
    def __init__(self):
        # "at-unpaid" is an account with no subscription, left from the old trial.
        self.users = {"at-unpaid": User("u-unpaid", "unpaid@example.com"),
                      "at-paid": User("u-paid", "paid@example.com"),
                      "at-owner": User("u-owner", "owner@example.com")}
        self.profiles = {"u-paid": Profile("drtan", "sub_paid"),
                         "u-owner": Profile("owner", None, unlimited=True)}
        self.demo = {CODE: {"map": 0, "upload": 0}}
        self.refusal = None  # "off", "expired": set by a test
        self.claims = []
        self.releases = []
        self.created = []
        self.unavailable = False
        self.saved = {}

    def _check(self):
        if self.unavailable:
            raise AccountsUnavailable("down")

    def user_for_token(self, token):
        self._check()
        if token not in self.users:
            raise AuthError("Sign in first.")
        return self.users[token]

    def profile(self, user_id):
        self._check()
        return self.profiles.get(user_id)

    def details(self, user_id):
        self._check()
        return self.saved.get(user_id)

    def save_details(self, user_id, details):
        self._check()
        self.saved[user_id] = details

    def check_demo(self, code):
        self._check()
        if code not in self.demo:
            raise DemoRefused("unknown")
        if self.refusal:
            raise DemoRefused(self.refusal)
        if self.demo[code]["map"] >= DEMO_FORM_LIMIT:
            raise DemoRefused("used")

    def claim_demo(self, code, kind):
        self.check_demo(code)
        self.demo[code][kind] += 1
        self.claims.append((code, kind))

    def release_demo(self, code, kind):
        self.demo[code][kind] -= 1
        self.releases.append((code, kind))

    def sign_in(self, login, password):
        if password != "correct-horse":
            raise AuthError("Wrong username, email or password.")
        return Session("at-paid", "rt-paid", 3600)

    def refresh(self, token):
        if token != "rt-paid":
            raise AuthError("Your session has ended. Sign in again.")
        return Session("at-paid", "rt-paid-2", 3600)

    def sign_out(self, token):
        pass

    def send_reset(self, email, redirect_to):
        self.reset = (email, redirect_to)

    def set_password(self, token, password):
        if len(password) < 8:
            raise AuthError("Passwords need at least 8 characters.")
        self.password_set = (token, password)

    def create_account(self, email, password, username, subscription_id):
        if subscription_id in {p.subscription_id for p in self.profiles.values()}:
            raise AccountExists("That username, or this subscription, already has an account.")
        self.created.append((email, username, subscription_id))
        self.profiles["u-new"] = Profile(username, subscription_id)
        return User("u-new", email)


@pytest.fixture
def store(monkeypatch):
    fake = FakeAccounts()
    monkeypatch.setattr(main, "_ACCOUNTS", fake)
    return fake


@pytest.fixture
def gate(monkeypatch, store):
    monkeypatch.setenv("FORMFILL_REQUIRE_ACCOUNT", "1")
    return store


@pytest.fixture
def stub_rows(monkeypatch):
    calls = []

    def fake_rows(schema, patient, website=False):
        calls.append(schema.form_id)
        return []

    monkeypatch.setattr(main, "_review_rows", fake_rows)
    return calls


@pytest.fixture
def stripe(monkeypatch):
    fake = types.ModuleType("stripe")
    fake.api_key = None
    sessions = {}
    subs = {"sub_paid": {"status": "active"}, "sub_new": {"status": "active"}}

    def retrieve_session(session_id):
        if session_id not in sessions:
            raise RuntimeError("No such checkout.session")
        return sessions[session_id]

    def retrieve_sub(sub_id):
        if sub_id not in subs:
            raise RuntimeError("No such subscription")
        return subs[sub_id]

    fake.checkout = types.SimpleNamespace(Session=types.SimpleNamespace(retrieve=retrieve_session))
    fake.Subscription = types.SimpleNamespace(retrieve=retrieve_sub)
    monkeypatch.setitem(sys.modules, "stripe", fake)
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_not_real")
    fake.sessions = sessions
    fake.subs = subs
    return fake


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def demo(code=CODE):
    return {"X-Demo-Code": code}


def map_form(token=None, code=None):
    headers = {**(bearer(token) if token else {}), **(demo(code) if code else {})}
    return client.post("/map", json={"form_id": FORM, "patient": PATIENT}, headers=headers)


# ---------------------------------------------------------------------------
# The gate on /map: a subscription or a demo code, and no free forms
# ---------------------------------------------------------------------------


class TestDemoGate:
    def test_no_credential_is_refused_there_is_no_free_trial(self, gate, stub_rows):
        # 2026-12-24, the owner's call: the public trial is gone.
        assert map_form().status_code == 401
        assert (stub_rows, gate.claims) == ([], [])

    def test_a_demo_code_maps_and_is_counted(self, gate, stub_rows):
        for _ in range(5):
            assert map_form(code=CODE).status_code == 200
        assert gate.demo[CODE]["map"] == 5
        assert len(stub_rows) == 5

    @pytest.mark.parametrize("typed", ["7k4m-q2xp", " 7K4M Q2XP ", "7k4mq2xp"])
    def test_a_code_is_forgiven_its_case_and_spacing(self, gate, stub_rows, typed):
        assert client.post("/demo/check", json={"code": typed}).status_code == 204
        assert map_form(code=typed).status_code == 200

    @pytest.mark.parametrize("wrong", ["AAAA-AAAA", "nope", "7K4M-Q2XP-9", "x" * 500])
    def test_a_wrong_code_is_refused_before_the_model(self, gate, stub_rows, wrong):
        response = map_form(code=wrong)
        assert response.status_code == 403
        assert response.json()["detail"]["code"] == "demo_code"
        assert client.post("/demo/check", json={"code": wrong}).status_code == 403
        assert stub_rows == []

    def test_the_hundredth_form_is_the_last(self, gate, stub_rows):
        gate.demo[CODE]["map"] = DEMO_FORM_LIMIT - 1
        assert map_form(code=CODE).status_code == 200
        assert map_form(code=CODE).status_code == 403
        assert client.post("/demo/check", json={"code": CODE}).status_code == 403
        assert len(stub_rows) == 1

    @pytest.mark.parametrize("reason, says", [("expired", "expired"), ("off", "switched off")])
    def test_an_ended_code_says_which(self, gate, stub_rows, reason, says):
        gate.refusal = reason
        response = map_form(code=CODE)
        assert response.status_code == 403
        assert says in response.json()["detail"]["message"]
        assert stub_rows == []

    def test_checking_a_code_spends_nothing(self, gate):
        assert client.post("/demo/check", json={"code": CODE}).status_code == 204
        assert gate.claims == []

    def test_a_failed_mapping_gives_the_form_back(self, gate, monkeypatch):
        def boom(schema, patient, website=False):
            raise main.HTTPException(status_code=503, detail="LLM call failed")

        monkeypatch.setattr(main, "_review_rows", boom)
        assert map_form(code=CODE).status_code == 503
        assert gate.releases == [(CODE, "map")]
        assert gate.demo[CODE]["map"] == 0

    def test_a_subscriber_never_spends_a_code_left_in_the_browser(self, gate, stub_rows, stripe):
        assert map_form("at-paid", CODE).status_code == 200
        assert gate.claims == []

    def test_an_account_with_no_subscription_needs_a_code(self, gate, stub_rows, stripe):
        refused = map_form("at-unpaid")
        assert refused.status_code == 402
        assert refused.json()["detail"]["code"] == "subscription_inactive"
        assert map_form("at-unpaid", CODE).status_code == 200
        stripe.subs["sub_paid"] = {"status": "canceled"}
        assert map_form("at-paid").status_code == 402
        assert map_form("at-paid", CODE).status_code == 200

    def test_a_forged_token_is_401(self, gate, stub_rows):
        assert map_form("not-a-real-token").status_code == 401
        assert stub_rows == []

    def test_supabase_down_fails_closed(self, gate, stub_rows):
        gate.unavailable = True
        assert map_form("at-paid").status_code == 503
        assert map_form(code=CODE).status_code == 503
        assert client.post("/demo/check", json={"code": CODE}).status_code == 503
        assert stub_rows == []

    def test_gate_on_without_supabase_fails_closed(self, monkeypatch, stub_rows):
        monkeypatch.setenv("FORMFILL_REQUIRE_ACCOUNT", "1")
        monkeypatch.setattr(main, "_ACCOUNTS", main.NullAccounts())
        assert map_form("at-paid").status_code == 503
        assert map_form(code=CODE).status_code == 503

    def test_gate_off_behaves_as_before(self, store, stub_rows, monkeypatch):
        monkeypatch.delenv("FORMFILL_REQUIRE_ACCOUNT", raising=False)
        assert map_form().status_code == 200
        assert store.claims == []

    @pytest.mark.parametrize("path, method", [
        ("/trial/status", "get"), ("/trial/code", "post"), ("/auth/verify", "post"),
    ])
    def test_the_old_trial_routes_are_gone(self, store, path, method):
        assert getattr(client, method)(path).status_code in (404, 405)


class TestWebsiteRedactedGate:
    """/forms/{id}/map-redacted, the route the website maps through."""

    def go(self, token=None, code=None):
        headers = {**(bearer(token) if token else {}), **(demo(code) if code else {})}
        return client.post(f"/forms/{FORM}/map-redacted", json={"redacted_text": "[PATIENT_1] has a cough."},
                           headers=headers)

    @pytest.fixture
    def answered(self, monkeypatch):
        calls = []
        monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")
        monkeypatch.setattr(main, "map_fields", lambda schema, text: calls.append(text) or {})
        return calls

    def test_a_demo_code_is_counted_and_nothing_else_is_free(self, gate, answered):
        assert self.go().status_code == 401
        assert answered == []
        gate.demo[CODE]["map"] = DEMO_FORM_LIMIT - 1
        assert self.go(code=CODE).status_code == 200
        refused = self.go(code=CODE)
        assert refused.status_code == 403
        assert refused.json()["detail"]["code"] == "demo_code"
        assert len(answered) == 1

    def test_a_subscriber_is_not_counted_and_a_dead_session_is_401(self, gate, answered, stripe):
        assert self.go("at-paid").status_code == 200
        assert gate.claims == []
        assert self.go("nope").status_code == 401

    def test_a_failed_mapping_gives_the_form_back(self, gate, monkeypatch):
        monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")

        def boom(schema, text):
            raise RuntimeError("model down")

        monkeypatch.setattr(main, "map_fields", boom)
        assert self.go(code=CODE).status_code in (502, 503)
        assert gate.releases == [(CODE, "map")]


class TestUploadGate:
    def test_a_rejected_upload_costs_the_code_nothing(self, gate):
        # Counted only when the model is about to read the form: a file refused
        # on arrival, or a form already in the bank, is not a form read.
        response = client.post("/forms/upload", json={"pdf_base64": "!!!not base64", "filename": "x.pdf"},
                               headers=demo())
        assert response.status_code == 422
        assert gate.claims == []

    def test_a_demo_upload_that_reaches_the_model_is_counted(self, gate, monkeypatch):
        import base64
        pdf = (Path(__file__).resolve().parent.parent / "forms" / "dev_sample.pdf").read_bytes()
        # Not byte-identical to the curated copy, so the bank cannot answer it.
        pdf = pdf + b"\n% demo test"
        monkeypatch.setattr(main, "_known_form", lambda key: None)

        def boom(*args, **kwargs):
            raise RuntimeError("model down")

        monkeypatch.setattr(main, "derive_schema", boom)
        monkeypatch.setattr(main, "derive_overlay_schema", boom)
        response = client.post("/forms/upload",
                               json={"pdf_base64": base64.b64encode(pdf).decode(), "filename": "x.pdf"},
                               headers=demo())
        assert response.status_code in (502, 503)
        assert gate.claims == [(CODE, "upload")]
        # The read failed, so it is given back.
        assert gate.releases == [(CODE, "upload")]

    def test_no_credential_cannot_have_a_form_read(self, gate):
        response = client.post("/forms/upload", json={"pdf_base64": "", "filename": "x.pdf"})
        assert response.status_code == 401
        assert gate.claims == []


# ---------------------------------------------------------------------------
# /map-redacted, the extension's route: the same gate as the website's
# ---------------------------------------------------------------------------

LIVE = {"fields": [{"label": "Diagnosis", "type": "text"}], "redacted_text": "Dx: URTI."}


@pytest.fixture
def stub_live(monkeypatch):
    calls = []

    def fake_map_fields(schema, text):
        calls.append(text)
        return {}

    monkeypatch.setattr(main, "map_fields", fake_map_fields)
    monkeypatch.setattr(main, "assemble_redacted", lambda schema, answers, **_: [])
    monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")
    return calls


def map_live(token=None, code=None):
    headers = {**(bearer(token) if token else {}), **(demo(code) if code else {})}
    return client.post("/map-redacted", json=LIVE, headers=headers)


class TestExtensionGate:
    """Payment is enforced HERE (2026-12-24). The store listing is public and
    curl reaches this route, so nothing the panel does or omits may matter."""

    def test_signed_out_is_refused(self, gate, stub_live):
        assert map_live().status_code == 401
        assert (stub_live, gate.claims) == ([], [])

    def test_a_demo_code_is_counted_here_too(self, gate, stub_live):
        assert map_live(code=CODE).status_code == 200
        assert gate.claims == [(CODE, "map")]

    def test_a_subscriber_is_never_counted(self, gate, stub_live, stripe):
        for _ in range(3):
            assert map_live("at-paid").status_code == 200
        assert gate.claims == []

    def test_a_cancelled_subscription_stops_at_once(self, gate, stub_live, stripe):
        stripe.subs["sub_paid"] = {"status": "canceled"}
        response = map_live("at-paid")
        assert response.status_code == 402
        assert response.json()["detail"]["code"] == "subscription_inactive"
        assert stub_live == []

    def test_an_account_that_never_paid_is_refused(self, gate, stub_live):
        assert map_live("at-unpaid").status_code == 402
        assert stub_live == []

    def test_the_owner_is_never_counted(self, gate, stub_live):
        for _ in range(3):
            assert map_live("at-owner").status_code == 200
        assert gate.claims == []

    def test_a_made_up_or_ended_session_is_401_not_a_free_form(self, gate, stub_live):
        assert map_live("not-a-session").status_code == 401
        assert (stub_live, gate.claims) == ([], [])

    def test_accounts_down_fails_closed(self, gate, stub_live):
        gate.unavailable = True
        assert map_live("at-paid").status_code == 503
        assert map_live(code=CODE).status_code == 503
        assert stub_live == []

    def test_a_failed_mapping_gives_the_form_back(self, gate, stub_live, monkeypatch):
        def boom(schema, text):
            raise RuntimeError("model down")

        monkeypatch.setattr(main, "map_fields", boom)
        assert map_live(code=CODE).status_code in (502, 503)
        assert gate.demo[CODE]["map"] == 0

    def test_map_live_is_for_subscribers_only(self, gate, stub_rows, stripe):
        # No client calls it, and it spends the same money.
        body = {"fields": LIVE["fields"], "patient": PATIENT}
        for headers, status in (({}, 401), (demo(), 402), (bearer("at-unpaid"), 402)):
            assert client.post("/map-live", json=body, headers=headers).status_code == status
        assert client.post("/map-live", json=body, headers=bearer("nope")).status_code == 401
        assert stub_rows == []
        assert client.post("/map-live", json=body, headers=bearer("at-paid")).status_code == 200

    def test_what_spends_nothing_is_open(self, gate):
        assert client.get("/health").status_code == 200
        assert client.get("/forms").status_code == 200


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------


class TestSessions:
    def test_login_and_refresh(self, store):
        login = client.post("/auth/login", json={"login": "drtan", "password": "correct-horse"})
        assert login.status_code == 200
        refreshed = client.post("/auth/refresh", json={"refresh_token": login.json()["refresh_token"]})
        assert refreshed.json()["refresh_token"] == "rt-paid-2"

    def test_wrong_password_is_401(self, store):
        assert client.post("/auth/login", json={"login": "drtan", "password": "x"}).status_code == 401

    def test_reset_is_always_204_and_points_at_the_site(self, store):
        assert client.post("/auth/reset", json={"email": "anyone@example.com"}).status_code == 204
        assert store.reset[1].endswith("/reset")

    def test_set_password_needs_the_token(self, store):
        assert client.post("/auth/password", json={"password": "new-password-1"}).status_code == 401
        ok = client.post("/auth/password", json={"password": "new-password-1"}, headers=bearer("rec"))
        assert ok.status_code == 204
        assert store.password_set == ("rec", "new-password-1")

    def test_logout_is_204(self, store):
        assert client.post("/auth/logout", headers=bearer("at-paid")).status_code == 204


# ---------------------------------------------------------------------------
# GET /account
# ---------------------------------------------------------------------------


class TestAccount:
    def test_an_account_with_no_subscription_is_not_paid(self, store):
        body = client.get("/account", headers=bearer("at-unpaid")).json()
        assert body == {"email": "unpaid@example.com", "username": None, "paid": False, "unlimited": False, "saves_forms": False}

    def test_a_paid_user_is_paid_and_gets_no_key(self, store, stripe):
        body = client.get("/account", headers=bearer("at-paid")).json()
        assert body["paid"] is True and body["username"] == "drtan"
        assert "licence" not in body

    def test_only_the_master_account_is_unlimited(self, store, stripe):
        owner = client.get("/account", headers=bearer("at-owner")).json()
        assert owner["paid"] is True and owner["unlimited"] is True
        assert client.get("/account", headers=bearer("at-paid")).json()["unlimited"] is False

    def test_a_cancelled_subscription_is_not_paid(self, store, stripe):
        stripe.subs["sub_paid"] = {"status": "canceled"}
        body = client.get("/account", headers=bearer("at-paid")).json()
        assert body["paid"] is False

    def test_no_token_is_401(self, store):
        assert client.get("/account").status_code == 401


# ---------------------------------------------------------------------------
# POST /account/create — straight after checkout
# ---------------------------------------------------------------------------


class TestCreate:
    BODY = {"session_id": "cs_test_new", "username": "DrLim", "email": "lim@example.com",
            "password": "correct-horse"}

    def test_a_paid_checkout_creates_the_account_and_signs_in(self, store, stripe):
        stripe.sessions["cs_test_new"] = {"payment_status": "paid", "subscription": "sub_new"}
        response = client.post("/account/create", json=self.BODY)
        assert response.status_code == 200
        assert store.created == [("lim@example.com", "DrLim", "sub_new")]
        assert response.json()["access_token"]

    def test_an_unpaid_checkout_creates_nothing(self, store, stripe):
        stripe.sessions["cs_test_new"] = {"payment_status": "unpaid", "subscription": "sub_new"}
        assert client.post("/account/create", json=self.BODY).status_code == 402
        assert store.created == []

    def test_an_unknown_checkout_is_404(self, store, stripe):
        assert client.post("/account/create", json=self.BODY).status_code == 404

    def test_a_subscription_with_an_account_is_409(self, store, stripe):
        stripe.sessions["cs_test_new"] = {"payment_status": "paid", "subscription": "sub_paid"}
        assert client.post("/account/create", json=self.BODY).status_code == 409

    def test_the_checkout_email_is_offered_for_the_form(self, store, stripe):
        stripe.sessions["cs_test_new"] = {"payment_status": "paid", "subscription": "sub_new",
                                          "customer_details": {"email": "lim@example.com"}}
        response = client.get("/account/checkout-email", params={"session_id": "cs_test_new"})
        assert response.json() == {"email": "lim@example.com"}


# ---------------------------------------------------------------------------
# Master access: the owner's account, never counted, no subscription
# ---------------------------------------------------------------------------


class TestMasterAccess:
    def test_the_owner_maps_without_limit_or_stripe(self, gate, stub_rows):
        for _ in range(3):
            response = map_form("at-owner")
            assert response.status_code == 200
        assert gate.claims == []

    def test_the_owner_account_is_paid(self, store):
        body = client.get("/account", headers=bearer("at-owner")).json()
        assert body["paid"] is True


# ---------------------------------------------------------------------------
# The doctor's own details
# ---------------------------------------------------------------------------

DETAILS = {
    "full_name": "Dr Synthetic Tan", "mcr_number": "M12345A",
    "clinic_name": "Sample Clinic", "clinic_address": "1 Sample Road, Singapore 000001",
    "clinic_phone": "6000 0000", "signature": None,
}


def test_details_are_saved_and_read_back(store):
    assert client.get("/account/details", headers=bearer("at-paid")).json() is None
    assert client.put("/account/details", json=DETAILS, headers=bearer("at-paid")).status_code == 204
    assert client.get("/account/details", headers=bearer("at-paid")).json() == DETAILS


def test_details_need_a_session(store):
    for headers in ({}, bearer("not-a-session")):
        assert client.get("/account/details", headers=headers).status_code == 401
        assert client.put("/account/details", json=DETAILS, headers=headers).status_code == 401


def test_an_unpaid_session_has_no_account_to_keep_details_on(store):
    assert client.put("/account/details", json=DETAILS, headers=bearer("at-unpaid")).status_code == 403


def test_a_missing_detail_is_named_and_never_quoted(store):
    bad = {**DETAILS, "clinic_name": " ", "clinic_address": "SECRET-STREET"}
    response = client.put("/account/details", json=bad, headers=bearer("at-paid"))
    assert response.status_code == 422
    assert "clinic's name" in response.json()["detail"]
    assert "SECRET-STREET" not in response.text
