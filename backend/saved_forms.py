"""Saved forms: unfinished ones to carry on with, finished ones to open again.

THE ONE PLACE PATIENT DATA IS KEPT (2026-12-24, the owner's call), and this
server only ever handles it encrypted. The doctor's browser encrypts the note,
the answers and the PDFs before sending them (frontend/src/savedForms.ts), so
what arrives here, and what Supabase holds, is ciphertext. Readable: whose form
it is, when it was saved, and whether it is finished.

The key is per account: HMAC(FORMFILL_FORMS_SECRET, user id), handed only to
that signed-in account. It is never stored, and the secret must never be put in
the database, because then one leak would hold both halves. CHANGING OR LOSING
THE SECRET MAKES EVERY SAVED FORM UNREADABLE, for good.

This protects against a leaked database, not against whoever runs the server:
the server can derive any account's key. Do not claim otherwise in public copy.

Off (503, and `saves_forms` false on /account) until the secret is set. Needs
an account: a demo code saves nothing. A lapsed subscription can still open,
download and delete what it saved.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import os
import re
import urllib.parse
from datetime import datetime, timezone
from typing import Callable, Literal
from uuid import UUID

from fastapi import APIRouter, Body, Header, HTTPException, Response
from pydantic import BaseModel, Field

from accounts import AccountsUnavailable, AuthError
from analytics import identify_user, track

logger = logging.getLogger("formfill")

BUCKET = "saved-forms"
PAGE = 500
# Under Vercel's 4.5 MB body limit. The browser cuts bigger files into parts.
MAX_PART_BYTES = 3_500_000
MIN_SECRET = 32
_FILE = re.compile(r"[a-z0-9-]{1,40}\.\d{1,3}")
_NO_STORE = {"Cache-Control": "no-store"}


class SaveConflict(Exception):
    """The form was saved, or deleted, somewhere else since it was opened."""


def _secret() -> bytes:
    secret = os.environ.get("FORMFILL_FORMS_SECRET", "").strip().encode()
    return secret if len(secret) >= MIN_SECRET else b""


def saving_is_on() -> bool:
    return bool(_secret())


def account_key(user_id: str) -> str:
    """The account's 256-bit key, base64. The same one every time."""
    secret = _secret()
    if not secret:
        raise AccountsUnavailable("saved forms are not configured")
    digest = hmac.new(secret, f"saved-forms:v1:{user_id}".encode(), hashlib.sha256).digest()
    return base64.b64encode(digest).decode()


class SavedForms:
    """The table and the bucket, over an accounts store's connection."""

    def __init__(self, accounts):
        self.accounts = accounts

    def _rows(self, user_id: str, form_id: str | None = None, **query) -> str:
        where = {"user_id": f"eq.{user_id}", **({"id": f"eq.{form_id}"} if form_id else {}), **query}
        return f"/rest/v1/saved_forms?{urllib.parse.urlencode(where)}"

    def list(self, user_id: str) -> list[dict]:
        found: list[dict] = []
        while True:
            status, data = self.accounts._call("GET", self._rows(
                user_id, select="id,status,summary,created_at,updated_at",
                order="updated_at.desc,id", limit=PAGE, offset=len(found),
            ))
            if status != 200 or not isinstance(data, list):
                raise AccountsUnavailable(f"saved forms list {status}")
            found += data
            if len(data) < PAGE:
                return found

    def get(self, user_id: str, form_id: str, columns: str = "id,status,version,body") -> dict | None:
        status, data = self.accounts._call("GET", self._rows(user_id, form_id, select=columns))
        if status != 200 or not isinstance(data, list):
            raise AccountsUnavailable(f"saved form read {status}")
        return data[0] if data else None

    def save(self, user_id: str, form_id: str, version: int, status: str, summary: str, body: str) -> int:
        """Save over `version` (0 for a new form). Returns the new version."""
        row = {"status": status, "summary": summary, "body": body, "version": version + 1}
        if version == 0:
            code, _ = self.accounts._call(
                "POST", "/rest/v1/saved_forms", {"user_id": user_id, "id": form_id, **row},
                prefer="return=minimal")
            if code == 409:
                raise SaveConflict
            if code not in (200, 201, 204):
                raise AccountsUnavailable(f"saved form insert {code}")
            return 1
        row["updated_at"] = datetime.now(timezone.utc).isoformat()
        code, data = self.accounts._call(
            "PATCH", self._rows(user_id, form_id, version=f"eq.{version}", select="version"), row,
            prefer="return=representation")
        if code != 200 or not isinstance(data, list):
            raise AccountsUnavailable(f"saved form update {code}")
        if not data:
            raise SaveConflict
        return version + 1

    def delete(self, user_id: str, form_id: str) -> None:
        # Files first, so a failure leaves the row to try again from. Then once
        # more, for a file another tab was still sending.
        self._delete_files(user_id, form_id)
        status, _ = self.accounts._call("DELETE", self._rows(user_id, form_id), prefer="return=minimal")
        if status not in (200, 204):
            raise AccountsUnavailable(f"saved form delete {status}")
        self._delete_files(user_id, form_id)

    def _delete_files(self, user_id: str, form_id: str) -> None:
        while True:
            status, data = self.accounts._call(
                "POST", f"/storage/v1/object/list/{BUCKET}",
                {"prefix": f"{user_id}/{form_id}", "limit": 100, "offset": 0})
            if status != 200 or not isinstance(data, list):
                raise AccountsUnavailable(f"saved files list {status}")
            if not data:
                return
            self.delete_files(user_id, form_id, [item["name"] for item in data])

    def delete_files(self, user_id: str, form_id: str, names: list[str]) -> None:
        status, data = self.accounts._call(
            "DELETE", f"/storage/v1/object/{BUCKET}",
            {"prefixes": [f"{user_id}/{form_id}/{name}" for name in names]})
        # Storage answers with what it removed. Nothing removed is a failure,
        # not a reason for _delete_files to ask for ever.
        if status != 200 or not data:
            raise AccountsUnavailable(f"saved files delete {status}")

    def _file(self, method: str, user_id: str, form_id: str, name: str, data: bytes | None = None):
        headers = {"apikey": self.accounts.key, "Authorization": f"Bearer {self.accounts.key}"}
        if data is not None:
            headers |= {"Content-Type": "application/octet-stream", "x-upsert": "true"}
        status, payload = self.accounts.transport(
            method, f"{self.accounts.url}/storage/v1/object/{BUCKET}/{user_id}/{form_id}/{name}",
            headers, data)
        if status not in (200, 201):
            raise AccountsUnavailable(f"saved file {method.lower()} {status}")
        return payload

    def put_file(self, user_id: str, form_id: str, name: str, data: bytes) -> None:
        self._file("POST", user_id, form_id, name, data)

    def get_file(self, user_id: str, form_id: str, name: str) -> bytes:
        return self._file("GET", user_id, form_id, name)


