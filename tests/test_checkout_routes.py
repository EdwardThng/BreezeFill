"""Opening a checkout, and proving one was paid.

This is the half that talks to Stripe, so Stripe is replaced by a fake module
inserted into `sys.modules`, because `main._stripe()` imports it inside the
function precisely so it can be absent.

Nothing here needs a Stripe account, a key, or a network call.
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

import main  # noqa: E402

client = TestClient(main.app)


class FakeSessions:
    """Stripe's checkout.Session, in the two shapes main.py uses."""

    def __init__(self):
        self.created = None
        self.create_raises = None
        self.retrieve_raises = None
        self.stored = {}

    def create(self, **kwargs):
        if self.create_raises:
            raise self.create_raises
        self.created = kwargs
        return types.SimpleNamespace(url="https://checkout.stripe.com/c/pay/cs_test_1")

    def retrieve(self, session_id):
        if self.retrieve_raises:
            raise self.retrieve_raises
        if session_id not in self.stored:
            raise RuntimeError(f"No such checkout.session: {session_id}")
        return self.stored[session_id]


@pytest.fixture
def stripe(monkeypatch):
    sessions = FakeSessions()
    fake = types.ModuleType("stripe")
    fake.api_key = None
    fake.checkout = types.SimpleNamespace(Session=sessions)
    monkeypatch.setitem(sys.modules, "stripe", fake)
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_not_a_real_key")
    monkeypatch.setenv("STRIPE_PRICE_ID", "price_test_123")
    sessions.module = fake
    return sessions


# ---------------------------------------------------------------------------
# POST /checkout
# ---------------------------------------------------------------------------


def test_checkout_returns_a_stripe_url(stripe):
    response = client.post("/checkout")
    assert response.status_code == 200
    assert response.json()["url"].startswith("https://checkout.stripe.com/")


def test_checkout_asks_for_a_subscription_to_the_configured_price(stripe):
    client.post("/checkout")
    assert stripe.created["mode"] == "subscription"
    assert stripe.created["line_items"] == [{"price": "price_test_123", "quantity": 1}]


def test_the_return_address_is_built_by_the_server_and_carries_the_session(stripe):
    # Never from the request. A client-supplied success_url on a payment flow
    # is an open redirect with a Stripe checkout in front of it — and the
    # placeholder is what lets the page prove the payment afterwards.
    client.post("/checkout")
    assert stripe.created["success_url"].startswith(main.SITE_ORIGIN)
    assert "{CHECKOUT_SESSION_ID}" in stripe.created["success_url"]


def test_checkout_takes_no_body_that_could_change_the_price(stripe):
    # A body is accepted and ignored: there is one plan, and every parameter a
    # caller could send is one a caller could tamper with.
    client.post("/checkout", json={"price": "price_free", "quantity": 99})
    assert stripe.created["line_items"] == [{"price": "price_test_123", "quantity": 1}]


def test_checkout_without_a_key_is_a_503_not_a_crash(monkeypatch):
    monkeypatch.delenv("STRIPE_SECRET_KEY", raising=False)
    monkeypatch.setenv("STRIPE_PRICE_ID", "price_test_123")
    assert client.post("/checkout").status_code == 503


def test_checkout_without_a_price_is_a_503(monkeypatch):
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_x")
    monkeypatch.delenv("STRIPE_PRICE_ID", raising=False)
    assert client.post("/checkout").status_code == 503


def test_a_stripe_failure_does_not_quote_stripe(stripe, caplog):
    stripe.create_raises = RuntimeError("acct_1234 rejected card 4242 for dr@clinic.sg")
    response = client.post("/checkout")
    assert response.status_code == 502
    assert "4242" not in response.text and "dr@clinic.sg" not in response.text
    assert "4242" not in caplog.text and "dr@clinic.sg" not in caplog.text


# ---------------------------------------------------------------------------
# GET /account/checkout-email — how /get knows a checkout was paid
# ---------------------------------------------------------------------------


def _paid(status="paid"):
    return {"payment_status": status, "subscription": "sub_live_1",
            "customer_details": {"email": "doc@example.com"}}


def _checkout_email(session_id):
    return client.get("/account/checkout-email", params={"session_id": session_id})


def test_a_paid_session_is_confirmed(stripe):
    stripe.stored["cs_ok"] = _paid()
    assert _checkout_email("cs_ok").json() == {"email": "doc@example.com"}


def test_an_unpaid_session_is_not(stripe):
    # A session id exists from the moment checkout OPENS. Holding one proves
    # somebody started paying, never that they finished.
    stripe.stored["cs_open"] = _paid(status="unpaid")
    response = _checkout_email("cs_open")
    assert response.status_code == 402
    assert "doc@example.com" not in response.text


def test_a_session_id_nobody_minted_is_refused(stripe):
    response = _checkout_email("cs_invented")
    assert response.status_code == 404
    assert "cs_invented" not in response.text


def test_no_licence_keys_are_issued(stripe):
    # Replaced by signing in, 2026-12-24.
    stripe.stored["cs_ok"] = _paid()
    assert client.post("/licence/claim", json={"session_id": "cs_ok"}).status_code in (404, 405)


# ---------------------------------------------------------------------------
# /health
# ---------------------------------------------------------------------------


def test_health_reports_whether_subscriptions_are_configured(stripe):
    body = client.get("/health").json()
    assert body["subscriptions"] is True


def test_health_says_false_when_a_piece_is_missing(stripe, monkeypatch):
    # Both or nothing: a key with no price cannot open a checkout.
    monkeypatch.delenv("STRIPE_PRICE_ID", raising=False)
    assert client.get("/health").json()["subscriptions"] is False


def test_health_never_reveals_a_key(stripe):
    body = client.get("/health").text
    assert "sk_test" not in body and "price_test" not in body


def test_the_failure_names_its_type_but_never_its_message(stripe):
    # The type is the one fact that makes a 502 actionable — it separates a
    # wrong key from a wrong price id from a dependency that did not ship — and
    # a class name is not data. The message is still withheld, because a Stripe
    # exception quotes the request that caused it.
    class AuthenticationError(RuntimeError):
        pass

    stripe.create_raises = AuthenticationError("Invalid API Key sk_live_abc123")
    response = client.post("/checkout")

    assert response.status_code == 502
    assert "AuthenticationError" in response.text
    assert "sk_live_abc123" not in response.text
