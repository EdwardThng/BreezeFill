"""Password-protected form-bank inspection. No inference runs on review reads."""

import hmac
import json
import os
from pathlib import Path
import re
import secrets
import time
from typing import Literal

import io
from pypdf import PdfReader
from starlette.concurrency import run_in_threadpool
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, Response
from pydantic import BaseModel, SecretStr

from form_bank import HISTORICAL_FORMS, NullBank, key_for, form_id_for
from form_intake import IntakeError, derive_schema, probe_pdf
from form_layout import widget_boxes
from vision_intake import derive_overlay_schema

COOKIE = "__Host-breezefill-admin"
ASSETS = Path(__file__).with_name("admin_ui")
KEY = re.compile(r"[0-9a-f]{32}")
SESSION_SECONDS = 4 * 3600


def password():
    secret = os.environ.get("BREEZEFILL_ADMIN_PASSWORD", "")
    if len(secret) < 32 or os.environ.get("BREEZEFILL_ADMIN_DISABLED") == "1":
        raise HTTPException(404)
    return secret.encode()


def signature(value):
    return hmac.digest(password(), value.encode(), "sha256").hex()


def authenticated(request: Request):
    password()
    token = request.cookies.get(COOKIE, "")
    parts = token.split(".")
    return (
        len(parts) == 3
        and re.fullmatch(r"[0-9]{10}", parts[0])
        and int(parts[0]) > time.time()
        and re.fullmatch("[a-f0-9]{32}", parts[1])
        and re.fullmatch("[a-f0-9]{64}", parts[2])
        and secrets.compare_digest(signature(".".join(parts[:2])), parts[2])
    )


def same_origin(request: Request):
    if request.headers.get("origin") != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "Reload the console and try again.")


class Credentials(BaseModel):
    password: SecretStr


class Decision(BaseModel):
    status: Literal["Reviewed", "Needs correction"]


def catalog(store):
    names = store.names()

    def optional(name, default):
        return store.read(name) if name in names else default

    rows = []
    for key in sorted(
        {n.split(".")[0] for n in names if KEY.fullmatch(n.split(".")[0])}
    ):
        record = json.loads(optional(key + ".arrival", "{}"))
        target = (optional(key + ".replacement", key.encode())).decode()
        ready = {target + ".json", target + ".pdf"} <= names
        schema = {}
        if ready and target in HISTORICAL_FORMS:
            schema = {"fill_mode": "acroform"}
        elif ready and target + ".summary" in names:
            schema = json.loads(store.read(target + ".summary"))
        elif ready:
            # Upgrade pre-summary records once, using the winning immutable mapping.
            schema = store.write_summary(
                target, json.loads(store.read(target + ".json"))
            )
        if ready:
            status = (optional(target + ".review", b"Needs review")).decode()
        else:
            status = (
                "Blank copy needed"
                if record.get("blank_needed")
                else "Storage incomplete"
            )
        insurer = schema.get("insurer")
        name = schema.get("display_name")
        if target in HISTORICAL_FORMS and ready:
            insurer = HISTORICAL_FORMS[target][1]
            name = f"{insurer} — Group Hospital & Surgical claim"
        rows.append(
            dict(
                key=key,
                target=target,
                name=name if name not in (None, "blank", "Uploaded form") else key,
                insurer=insurer,
                type=schema.get("fill_mode") or "scan",
                arrived=record.get("arrived")
                or (
                    float(store.read(key + ".failed"))
                    if key + ".failed" in names
                    else None
                ),
                status=status,
            )
        )
    linked = {row["target"] for row in rows if row["target"] != row["key"]}
    return sorted(
        (r for r in rows if r["key"] not in linked or r["arrived"]),
        key=lambda r: r["arrived"] or 0,
        reverse=True,
    )


def rasterizer():
    try:
        import pymupdf
    except ImportError:
        raise HTTPException(503, "PDF preview is unavailable.") from None
    return pymupdf


