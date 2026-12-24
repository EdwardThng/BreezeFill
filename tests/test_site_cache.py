"""The website's HTML is never answered "not modified".

Found 2026-12-04: breezefill.com kept showing returning visitors the old site
after the redesign deployed. Starlette's StaticFiles derives a file's ETag and
Last-Modified from its mtime and size alone. On Vercel every deployed file
carries the same fixed mtime, and index.html is the same 911 bytes in every
build (only the equal-length asset hashes inside it change), so the ETag never
changed between deploys. A browser revalidating its cached page got 304 and
kept the old index.html, still pointing at the old cached bundle.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent))

import main
from test_account_routes import FakeAccounts

FIXED_MTIME = 1540000000  # what every file on a Vercel deploy reports


def _site(tmp_path: Path) -> TestClient:
    (tmp_path / "index.html").write_text("<!doctype html><script src=/assets/a.js></script>")
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "a.js").write_text("console.log(1)")
    for f in (tmp_path / "index.html", tmp_path / "assets" / "a.js"):
        os.utime(f, (FIXED_MTIME, FIXED_MTIME))
    app = FastAPI()
    app.mount("/", main.SiteFiles(directory=tmp_path, html=True), name="site")
    return TestClient(app)


def test_a_revalidated_page_is_sent_again_not_304(tmp_path: Path) -> None:
    client = _site(tmp_path)
    first = client.get("/")
    assert first.status_code == 200

    again = client.get(
        "/",
        headers={
            "If-None-Match": first.headers.get("etag", '"x"'),
            "If-Modified-Since": first.headers.get("last-modified", ""),
        },
    )
    assert again.status_code == 200
    assert "<script" in again.text


def test_hashed_assets_still_answer_304(tmp_path: Path) -> None:
    # The positive case: only the HTML gives up revalidation. A hashed asset
    # never changes under its name, so "not modified" is true for it.
    client = _site(tmp_path)
    first = client.get("/assets/a.js")
    assert first.status_code == 200

    again = client.get("/assets/a.js", headers={"If-None-Match": first.headers["etag"]})
    assert again.status_code == 304


def test_a_changed_page_gets_a_new_etag_even_at_the_same_size(tmp_path: Path) -> None:
    # The property that actually matters in production: Vercel's edge answers
    # 304 itself whenever the browser's If-None-Match equals the ETag the
    # function returned, so refusing 304 in the app is not enough (found when
    # the first fix deployed and the edge still sent 304). The ETag has to
    # move when the page does — here with mtime and size both unchanged, which
    # is exactly what a redeploy looks like.
    client = _site(tmp_path)
    before = client.get("/").headers["etag"]

    page = tmp_path / "index.html"
    old = page.read_text()
    page.write_text(old.replace("a.js", "b.js"))
    os.utime(page, (FIXED_MTIME, FIXED_MTIME))
    assert page.stat().st_size == len(old.encode())

    after = client.get("/").headers["etag"]
    assert after != before
    # ...and an unchanged page keeps its ETag, so revalidation still works.
    assert client.get("/").headers["etag"] == after


def test_the_site_s_screens_are_served_at_real_paths(tmp_path: Path) -> None:
    # The site routed by hash (/#/get) until 2026-12-04 because the server had
    # no file called "get" and answered 404. Each screen now has a real path,
    # and the server hands back the one page for it; React picks the screen.
    client = _site(tmp_path)
    for path in ("/get", "/demo", "/app"):
        response = client.get(path, params={"session_id": "cs_test_1"} if path == "/get" else None)
        assert response.status_code == 200, path
        assert "<script" in response.text, path


def test_each_landing_section_has_a_path_under_product(tmp_path: Path) -> None:
    # /product/how replaced /#how on 2026-12-04. Same page; React scrolls.
    client = _site(tmp_path)
    for section in ("how", "privacy", "try", "pricing", "faq"):
        response = client.get(f"/product/{section}")
        assert response.status_code == 200, section
        assert "<script" in response.text, section


def test_product_by_itself_is_not_a_page(tmp_path: Path) -> None:
    # The owner's call: /product only exists to hold the sections. On its own
    # it is "page not found" — the site's own page for it, so there is a way
    # home, but with a real 404 status so nothing indexes it as a page.
    client = _site(tmp_path)
    for path in ("/product", "/product/", "/product/nonsense", "/nonsense"):
        response = client.get(path)
        assert response.status_code == 404, path
        assert "<script" in response.text, path


def test_a_missing_file_is_a_plain_404_not_the_page(tmp_path: Path) -> None:
    # A lost asset answered with HTML would be parsed as JavaScript and fail
    # far from the cause; only extensionless paths get the not-found page.
    client = _site(tmp_path)
    for path in ("/assets/missing.js", "/logo.png"):
        response = client.get(path)
        assert response.status_code == 404, path
        assert "<script" not in response.text, path


def test_every_screen_opens_as_a_page_in_a_browser(tmp_path: Path, monkeypatch) -> None:
    # /account is a screen AND a data route. Opened or refreshed, it showed the
    # route's {"detail":"Sign in first."} (found 2026-12-24).
    _site(tmp_path)
    monkeypatch.setattr(main, "FRONTEND_DIR", tmp_path)
    client = TestClient(main.app)
    page = client.get("/account", headers={"Accept": "text/html,application/xhtml+xml,*/*;q=0.8"})
    assert page.status_code == 200
    assert page.headers["content-type"].startswith("text/html")
    assert "<script" in page.text
    # One address, two answers: no cache may hand the page to the data call.
    assert "accept" in page.headers["vary"].lower()
    assert page.headers["cache-control"] == "no-store"
    # No other screen may be shadowed by a route.
    routes = {getattr(r, "path", None) for r in main.app.routes}
    assert {s for s in main.SiteFiles.SCREENS if f"/{s}" in routes} == {"account"}


def test_the_sites_own_account_call_still_gets_data(tmp_path: Path, monkeypatch) -> None:
    _site(tmp_path)
    monkeypatch.setattr(main, "FRONTEND_DIR", tmp_path)
    client = TestClient(main.app)
    monkeypatch.setattr(main, "_ACCOUNTS", FakeAccounts())
    refused = client.get("/account", headers={"Accept": "*/*"})
    assert (refused.status_code, refused.json()) == (401, {"detail": "Sign in first."})
    # A token always means data, whatever the caller says it accepts.
    held = client.get("/account", headers={"Accept": "text/html", "Authorization": "Bearer x"})
    assert not held.headers["content-type"].startswith("text/html")
