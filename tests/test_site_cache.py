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