class KeyResponse(BaseModel):
    owner: str
    key: str


class SaveRequest(BaseModel):
    # Whose key encrypted this. If somebody else signed in on this browser
    # meanwhile, saving under their account would file one doctor's patient
    # with another, unreadable to both.
    owner: str
    version: int = Field(ge=0)
    status: Literal["draft", "done"]
    summary: str = Field(max_length=20_000)
    body: str = Field(max_length=3_500_000)


def install_saved_forms(app, accounts_store: Callable, forms_for: Callable = SavedForms) -> None:
    router = APIRouter(prefix="/saved-forms")

    def run(fn, *args):
        try:
            return fn(*args)
        except AuthError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from None
        except SaveConflict:
            raise HTTPException(status_code=409, detail="This form was changed somewhere else.") from None
        except AccountsUnavailable as exc:
            logger.error("saved forms call failed: %s", exc)
            raise HTTPException(status_code=503, detail="Saved forms are unavailable just now.") from None

    def signed_in(authorization: str | None) -> str:
        if not saving_is_on():
            raise HTTPException(status_code=503, detail="Saved forms are unavailable just now.")
        scheme, _, token = (authorization or "").partition(" ")
        user_id = run(accounts_store().user_for_token, token.strip() if scheme.lower() == "bearer" else "").id
        identify_user(user_id)
        return user_id

    def forms():
        return forms_for(accounts_store())

    def named(name: str) -> str:
        if not _FILE.fullmatch(name):
            raise HTTPException(status_code=404, detail="No such file.")
        return name

    @router.get("/key", response_model=KeyResponse)
    def get_key(response: Response, authorization: str | None = Header(default=None)):
        user_id = signed_in(authorization)
        response.headers.update(_NO_STORE)
        return KeyResponse(owner=user_id, key=run(account_key, user_id))

    @router.get("")
    def list_saved(response: Response, authorization: str | None = Header(default=None)) -> list[dict]:
        user_id = signed_in(authorization)
        response.headers.update(_NO_STORE)
        return run(forms().list, user_id)

    @router.get("/{form_id}")
    def get_saved(form_id: UUID, response: Response, authorization: str | None = Header(default=None)) -> dict:
        user_id = signed_in(authorization)
        found = run(forms().get, user_id, str(form_id))
        if found is None:
            raise HTTPException(status_code=404, detail="That form is not in your account. It may have been deleted.")
        response.headers.update(_NO_STORE)
        return found

    @router.put("/{form_id}")
    def put_saved(form_id: UUID, request: SaveRequest, authorization: str | None = Header(default=None)) -> dict:
        user_id = signed_in(authorization)
        if request.owner != user_id:
            raise HTTPException(status_code=409, detail="Someone else has signed in on this browser.")
        if request.version == 0 and run(accounts_store().profile, user_id) is None:
            raise HTTPException(status_code=403, detail="Subscribe to save forms.")
        version = run(forms().save, user_id, str(form_id), request.version,
                       request.status, request.summary, request.body)
        track("saved_form_saved", {"status": request.status, "is_new": request.version == 0})
        return {"version": version}

    @router.delete("/{form_id}", status_code=204)
    def delete_saved(form_id: UUID, authorization: str | None = Header(default=None)) -> Response:
        run(forms().delete, signed_in(authorization), str(form_id))
        return Response(status_code=204)

    @router.put("/{form_id}/files/{name}", status_code=204)
    def put_file(form_id: UUID, name: str, authorization: str | None = Header(default=None),
                 data: bytes = Body(media_type="application/octet-stream")) -> Response:
        user_id = signed_in(authorization)
        if len(data) > MAX_PART_BYTES:
            raise HTTPException(status_code=413, detail="That file part is too large.")
        # Never a file without its form: nothing would list it or delete it.
        if run(forms().get, user_id, str(form_id), "id") is None:
            raise HTTPException(status_code=409, detail="This form was deleted.")
        run(forms().put_file, user_id, str(form_id), named(name), data)
        return Response(status_code=204)

    @router.get("/{form_id}/files/{name}")
    def get_file(form_id: UUID, name: str, authorization: str | None = Header(default=None)) -> Response:
        data = run(forms().get_file, signed_in(authorization), str(form_id), named(name))
        return Response(content=data, media_type="application/octet-stream", headers=_NO_STORE)

    @router.delete("/{form_id}/files/{name}", status_code=204)
    def delete_file(form_id: UUID, name: str, authorization: str | None = Header(default=None)) -> Response:
        run(forms().delete_files, signed_in(authorization), str(form_id), [named(name)])
        return Response(status_code=204)

    app.include_router(router)
