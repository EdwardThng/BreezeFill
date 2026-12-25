"""Doctor accounts and demo codes, held in Supabase (Singapore).

WHAT THIS HOLDS IS ABOUT DOCTORS, NEVER PATIENTS: an auth user (email,
password hash — Supabase's, never ours), a profile (username, Stripe
subscription id), the doctor's own details (name, MCR number, clinic,
optional e-signature) and one row per demo code (who it was given to, when it
ends, how many forms it has filled).
Nothing in a consultation note, a claim or a patient's demographics passes
through this module, and nothing may be added that would. (Saved forms are in
saved_forms.py, encrypted by the browser before they arrive.) See
docs/decisions/system-design-open.md (2026-12-19) and backend/sql/.

WRITTEN AGAINST urllib, like form_bank's BlobBank: Supabase Auth (GoTrue) and
PostgREST are plain JSON over HTTPS, so this costs no new dependency.

THE DEMO CODE'S HARD RULE is `DEMO_FORM_LIMIT` forms and 30 days (owner's
call, 2026-12-24; the days are in backend/sql/005_demo_codes.sql). There is no
public free trial: the owner hands a doctor a code. The doctor is not shown the
limit; it caps what a code that gets passed around can cost.

ERRORS NEVER CARRY WHAT WAS SENT. Supabase echoes emails in some error bodies,
so a failure is reported by status and class only.
"""

from __future__ import annotations

import base64
import binascii
import io
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from typing import Callable

# The owner's rule. Do not raise it without them.
DEMO_FORM_LIMIT = 100
# New blank forms read on one code. Each read is up to three model calls, so a
# code must not double as a free form reader.
DEMO_UPLOAD_LIMIT = 200

MIN_PASSWORD = 8
TIMEOUT_SECONDS = 10

_KIND_LIMITS = {"map": DEMO_FORM_LIMIT, "upload": DEMO_UPLOAD_LIMIT}
_NOT_CODE = re.compile(r"[^A-Z0-9]")
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_USERNAME = re.compile(r"^[a-z0-9._-]{3,32}$")


class AccountsUnavailable(Exception):
    """Supabase is not configured, or did not answer. A 503, never a 401."""


class AuthError(Exception):
    """Bad credentials, a bad token or bad input. Safe to show the doctor."""


class AccountExists(Exception):
    """The email, username or subscription already has an account."""


class DetailsError(Exception):
    """A detail that is missing or unusable. Safe to show; never quotes it."""


class DemoRefused(Exception):
    """A demo code that does not work: unknown, off, expired or used."""

    def __init__(self, reason: str):
        super().__init__(f"demo code refused ({reason})")
        self.reason = reason


def demo_code(typed: str) -> str:
    """A code as it is stored, however it was typed. DemoRefused if it cannot be one."""
    typed = str(typed or "")
    code = _NOT_CODE.sub("", typed.upper()) if len(typed) <= 40 else ""
    if len(code) != 8:
        raise DemoRefused("unknown")
    return f"{code[:4]}-{code[4:]}"


@dataclass(frozen=True)
class User:
    id: str
    email: str


@dataclass(frozen=True)
class Session:
    access_token: str
    refresh_token: str
    expires_in: int


@dataclass(frozen=True)
class Profile:
    username: str
    subscription_id: str | None
    # Master access: never counted, no subscription needed. The owner's
    # account only (003_unlimited.sql); set by hand, never by a route.
    unlimited: bool = False


@dataclass(frozen=True)
class DoctorDetails:
    """What the doctor writes on every form about themselves.

    `signature` is a base64 PNG, or None if they skipped it.
    """

    full_name: str
    mcr_number: str
    clinic_name: str
    clinic_address: str
    clinic_phone: str
    signature: str | None = None


# What each is called in an error, and its longest accepted value. Keep the
# lengths in step with backend/sql/004_doctor_details.sql.
_DETAILS = {
    "full_name": ("your full name", 120),
    "mcr_number": ("your MCR number", 20),
    "clinic_name": ("your clinic's name", 160),
    "clinic_address": ("your clinic's address", 300),
    "clinic_phone": ("your clinic's phone number", 40),
}
MAX_SIGNATURE_BYTES = 300_000
MAX_SIGNATURE_PX = 2000


