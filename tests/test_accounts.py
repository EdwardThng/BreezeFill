"""The account store: what it sends to Supabase, and the trial's hard rules.

Supabase is replaced by a fake transport, so nothing here needs a project, a
key or a network call. The routes that use this are in test_account_routes.py.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

import accounts  # noqa: E402
from accounts import (  # noqa: E402
    AccountExists,
    AccountsUnavailable,
    AuthError,
    DetailsError,
    DoctorDetails,
    NullAccounts,
    SupabaseAccounts,
    TrialExhausted,
    build_accounts,
    clean_details,
    client_ip,
    ip_hash,
)

URL = "https://proj.supabase.co"
KEY = "service-role-test-key"


class FakeTransport:
    """Records every request; answers from a queue of (status, body)."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.calls = []

    def __call__(self, method, url, headers, body):
        self.calls.append(
            {"method": method, "url": url, "headers": headers,
             "body": json.loads(body) if body else None}
        )
        status, payload = self.answers.pop(0)
        return status, json.dumps(payload).encode() if payload is not None else b""


def store(*answers):
    transport = FakeTransport(*answers)
    return SupabaseAccounts(URL, KEY, transport=transport), transport


SESSION = {"access_token": "at", "refresh_token": "rt", "expires_in": 3600,
           "user": {"id": "u1", "email": "doc@example.com"}}


# ---------------------------------------------------------------------------
# The hard rule
# ---------------------------------------------------------------------------


def test_the_trial_is_three_forms():
    # The owner's rule, 2026-12-19: three forms per doctor, for every doctor.
    assert accounts.TRIAL_FORM_LIMIT == 3


def test_the_ip_cap_is_looser_than_one_doctor_but_still_a_cap():
    # Two doctors at one clinic share an IP and must both get their three.
    assert accounts.TRIAL_IP_FORM_LIMIT >= 2 * accounts.TRIAL_FORM_LIMIT
    assert accounts.TRIAL_IP_FORM_LIMIT < 100


def test_claim_sends_the_limits_and_the_user_to_the_database():
    s, t = store((200, [{"ok": True, "used": 2, "reason": None}]))
    assert s.claim_trial("u1", "iphash", "map") == 2
    call = t.calls[0]
    assert call["url"] == f"{URL}/rest/v1/rpc/claim_trial_use"
    assert call["body"] == {
        "p_user": "u1", "p_ip_hash": "iphash", "p_kind": "map",
        "p_user_limit": 3, "p_ip_limit": accounts.TRIAL_IP_FORM_LIMIT,
        "p_ip_window_days": accounts.TRIAL_IP_WINDOW_DAYS,
    }


def test_a_fourth_form_is_refused_and_says_why():
    s, _ = store((200, [{"ok": False, "used": 3, "reason": "user"}]))
    with pytest.raises(TrialExhausted) as err:
        s.claim_trial("u1", "iphash", "map")
    assert err.value.reason == "user"
    assert err.value.used == 3


def test_the_ip_cap_is_reported_as_the_ip():
    s, _ = store((200, [{"ok": False, "used": 1, "reason": "ip"}]))
    with pytest.raises(TrialExhausted) as err:
        s.claim_trial("u1", "iphash", "map")
    assert err.value.reason == "ip"


def test_uploads_are_capped_separately_from_forms():
    s, t = store((200, [{"ok": True, "used": 1, "reason": None}]))
    s.claim_trial("u1", "iphash", "upload")
    assert t.calls[0]["body"]["p_kind"] == "upload"
    assert t.calls[0]["body"]["p_user_limit"] == accounts.TRIAL_UPLOAD_LIMIT


def test_an_unknown_kind_is_refused_before_any_call():
    s, t = store()
    with pytest.raises(ValueError):
        s.claim_trial("u1", "iphash", "anything")
    assert t.calls == []


def test_trial_used_counts_forms_from_the_database():
    # The count lives against the user, not the browser: coming back another
    # day reads the same rows.
    s, t = store((200, [{"id": 1}, {"id": 2}]))
    assert s.trial_used("u1") == 2
    assert "user_id=eq.u1" in t.calls[0]["url"]
    assert "kind=eq.map" in t.calls[0]["url"]


