"""Sign-in, account creation and the trial gate, through the HTTP routes.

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
    TRIAL_FORM_LIMIT,
    AccountExists,
    AccountsUnavailable,
    AuthError,
    Profile,
    Session,
    TrialExhausted,
    User,
)
from licence import mint_licence, verify_licence  # noqa: E402

SECRET = "test-signing-secret"
client = TestClient(main.app)
FORM = "dev_sample_v1"
PATIENT = {  # synthetic, as in test_api.py
    "full_name": "Synthetic Patient",
    "dob": "1980-01-01",
    "insurer": "Sample Insurance",
    "clinical_text": "Seen for cough. Dx: viral URTI.",
}


class FakeAccounts:
    def __init__(self):
        self.users = {"at-trial": User("u-trial", "trial@example.com"),
                      "at-paid": User("u-paid", "paid@example.com"),
                      "at-owner": User("u-owner", "owner@example.com")}
        self.profiles = {"u-paid": Profile("drtan", "sub_paid"),
                         "u-owner": Profile("owner", None, unlimited=True)}
        self.uses = {}  # (user, kind) -> count
        self.claims = []
        self.releases = []
        self.codes_sent = []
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

    def claim_trial(self, user_id, ip_digest, kind):
        self._check()
        limit = TRIAL_FORM_LIMIT if kind == "map" else 6
        used = self.uses.get((user_id, kind), 0)
        if used >= limit:
            raise TrialExhausted("user", used)
        self.uses[(user_id, kind)] = used + 1
        self.claims.append((user_id, ip_digest, kind))
        return used + 1

    def release_trial(self, user_id, kind):
        self.uses[(user_id, kind)] -= 1
        self.releases.append((user_id, kind))

    def trial_used(self, user_id):
        return self.uses.get((user_id, "map"), 0)

    def claim_anon_trial(self, ip_digest, kind):
        self._check()
        limit = TRIAL_FORM_LIMIT if kind == "map" else 6
        used = self.uses.get(("anon:" + ip_digest, kind), 0)
        if used >= limit:
            raise TrialExhausted("ip", used)
        self.uses[("anon:" + ip_digest, kind)] = used + 1
        self.claims.append(("anon", ip_digest, kind))
        return used + 1

    def release_anon_trial(self, ip_digest, kind):
        self.uses[("anon:" + ip_digest, kind)] -= 1
        self.releases.append(("anon", kind))

    def anon_trial_used(self, ip_digest):
        self._check()
        return self.uses.get(("anon:" + ip_digest, "map"), 0)

    def send_code(self, email):
        self._check()
        if "@" not in email:
            raise AuthError("Enter a valid email address.")
        self.codes_sent.append(email)

    def verify_code(self, email, code):
        if code != "123456":
            raise AuthError("That code is wrong or has expired.")
        return Session("at-trial", "rt-trial", 3600)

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
    monkeypatch.setenv("FORMFILL_LICENCE_SECRET", SECRET)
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


def map_form(token=None):
    headers = bearer(token) if token else {}
    return client.post("/map", json={"form_id": FORM, "patient": PATIENT}, headers=headers)


# ---------------------------------------------------------------------------
# The trial gate on /map
# ---------------------------------------------------------------------------


class TestTrialGate:
    def test_no_credential_is_the_anonymous_trial(self, gate, stub_rows):
        # 2026-12-21: no sign-up to try. Three forms per network, then 402.
        for n in range(1, TRIAL_FORM_LIMIT + 1):
            response = map_form()
            assert response.status_code == 200
            assert response.headers["X-Trial-Used"] == str(n)
        refused = map_form()
        assert refused.status_code == 402
        assert refused.json()["detail"]["code"] == "trial_exhausted"
        assert len(stub_rows) == TRIAL_FORM_LIMIT
        assert gate.claims[0][0] == "anon"

    def test_anonymous_status_counts_this_network(self, gate, stub_rows):
        assert client.get("/trial/status").json() == {"used": 0, "limit": TRIAL_FORM_LIMIT}
        map_form()
        assert client.get("/trial/status").json() == {"used": 1, "limit": TRIAL_FORM_LIMIT}

    def test_a_bad_token_is_still_refused_not_treated_as_anonymous(self, gate, stub_rows):
        assert map_form("not-a-token").status_code == 401
        assert stub_rows == []

    def test_a_trial_doctor_gets_three_forms(self, gate, stub_rows):
        for n in range(1, TRIAL_FORM_LIMIT + 1):
            response = map_form("at-trial")
            assert response.status_code == 200
            assert response.headers["X-Trial-Used"] == str(n)
            assert response.headers["X-Trial-Limit"] == str(TRIAL_FORM_LIMIT)

    def test_the_fourth_form_is_refused_before_the_model(self, gate, stub_rows):
        for _ in range(TRIAL_FORM_LIMIT):
            map_form("at-trial")
        assert len(stub_rows) == TRIAL_FORM_LIMIT
        response = map_form("at-trial")
        assert response.status_code == 402
        assert response.json()["detail"]["code"] == "trial_exhausted"
        assert len(stub_rows) == TRIAL_FORM_LIMIT

    def test_coming_back_later_counts_what_was_already_used(self, gate, stub_rows):
        # Two forms yesterday. The count is the store's, not the browser's.
        gate.uses[("u-trial", "map")] = 2
        assert map_form("at-trial").headers["X-Trial-Used"] == "3"
        assert map_form("at-trial").status_code == 402

    def test_the_ip_is_hashed_before_it_reaches_the_store(self, gate, stub_rows):
        client.post("/map", json={"form_id": FORM, "patient": PATIENT},
                    headers={**bearer("at-trial"), "x-real-ip": "203.0.113.7"})
        _, digest, kind = gate.claims[0]
        assert kind == "map"
        assert "203.0.113.7" not in digest and len(digest) == 64

    def test_a_failed_mapping_gives_the_form_back(self, gate, monkeypatch):
        def boom(schema, patient, website=False):
            raise main.HTTPException(status_code=503, detail="LLM call failed")

        monkeypatch.setattr(main, "_review_rows", boom)
        assert map_form("at-trial").status_code == 503
        assert gate.releases == [("u-trial", "map")]
        assert gate.trial_used("u-trial") == 0

    def test_a_paid_licence_is_never_counted(self, gate, stub_rows):
        token = mint_licence("sub_paid", SECRET)
        response = map_form(token)
        assert response.status_code == 200
        assert gate.claims == []
        assert "X-Trial-Used" not in response.headers

    def test_a_paid_account_token_is_not_counted_either(self, gate, stub_rows, stripe):
        assert map_form("at-paid").status_code == 200
        assert gate.claims == []

    def test_a_cancelled_subscription_falls_back_to_402(self, gate, stub_rows, stripe):
        stripe.subs["sub_paid"] = {"status": "canceled"}
        response = map_form("at-paid")
        assert response.status_code == 402
        assert response.json()["detail"]["code"] == "subscription_inactive"

    def test_a_forged_token_is_401(self, gate, stub_rows):
        assert map_form("not-a-real-token").status_code == 401

    def test_supabase_down_fails_closed(self, gate, stub_rows):
        gate.unavailable = True
        assert map_form("at-trial").status_code == 503
        assert stub_rows == []

    def test_gate_on_without_supabase_fails_closed(self, monkeypatch, stub_rows):
        monkeypatch.setenv("FORMFILL_REQUIRE_ACCOUNT", "1")
        monkeypatch.setenv("FORMFILL_LICENCE_SECRET", SECRET)
        monkeypatch.setattr(main, "_ACCOUNTS", main.NullAccounts())
        assert map_form("at-trial").status_code == 503

    def test_gate_off_behaves_as_before(self, store, stub_rows, monkeypatch):
        monkeypatch.delenv("FORMFILL_REQUIRE_ACCOUNT", raising=False)
        monkeypatch.delenv("FORMFILL_REQUIRE_LICENCE", raising=False)
        assert map_form().status_code == 200
        assert store.claims == []


class TestUploadGate:
    def test_a_rejected_upload_costs_the_trial_nothing(self, gate):
        # Counted only when the model is about to read the form: a file refused
        # on arrival, or a form already in the bank, is not a form read.
        response = client.post("/forms/upload", json={"pdf_base64": "!!!not base64", "filename": "x.pdf"},
                               headers=bearer("at-trial"))
        assert response.status_code == 422
        assert gate.claims == []

    def test_a_trial_upload_that_reaches_the_model_is_counted(self, gate, monkeypatch):
        import base64
        pdf = (Path(__file__).resolve().parent.parent / "forms" / "dev_sample.pdf").read_bytes()
        # Not byte-identical to the curated copy, so the bank cannot answer it.
        pdf = pdf + b"\n% trial test"
        monkeypatch.setattr(main, "_known_form", lambda key: None)

        def boom(*args, **kwargs):
            raise RuntimeError("model down")

        monkeypatch.setattr(main, "derive_schema", boom)
        monkeypatch.setattr(main, "derive_overlay_schema", boom)
        response = client.post("/forms/upload",
                               json={"pdf_base64": base64.b64encode(pdf).decode(), "filename": "x.pdf"},
                               headers=bearer("at-trial"))
        assert response.status_code in (502, 503)
        assert gate.claims[0][2] == "upload"
        # The read failed, so it is given back.
        assert gate.releases == [("u-trial", "upload")]

    def test_no_credential_bad_upload_spends_nothing(self, gate):
        response = client.post("/forms/upload", json={"pdf_base64": "", "filename": "x.pdf"})
        assert response.status_code in (400, 422)
        assert gate.claims == []


# ---------------------------------------------------------------------------
# The /try page's panel: /map-redacted counted only when it says it is a trial
# ---------------------------------------------------------------------------


LIVE = {"fields": [{"label": "Diagnosis", "type": "text"}], "redacted_text": "Dx: URTI."}


@pytest.fixture
def stub_live(monkeypatch):
    calls = []

    def fake_map_fields(schema, text):
        calls.append(text)
        return {}

    monkeypatch.setattr(main, "map_fields", fake_map_fields)
    monkeypatch.setattr(main, "assemble_redacted", lambda schema, answers: [])
    monkeypatch.setenv("FORMFILL_DISABLE_SWEEP", "1")
    return calls


class TestTrialPanel:
    def test_the_installed_extension_is_never_counted(self, store, stub_live):
        for _ in range(TRIAL_FORM_LIMIT + 2):
            assert client.post("/map-redacted", json=LIVE).status_code == 200
        assert store.claims == []

    def test_the_trial_panel_gets_three_forms_then_402(self, store, stub_live):
        headers = {"X-BreezeFill-Trial": "1"}
        for n in range(1, TRIAL_FORM_LIMIT + 1):
            response = client.post("/map-redacted", json=LIVE, headers=headers)
            assert response.status_code == 200
            assert response.headers["X-Trial-Used"] == str(n)
        refused = client.post("/map-redacted", json=LIVE, headers=headers)
        assert refused.status_code == 402
        assert refused.json()["detail"]["code"] == "trial_exhausted"
        assert len(stub_live) == TRIAL_FORM_LIMIT

    def test_a_failed_trial_mapping_is_given_back(self, store, stub_live, monkeypatch):
        def boom(schema, text):
            raise RuntimeError("model down")

        monkeypatch.setattr(main, "map_fields", boom)
        response = client.post("/map-redacted", json=LIVE, headers={"X-BreezeFill-Trial": "1"})
        assert response.status_code in (502, 503)
        assert client.get("/trial/status").json()["used"] == 0

    def test_the_trial_and_the_website_share_one_count(self, gate, stub_live, stub_rows):
        client.post("/map-redacted", json=LIVE, headers={"X-BreezeFill-Trial": "1"})
        map_form()
        assert client.get("/trial/status").json()["used"] == 2


# ---------------------------------------------------------------------------
# Trial sign-up and sessions
# ---------------------------------------------------------------------------


class TestSessions:
    def test_trial_code_is_sent(self, store):
        assert client.post("/trial/code", json={"email": "doc@example.com"}).status_code == 204
        assert store.codes_sent == ["doc@example.com"]

    def test_a_bad_email_is_400_with_the_reason(self, store):
        response = client.post("/trial/code", json={"email": "nope"})
        assert response.status_code == 400
        assert "email" in response.json()["detail"].lower()

    def test_accounts_down_is_503(self, store):
        store.unavailable = True
        assert client.post("/trial/code", json={"email": "doc@example.com"}).status_code == 503

    def test_verify_returns_a_session(self, store):
        response = client.post("/auth/verify", json={"email": "doc@example.com", "code": "123456"})
        assert response.status_code == 200
        assert response.json()["access_token"] == "at-trial"

    def test_a_wrong_code_is_401(self, store):
        response = client.post("/auth/verify", json={"email": "doc@example.com", "code": "000000"})
        assert response.status_code == 401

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
    def test_a_trial_user_sees_their_count_and_no_licence(self, store):
        store.uses[("u-trial", "map")] = 2
        body = client.get("/account", headers=bearer("at-trial")).json()
        assert body == {"email": "trial@example.com", "username": None, "paid": False,
                        "licence": None, "trial_used": 2, "trial_limit": TRIAL_FORM_LIMIT}

    def test_a_paid_user_gets_a_working_licence(self, store, stripe):
        body = client.get("/account", headers=bearer("at-paid")).json()
        assert body["paid"] is True and body["username"] == "drtan"
        assert verify_licence(body["licence"], SECRET)["sub"] == "sub_paid"

    def test_a_cancelled_subscription_gets_no_licence(self, store, stripe):
        stripe.subs["sub_paid"] = {"status": "canceled"}
        body = client.get("/account", headers=bearer("at-paid")).json()
        assert body["paid"] is False and body["licence"] is None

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
        for _ in range(TRIAL_FORM_LIMIT + 3):
            response = map_form("at-owner")
            assert response.status_code == 200
            assert "X-Trial-Used" not in response.headers
        assert gate.claims == []

    def test_the_owner_account_is_paid_and_carries_a_licence(self, store):
        body = client.get("/account", headers=bearer("at-owner")).json()
        assert body["paid"] is True
        assert verify_licence(body["licence"], SECRET)

    def test_a_trial_account_is_still_counted(self, gate, stub_rows):
        for _ in range(TRIAL_FORM_LIMIT):
            assert map_form("at-trial").status_code == 200
        assert map_form("at-trial").status_code == 402

    def test_the_owners_licence_skips_the_trial_panel_count(self, store, stub_live):
        key = client.get("/account", headers=bearer("at-owner")).json()["licence"]
        headers = {"X-BreezeFill-Trial": "1", "Authorization": f"Bearer {key}"}
        for _ in range(TRIAL_FORM_LIMIT + 2):
            assert client.post("/map-redacted", json=LIVE, headers=headers).status_code == 200
        assert store.claims == []

    def test_a_made_up_bearer_does_not_skip_the_trial_count(self, store, stub_live):
        headers = {"X-BreezeFill-Trial": "1", "Authorization": "Bearer not-a-licence"}
        for _ in range(TRIAL_FORM_LIMIT):
            assert client.post("/map-redacted", json=LIVE, headers=headers).status_code == 200
        assert client.post("/map-redacted", json=LIVE, headers=headers).status_code == 402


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


def test_details_need_a_session_and_a_licence_key_is_not_one(store):
    # A licence is quoted in support email; it must not open personal data.
    licence = mint_licence("sub_paid", SECRET)
    for headers in ({}, bearer(licence)):
        assert client.get("/account/details", headers=headers).status_code == 401
        assert client.put("/account/details", json=DETAILS, headers=headers).status_code == 401


def test_a_trial_session_has_no_account_to_keep_details_on(store):
    assert client.put("/account/details", json=DETAILS, headers=bearer("at-trial")).status_code == 403


def test_a_missing_detail_is_named_and_never_quoted(store):
    bad = {**DETAILS, "clinic_name": " ", "clinic_address": "SECRET-STREET"}
    response = client.put("/account/details", json=bad, headers=bearer("at-paid"))
    assert response.status_code == 422
    assert "clinic's name" in response.json()["detail"]
    assert "SECRET-STREET" not in response.text