def signature_png(value: str) -> bytes:
    """A base64 signature as PNG bytes, or DetailsError.

    The browser makes this PNG itself, so anything else is not from our page.
    The size is read from the header before a pixel is decoded, so a tiny file
    claiming an enormous picture is refused without being unpacked.
    """
    from PIL import Image

    bad = DetailsError("That signature could not be read. Upload it again as a PNG or JPG.")
    try:
        data = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise bad from None
    if not data or len(data) > MAX_SIGNATURE_BYTES:
        raise bad
    try:
        with Image.open(io.BytesIO(data), formats=["PNG"]) as image:
            if max(image.size) > MAX_SIGNATURE_PX:
                raise bad
            image.load()
    except DetailsError:
        raise
    except Exception:  # noqa: BLE001 - Pillow raises many types on a bad file
        raise bad from None
    return data


def clean_details(signature: str | None = None, **values: str) -> DoctorDetails:
    cleaned = {}
    for name, (called, longest) in _DETAILS.items():
        text = " ".join(str(values.get(name) or "").split())
        if not text:
            raise DetailsError(f"Fill in {called}.")
        if len(text) > longest:
            raise DetailsError(f"Shorten {called} to {longest} characters or fewer.")
        cleaned[name] = text
    if signature:
        signature_png(signature)
    return DoctorDetails(**cleaned, signature=signature or None)


Transport = Callable[[str, str, dict, bytes | None], tuple[int, bytes]]


def _urllib_transport(method: str, url: str, headers: dict, body: bytes | None) -> tuple[int, bytes]:
    request = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read() or b""
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise AccountsUnavailable(type(exc).__name__) from exc


def _email(value: str) -> str:
    email = str(value or "").strip().lower()
    if len(email) > 254 or not _EMAIL.match(email):
        raise AuthError("Enter a valid email address.")
    return email


def _username(value: str) -> str:
    name = str(value or "").strip().lower()
    if not _USERNAME.match(name):
        raise AuthError(
            "Usernames are 3 to 32 characters: letters, numbers, dots, dashes and underscores."
        )
    return name


def _password(value: str) -> str:
    if len(str(value or "")) < MIN_PASSWORD:
        raise AuthError(f"Passwords need at least {MIN_PASSWORD} characters.")
    return value


def _session(data: dict) -> Session:
    try:
        return Session(
            access_token=data["access_token"],
            refresh_token=data["refresh_token"],
            expires_in=int(data.get("expires_in") or 3600),
        )
    except (KeyError, TypeError) as exc:
        raise AccountsUnavailable("malformed session") from exc