def test_release_gives_back_one_use():
    s, t = store((204, None))
    s.release_trial("u1", "map")
    assert t.calls[0]["url"] == f"{URL}/rest/v1/rpc/release_trial_use"
    assert t.calls[0]["body"] == {"p_user": "u1", "p_kind": "map"}


def test_every_call_carries_the_service_key():
    s, t = store((200, [{"ok": True, "used": 1, "reason": None}]))
    s.claim_trial("u1", "h", "map")
    assert t.calls[0]["headers"]["apikey"] == KEY
    assert t.calls[0]["headers"]["Authorization"] == f"Bearer {KEY}"


# ---------------------------------------------------------------------------
# Email codes and sessions
# ---------------------------------------------------------------------------


def test_send_code_creates_the_user_if_new():
    s, t = store((200, {}))
    s.send_code("Doc@Example.com ")
    assert t.calls[0]["url"] == f"{URL}/auth/v1/otp"
    assert t.calls[0]["body"] == {"email": "doc@example.com", "create_user": True}


@pytest.mark.parametrize("bad", ["", "not-an-email", "a@b", "x" * 300 + "@example.com"])
def test_a_malformed_email_is_refused_without_a_call(bad):
    s, t = store()
    with pytest.raises(AuthError):
        s.send_code(bad)
    assert t.calls == []


def test_verify_code_returns_a_session():
    s, t = store((200, SESSION))
    session = s.verify_code("doc@example.com", "123456")
    assert session.access_token == "at" and session.refresh_token == "rt"
    assert t.calls[0]["body"] == {"type": "email", "email": "doc@example.com", "token": "123456"}


def test_a_wrong_code_is_an_auth_error():
    s, _ = store((403, {"msg": "Token has expired or is invalid"}))
    with pytest.raises(AuthError):
        s.verify_code("doc@example.com", "000000")


def test_sign_in_by_email():
    s, t = store((200, SESSION))
    assert s.sign_in("doc@example.com", "pw-123456").access_token == "at"
    assert t.calls[0]["url"] == f"{URL}/auth/v1/token?grant_type=password"
    assert t.calls[0]["body"] == {"email": "doc@example.com", "password": "pw-123456"}


def test_sign_in_by_username_looks_the_email_up_first():
    s, t = store(
        (200, [{"user_id": "u1"}]),                      # profile by username
        (200, {"id": "u1", "email": "doc@example.com"}),  # admin user by id
        (200, SESSION),
    )
    s.sign_in("DrTan", "pw-123456")
    assert "username=eq.drtan" in t.calls[0]["url"]
    assert t.calls[2]["body"]["email"] == "doc@example.com"


def test_an_unknown_username_reads_like_a_wrong_password():
    # Never say which half was wrong: that tells a stranger which usernames exist.
    s, _ = store((200, []))
    with pytest.raises(AuthError) as err:
        s.sign_in("nobody", "pw")
    assert "password" in str(err.value).lower()


def test_wrong_password_is_an_auth_error():
    s, _ = store((400, {"error": "invalid_grant"}))
    with pytest.raises(AuthError):
        s.sign_in("doc@example.com", "wrong")


def test_user_for_token_asks_supabase_with_the_token():
    s, t = store((200, {"id": "u1", "email": "doc@example.com"}))
    user = s.user_for_token("at")
    assert user.id == "u1" and user.email == "doc@example.com"
    assert t.calls[0]["url"] == f"{URL}/auth/v1/user"
    assert t.calls[0]["headers"]["Authorization"] == "Bearer at"


def test_a_bad_token_is_an_auth_error():
    s, _ = store((401, {"msg": "invalid JWT"}))
    with pytest.raises(AuthError):
        s.user_for_token("forged")


def test_an_empty_token_never_reaches_supabase():
    s, t = store()
    with pytest.raises(AuthError):
        s.user_for_token("")
    assert t.calls == []


def test_supabase_down_is_unavailable_not_unauthorised():
    s, _ = store((500, {"msg": "boom"}))
    with pytest.raises(AccountsUnavailable):
        s.user_for_token("at")