def preview_geometry(pdf, inventory):
    """Convert native and intake rectangles to the cropped, rotated preview."""
    fitz = rasterizer()
    reader = PdfReader(io.BytesIO(pdf))
    native = widget_boxes(pdf)
    with fitz.open(stream=pdf, filetype="pdf") as doc:
        pages = [[p.rect.width, p.rect.height] for p in doc]

    def transform(number, rect, *, inventory_coords):
        if not rect or len(rect) != 4 or not 1 <= number <= len(pages):
            return None
        page = reader.pages[number - 1]
        media, crop = page.mediabox, page.cropbox
        x, y, w, h = rect
        # Inventory uses raw PDF x and mediabox.height - PDF y. The native
        # layout helper instead measures both axes from the media top-left.
        left = x if inventory_coords else x + float(media.left)
        top = float(media.height if inventory_coords else media.top) - y
        crop_rect = fitz.Rect(0, 0, float(crop.width), float(crop.height))
        x, y = left - float(crop.left), float(crop.top) - top
        box = fitz.Rect(x, y, x + w, y + h) & crop_rect
        if box.is_empty:
            return None
        rotation = fitz.Matrix(page.rotation)
        frame = crop_rect * rotation
        box = box * rotation
        width, height = pages[number - 1]
        sx, sy = width / frame.width, height / frame.height
        return dict(
            page=number,
            x=(box.x0 - frame.x0) * sx,
            y=(box.y0 - frame.y0) * sy,
            w=box.width * sx,
            h=box.height * sy,
        )

    widgets = {}
    for name, boxes in native.items():
        widgets[name] = []
        for b in boxes:
            box = transform(b.page, [b.x, b.y, b.w, b.h], inventory_coords=False)
            if box:
                widgets[name].append(box)
    stored = {
        w["id"]: transform(w["page"], w.get("rect"), inventory_coords=True)
        for w in inventory
    }
    return dict(pages=pages, widgets=widgets, inventory=stored)