class SupabaseAccounts:
    def __init__(self, url: str, service_key: str, transport: Transport | None = None):
        self.url = url.rstrip("/")
        self.key = service_key
        self.transport = transport or _urllib_transport

    # -- plumbing ----------------------------------------------------------

    def _call(self, method: str, path: str, body=None, token: str | None = None,
              prefer: str | None = None) -> tuple[int, object]:
        headers = {
            "apikey": self.key,
            "Authorization": f"Bearer {token or self.key}",
            "Content-Type": "application/json",
        }
        if prefer:
            headers["Prefer"] = prefer
        raw = json.dumps(body).encode() if body is not None else None
        status, payload = self.transport(method, self.url + path, headers, raw)
        if status >= 500 or status == 429:  # rate-limited is not a wrong password
            raise AccountsUnavailable(f"supabase {status}")
        try:
            data = json.loads(payload) if payload else None
        except ValueError:
            data = None
        return status, data

    # -- demo codes --------------------------------------------------------

    def _use_demo(self, code: str, kind: str, spend: bool) -> None:
        if kind not in _KIND_LIMITS:
            raise ValueError(f"unknown demo kind {kind!r}")
        status, data = self._call("POST", "/rest/v1/rpc/use_demo_code", {
            "p_code": demo_code(code),
            "p_kind": kind,
            "p_limit": _KIND_LIMITS[kind],
            "p_spend": spend,
        })
        if status != 200 or not isinstance(data, list) or not data:
            raise AccountsUnavailable(f"demo code {status}")
        if not data[0].get("ok"):
            raise DemoRefused(data[0].get("reason") or "unknown")

    def check_demo(self, code: str) -> None:
        """Raise DemoRefused unless the code can fill a form now. Spends nothing."""
        self._use_demo(code, "map", spend=False)

    def claim_demo(self, code: str, kind: str) -> None:
        """Take one use from the code, or raise DemoRefused."""
        self._use_demo(code, kind, spend=True)

    def release_demo(self, code: str, kind: str) -> None:
        self._call("POST", "/rest/v1/rpc/release_demo_code",
                   {"p_code": demo_code(code), "p_kind": kind})

    # -- sessions ----------------------------------------------------------

    def sign_in(self, login: str, password: str) -> Session:
        login = str(login or "").strip()
        wrong = AuthError("Wrong username, email or password.")
        if "@" in login:
            email = login.lower()
        else:
            email = self._email_for_username(login)
            if not email:
                raise wrong
        status, data = self._call(
            "POST", "/auth/v1/token?grant_type=password", {"email": email, "password": password}
        )
        if status != 200 or not isinstance(data, dict):
            raise wrong
        return _session(data)

    def refresh(self, refresh_token: str) -> Session:
        status, data = self._call(
            "POST", "/auth/v1/token?grant_type=refresh_token", {"refresh_token": refresh_token}
        )
        if status != 200 or not isinstance(data, dict):
            raise AuthError("Your session has ended. Sign in again.")
        return _session(data)

    def sign_out(self, access_token: str) -> None:
        if access_token:
            # This computer only. The default ends every session the account has,
            # and a clinic may be signed in on several.
            self._call("POST", "/auth/v1/logout?scope=local", token=access_token)

    def send_reset(self, email: str, redirect_to: str) -> None:
        query = urllib.parse.urlencode({"redirect_to": redirect_to})
        # The answer is ignored on purpose: whether the address has an account
        # is not something a stranger should learn from this form.
        self._call("POST", f"/auth/v1/recover?{query}", {"email": _email(email)})

    def set_password(self, access_token: str, password: str) -> None:
        _password(password)
        status, _ = self._call("PUT", "/auth/v1/user", {"password": password}, token=access_token)
        if status != 200:
            raise AuthError("That reset link has expired. Ask for a new one.")

    def user_for_token(self, access_token: str) -> User:
        if not access_token:
            raise AuthError("Sign in first.")
        status, data = self._call("GET", "/auth/v1/user", token=access_token)
        if status != 200 or not isinstance(data, dict) or not data.get("id"):
            raise AuthError("Sign in first.")
        return User(id=data["id"], email=data.get("email") or "")

    # -- profiles ----------------------------------------------------------

    def profile(self, user_id: str) -> Profile | None:
        query = urllib.parse.urlencode(
            {"select": "user_id,username,subscription_id,unlimited", "user_id": f"eq.{user_id}"}
        )
        status, data = self._call("GET", f"/rest/v1/profiles?{query}")
        if status != 200 or not isinstance(data, list):
            raise AccountsUnavailable(f"profile {status}")
        if not data:
            return None
        return Profile(
            username=data[0]["username"],
            subscription_id=data[0].get("subscription_id"),
            unlimited=data[0].get("unlimited") is True,
        )

    # -- the doctor's own details -------------------------------------------

    def details(self, user_id: str) -> DoctorDetails | None:
        columns = [*_DETAILS, "signature"]
        query = urllib.parse.urlencode({"select": ",".join(columns), "user_id": f"eq.{user_id}"})
        status, data = self._call("GET", f"/rest/v1/doctor_details?{query}")
        if status != 200 or not isinstance(data, list):
            raise AccountsUnavailable(f"details {status}")
        return DoctorDetails(**{c: data[0].get(c) for c in columns}) if data else None

    def save_details(self, user_id: str, details: DoctorDetails) -> None:
        """Replace the doctor's one row. A None signature removes a saved one."""
        row = {
            "user_id": user_id,
            **asdict(details),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        status, _ = self._call("POST", "/rest/v1/doctor_details", row,
                               prefer="resolution=merge-duplicates,return=minimal")
        if status not in (200, 201, 204):
            raise AccountsUnavailable(f"details save {status}")

    def _email_for_username(self, username: str) -> str | None:
        query = urllib.parse.urlencode(
            {"select": "user_id", "username": f"eq.{username.strip().lower()}"}
        )
        status, data = self._call("GET", f"/rest/v1/profiles?{query}")
        if status != 200 or not isinstance(data, list) or not data:
            return None
        status, user = self._call("GET", f"/auth/v1/admin/users/{data[0]['user_id']}")
        if status != 200 or not isinstance(user, dict):
            return None
        return user.get("email")

    def create_account(self, email: str, password: str, username: str, subscription_id: str) -> User:
        email = _email(email)
        username = _username(username)
        _password(password)

        status, existing = self._call("POST", "/rest/v1/rpc/user_id_for_email", {"p_email": email})
        if status != 200:
            raise AccountsUnavailable(f"email lookup {status}")

        if existing:
            user_id = str(existing)
            if self.profile(user_id) is not None:
                raise AccountExists("That email already has an account. Sign in instead.")
            status, _ = self._call("PUT", f"/auth/v1/admin/users/{user_id}", {
                "password": password, "email_confirm": True,
            })
            if status != 200:
                raise AccountsUnavailable(f"user update {status}")
        else:
            status, data = self._call("POST", "/auth/v1/admin/users", {
                "email": email, "password": password, "email_confirm": True,
            })
            if status == 422:
                raise AccountExists("That email already has an account. Sign in instead.")
            if status not in (200, 201) or not isinstance(data, dict):
                raise AccountsUnavailable(f"user create {status}")
            user_id = data["id"]

        status, _ = self._call("POST", "/rest/v1/profiles", {
            "user_id": user_id, "username": username, "subscription_id": subscription_id,
        }, prefer="return=minimal")
        if status == 409:
            raise AccountExists("That username, or this subscription, already has an account.")
        if status not in (200, 201, 204):
            raise AccountsUnavailable(f"profile insert {status}")
        return User(id=user_id, email=email)


    def change_sign_in(self, user: User, password: str, email: str, username: str,
                       new_password: str) -> None:
        """Correct what the doctor signs in with. Needs their current password:
        a session alone must not be enough to take an account over."""
        email, username = _email(email), _username(username)
        _password(new_password)
        self.sign_in(user.email, password)
        status, _ = self._call(
            "PATCH", f"/rest/v1/profiles?{urllib.parse.urlencode({'user_id': f'eq.{user.id}'})}",
            {"username": username}, prefer="return=minimal")
        if status == 409:
            raise AccountExists("That username is taken. Pick another.")
        if status not in (200, 204):
            raise AccountsUnavailable(f"username update {status}")
        change = {}
        if email != user.email.lower():
            change |= {"email": email, "email_confirm": True}
        if new_password != password:
            change["password"] = new_password
        if not change:
            return
        status, _ = self._call("PUT", f"/auth/v1/admin/users/{user.id}", change)
        if status == 422:
            raise AccountExists("That email already has an account, or that password can't be used.")
        if status != 200:
            raise AccountsUnavailable(f"sign-in update {status}")


class NullAccounts:
    """No Supabase configured. Every call fails closed with a 503."""

    def __getattr__(self, name):
        def unavailable(*_args, **_kwargs):
            raise AccountsUnavailable("accounts are not configured")

        return unavailable


def build_accounts():
    url = os.environ.get("SUPABASE_URL", "").strip()
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
    if not url or not key:
        return NullAccounts()
    return SupabaseAccounts(url, key)