def test_reset_never_reveals_whether_the_email_exists():
    s, t = store((200, {}))
    s.send_reset("doc@example.com", "https://breezefill.com/reset")
    assert t.calls[0]["url"].startswith(f"{URL}/auth/v1/recover")
    assert "redirect_to=https%3A%2F%2Fbreezefill.com%2Freset" in t.calls[0]["url"]


def test_set_password_uses_the_doctors_own_token():
    s, t = store((200, {"id": "u1"}))
    s.set_password("recovery-at", "new-password-1")
    assert t.calls[0]["method"] == "PUT"
    assert t.calls[0]["headers"]["Authorization"] == "Bearer recovery-at"
    assert t.calls[0]["body"] == {"password": "new-password-1"}


@pytest.mark.parametrize("weak", ["", "short", "1234567"])
def test_a_short_password_is_refused_without_a_call(weak):
    s, t = store()
    with pytest.raises(AuthError):
        s.set_password("at", weak)
    assert t.calls == []


# ---------------------------------------------------------------------------
# Creating a paid account
# ---------------------------------------------------------------------------


def test_create_account_makes_a_confirmed_user_and_a_profile():
    s, t = store(
        (200, None),                                      # email lookup: none
        (200, {"id": "u9", "email": "doc@example.com"}),  # admin create
        (201, None),                                      # profile insert
    )
    user = s.create_account("doc@example.com", "pw-123456", "DrTan", "sub_1")
    assert user.id == "u9"
    create = t.calls[1]
    assert create["url"] == f"{URL}/auth/v1/admin/users"
    assert create["body"]["email_confirm"] is True
    assert create["body"]["password"] == "pw-123456"
    profile = t.calls[2]
    assert profile["url"] == f"{URL}/rest/v1/profiles"
    assert profile["body"] == {"user_id": "u9", "username": "drtan", "subscription_id": "sub_1"}


def test_a_trial_user_who_pays_keeps_their_account():
    # The usual path: try it, like it, pay with the same email.
    s, t = store(
        (200, "u1"),          # email lookup: the trial user
        (200, []),            # no profile yet
        (200, {"id": "u1"}),  # admin update sets the password
        (201, None),          # profile insert
    )
    assert s.create_account("doc@example.com", "pw-123456", "drtan", "sub_1").id == "u1"
    assert t.calls[2]["method"] == "PUT"
    assert t.calls[2]["url"] == f"{URL}/auth/v1/admin/users/u1"


def test_an_email_that_already_has_a_paid_account_is_refused():
    s, _ = store((200, "u1"), (200, [{"user_id": "u1", "username": "drtan", "subscription_id": "sub_0"}]))
    with pytest.raises(AccountExists):
        s.create_account("doc@example.com", "pw-123456", "drtan", "sub_1")


def test_a_taken_username_or_subscription_is_account_exists():
    s, _ = store(
        (200, None),
        (200, {"id": "u9", "email": "doc@example.com"}),
        (409, {"code": "23505", "message": "duplicate key"}),
    )
    with pytest.raises(AccountExists):
        s.create_account("doc@example.com", "pw-123456", "drtan", "sub_1")


@pytest.mark.parametrize("bad", ["ab", "has space", "x" * 33, "émile", ""])
def test_a_bad_username_is_refused_without_a_call(bad):
    s, t = store()
    with pytest.raises(AuthError):
        s.create_account("doc@example.com", "pw-123456", bad, "sub_1")
    assert t.calls == []


# ---------------------------------------------------------------------------
# Wiring
# ---------------------------------------------------------------------------


def test_without_configuration_everything_is_unavailable(monkeypatch):
    monkeypatch.delenv("SUPABASE_URL", raising=False)
    monkeypatch.delenv("SUPABASE_SERVICE_ROLE_KEY", raising=False)
    store_ = build_accounts()
    assert isinstance(store_, NullAccounts)
    with pytest.raises(AccountsUnavailable):
        store_.user_for_token("at")


def test_with_configuration_it_is_supabase(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", URL + "/")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", KEY)
    assert isinstance(build_accounts(), SupabaseAccounts)