def install_admin(app, bank, frontend):
    def session_active(request):
        if not authenticated(request):
            return False
        nonce = request.cookies[COOKIE].split(".")[1]
        return bank().read("logout-" + nonce) is None

    def require_admin(request: Request):
        if not session_active(request):
            raise HTTPException(401, "Sign in to continue.")

    public = APIRouter(
        prefix="/admin", dependencies=[Depends(password)], include_in_schema=False
    )
    private = APIRouter(
        prefix="/admin", dependencies=[Depends(require_admin)], include_in_schema=False
    )

    @app.middleware("http")
    async def admin_headers(request, call_next):
        if request.url.path.split("/")[1] != "admin":
            return await call_next(request)
        try:
            response = await call_next(request)
        except Exception:
            response = Response(
                '{"detail":"Admin storage or document unavailable. Retry shortly."}',
                status_code=503,
                media_type="application/json",
            )
        response.headers.update(
            {
                "Cache-Control": "private, no-store",
                "Vary": "Cookie",
                "X-Content-Type-Options": "nosniff",
                "X-Frame-Options": "DENY",
                "Referrer-Policy": "no-referrer",
            }
        )
        return response

    @public.get("")
    def entry(request: Request):
        page = "console.html" if session_active(request) else "login.html"
        html = (ASSETS / page).read_text()
        css = next((frontend / "assets").glob("index-*.css"), None)
        return HTMLResponse(
            html.replace(
                "APP_STYLES", f"/assets/{css.name}" if css else "/admin/styles.css"
            )
        )

    @public.get("/styles.css")
    def styles():
        return FileResponse(ASSETS / "admin.css", media_type="text/css")

    @public.post("/login", dependencies=[Depends(same_origin)])
    def login(body: Credentials):
        store = bank()
        if isinstance(store, NullBank):
            raise HTTPException(
                503, "Configure private form-bank storage before signing in."
            )
        window = int(time.time() // 300)
        slots = [f"login-{window}-{i}" for i in range(5)]
        # Reserve before verifying so simultaneous attempts share the same limit.
        if store.read(slots[-1]) is not None or not any(
            store.write(slot, secrets.token_bytes(16)) for slot in slots
        ):
            raise HTTPException(429, "Too many attempts. Try again in five minutes.")
        if not secrets.compare_digest(
            body.password.get_secret_value().encode(), password()
        ):
            raise HTTPException(401, "Incorrect password.")
        value = f"{int(time.time()) + SESSION_SECONDS}.{secrets.token_hex(16)}"
        response = Response(status_code=204)
        response.set_cookie(
            COOKIE,
            f"{value}.{signature(value)}",
            secure=True,
            httponly=True,
            samesite="strict",
            max_age=SESSION_SECONDS,
            path="/",
        )
        return response

    @private.post("/logout", dependencies=[Depends(same_origin)])
    def logout(request: Request):
        nonce = request.cookies[COOKIE].split(".")[1]
        bank().write("logout-" + nonce, b"1")
        response = Response(status_code=204)
        response.delete_cookie(COOKIE, secure=True, httponly=True, samesite="strict")
        return response

    @private.get("/console.js")
    def script():
        return FileResponse(ASSETS / "console.js", media_type="text/javascript")

    @private.get("/forms")
    def forms():
        return catalog(bank())

    def valid(key):
        if not KEY.fullmatch(key):
            raise HTTPException(404)

    def read(key, ext):
        valid(key)
        data = bank().read(f"{key}.{ext}")
        if data is None:
            raise HTTPException(404)
        return data

    @private.get("/forms/{key}/json")
    def mapping(key: str):
        return Response(read(key, "json"), media_type="application/json")

    @private.get("/forms/{key}/pdf")
    def original(key: str):
        return Response(
            read(key, "pdf"),
            media_type="application/pdf",
            headers={"Content-Disposition": "attachment; filename=blank-form.pdf"},
        )

    @private.get("/forms/{key}/geometry")
    def geometry(key: str):
        mapping = json.loads(read(key, "json"))
        return preview_geometry(read(key, "pdf"), mapping.get("widget_inventory", []))

    @private.get("/forms/{key}/pages/{number}")
    def page(key: str, number: int):
        pymupdf = rasterizer()
        with pymupdf.open(stream=read(key, "pdf"), filetype="pdf") as doc:
            if not 1 <= number <= len(doc):
                raise HTTPException(404)
            page = doc[number - 1]
            zoom = 1600 / max(page.rect.width, page.rect.height)
            image = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom)).tobytes("jpg")
            return Response(image, media_type="image/jpeg")

    @private.post("/forms/{key}/review", dependencies=[Depends(same_origin)])
    def review(key: str, body: Decision):
        read(key, "pdf")
        read(key, "json")
        bank().write(key + ".review", body.status.encode(), overwrite=True)
        return Response(status_code=204)

    @private.post("/forms/{key}/blank", dependencies=[Depends(same_origin)])
    async def blank(key: str, request: Request):
        if request.headers.get("x-confirmed-blank") != "yes":
            raise HTTPException(409, "A confirmed blank copy is required.")
        data = await request.body()
        if len(data) > 20 * 1024 * 1024:
            raise HTTPException(413)
        return await run_in_threadpool(save_blank, key, data)

    def save_blank(key, data):
        record = json.loads(read(key, "arrival"))
        if not record.get("blank_needed"):
            raise HTTPException(409, "A confirmed blank copy is required.")
        target = key_for(data)
        try:
            probe = probe_pdf(data)
            if probe.already_filled or probe.encrypted:
                raise HTTPException(422, "Supply an empty, unlocked PDF.")
            schema = bank().get_schema(target)
            if schema is None:
                derive = derive_schema if probe.fillable else derive_overlay_schema
                schema = derive(
                    data,
                    form_id_for(target),
                    display_name="Blank form " + target[:8],
                    insurer=None,
                    pdf_path=f"bank://{target}.pdf",
                )
                if any(f.already_filled for f in schema.fields):
                    raise HTTPException(422, "The supplied copy contains answers.")
                bank().save(target, schema, data)
        except IntakeError as exc:
            raise HTTPException(422, str(exc)) from None
        bank().write(key + ".replacement", target.encode())
        return {"target": (bank().read(key + ".replacement")).decode()}

    app.include_router(public)
    app.include_router(private)