def test_ip_hash_is_stable_keyed_and_not_the_ip():
    a = ip_hash("203.0.113.7", "secret")
    assert a == ip_hash("203.0.113.7", "secret")
    assert a != ip_hash("203.0.113.7", "other-secret")
    assert a != ip_hash("203.0.113.8", "secret")
    assert "203.0.113.7" not in a


def test_ip_hash_refuses_an_empty_secret():
    with pytest.raises(AccountsUnavailable):
        ip_hash("203.0.113.7", "")


def test_client_ip_prefers_the_platform_header():
    assert client_ip({"x-real-ip": "203.0.113.7", "x-forwarded-for": "1.1.1.1"}, "10.0.0.1") == "203.0.113.7"
    assert client_ip({"x-forwarded-for": "203.0.113.9, 10.0.0.2"}, "10.0.0.1") == "203.0.113.9"
    assert client_ip({}, "10.0.0.1") == "10.0.0.1"


# ---------------------------------------------------------------------------
# The doctor's own details (004_doctor_details.sql)
# ---------------------------------------------------------------------------

DETAILS = {
    "full_name": "Dr Synthetic Tan", "mcr_number": "M12345A",
    "clinic_name": "Sample Clinic", "clinic_address": "1 Sample Road, Singapore 000001",
    "clinic_phone": "6000 0000", "signature": None,
}


def _png(size=(120, 40)) -> str:
    import base64
    import io

    from PIL import Image

    out = io.BytesIO()
    Image.new("RGBA", size, (0, 0, 0, 255)).save(out, "PNG")
    return base64.b64encode(out.getvalue()).decode()


def test_details_are_read_for_one_doctor_only():
    s, t = store((200, [DETAILS]))
    assert s.details("u1") == DoctorDetails(**DETAILS)
    assert "doctor_details?" in t.calls[0]["url"] and "user_id=eq.u1" in t.calls[0]["url"]


def test_a_doctor_with_no_details_yet_is_none():
    s, _ = store((200, []))
    assert s.details("u1") is None


def test_saving_details_replaces_the_doctors_one_row():
    s, t = store((201, None))
    s.save_details("u1", DoctorDetails(**DETAILS))
    assert t.calls[0]["body"]["user_id"] == "u1"
    assert t.calls[0]["body"]["signature"] is None
    assert "merge-duplicates" in t.calls[0]["headers"]["Prefer"]


def test_a_missing_table_is_unavailable_not_a_crash():
    # Every push deploys, so the code can be live before the SQL is applied.
    s, _ = store((404, {"code": "PGRST205"}), (404, {"code": "PGRST205"}))
    with pytest.raises(AccountsUnavailable):
        s.details("u1")
    with pytest.raises(AccountsUnavailable):
        s.save_details("u1", DoctorDetails(**DETAILS))


@pytest.mark.parametrize("field", ["full_name", "mcr_number", "clinic_name", "clinic_address", "clinic_phone"])
def test_every_detail_but_the_signature_is_required(field):
    with pytest.raises(DetailsError):
        clean_details(**{**DETAILS, field: "  "})
    assert clean_details(**DETAILS).signature is None


def test_details_are_trimmed_and_capped():
    assert clean_details(**{**DETAILS, "full_name": "  Dr  Synthetic\nTan "}).full_name == "Dr Synthetic Tan"
    with pytest.raises(DetailsError):
        clean_details(**{**DETAILS, "clinic_name": "x" * 500})


def test_a_signature_must_be_a_small_png():
    assert clean_details(**{**DETAILS, "signature": _png()}).signature == _png()
    import base64

    for bad in ("not base64!", base64.b64encode(b"%PDF-1.7 nope").decode(), _png((5000, 20))):
        with pytest.raises(DetailsError):
            clean_details(**{**DETAILS, "signature": bad})


def test_signing_out_ends_this_session_only():
    # One account may be signed in on several clinic computers.
    accounts, transport = store((204, None))
    accounts.sign_out("at-1")
    assert transport.calls[0]["url"].endswith("/auth/v1/logout?scope=local")


def test_rate_limited_is_not_signed_out():
    accounts, _ = store((429, {"msg": "slow down"}))
    with pytest.raises(AccountsUnavailable):
        accounts.refresh("rt-1")
