"""
Security hardening tests (U-SEC-02 Host/Origin guard, U-SEC-04 headers,
U-SEC-06 stored-text sanitisation, U-SEC-07 body cap).

The middlewares are exercised as pure ASGI components (no HTTP server, no DB), so
these are fast and hermetic; the live header/limit behaviour is asserted end-to-end
in the session notes.
"""
from __future__ import annotations

import pytest

from app.core.config import Settings, settings
from app.core.middleware import HostOriginGuardMiddleware, SecurityHeadersAndSizeMiddleware
from app.core.sanitize import sanitize_text


async def _dummy_app(scope, receive, send):
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": b'{"ok":true}'})


def _scope(path="/api/health", headers=None):
    return {
        "type": "http", "http_version": "1.1", "method": "GET", "path": path,
        "raw_path": path.encode(), "query_string": b"", "headers": headers or [],
        "client": ("127.0.0.1", 12345), "server": ("127.0.0.1", 8002), "scheme": "http",
    }


async def _receive():
    return {"type": "http.request", "body": b"", "more_body": False}


def _start_status(messages):
    return next(m["status"] for m in messages if m["type"] == "http.response.start")


def _headers(messages):
    start = next(m for m in messages if m["type"] == "http.response.start")
    return {k.lower(): v for k, v in start["headers"]}


async def test_body_size_cap_rejects_oversized_requests(monkeypatch):
    monkeypatch.setattr(Settings, "max_upload_bytes", property(lambda self: 100))
    sent: list = []

    async def send(message):
        sent.append(message)

    await SecurityHeadersAndSizeMiddleware(_dummy_app)(
        _scope(headers=[(b"content-length", b"500")]), _receive, send
    )
    assert _start_status(sent) == 413


async def test_security_headers_added_and_csp_only_on_api(monkeypatch):
    monkeypatch.setattr(settings, "security_headers_enabled", True)

    sent: list = []

    async def send(message):
        sent.append(message)

    await SecurityHeadersAndSizeMiddleware(_dummy_app)(_scope(path="/api/health"), _receive, send)
    headers = _headers(sent)
    assert headers[b"x-content-type-options"] == b"nosniff"
    assert headers[b"x-frame-options"] == b"DENY"
    assert any(k.startswith(b"content-security-policy") for k in headers)  # CSP on API

    docs_sent: list = []

    async def send_docs(message):
        docs_sent.append(message)

    await SecurityHeadersAndSizeMiddleware(_dummy_app)(_scope(path="/docs"), _receive, send_docs)
    doc_headers = _headers(docs_sent)
    # /docs is exempt from CSP so Swagger's own assets load, but keeps the other headers.
    assert not any(k.startswith(b"content-security-policy") for k in doc_headers)
    assert doc_headers[b"x-content-type-options"] == b"nosniff"


async def test_host_guard_blocks_foreign_host_and_allows_local(monkeypatch):
    import app.core.middleware as mwmod

    monkeypatch.setattr(mwmod, "_ALLOWED_HOSTNAMES", set(settings.allowed_hosts_list))

    foreign: list = []

    async def send_foreign(message):
        foreign.append(message)

    await HostOriginGuardMiddleware(_dummy_app)(
        _scope(headers=[(b"host", b"evil.example.com")]), _receive, send_foreign
    )
    assert _start_status(foreign) == 403

    local: list = []

    async def send_local(message):
        local.append(message)

    await HostOriginGuardMiddleware(_dummy_app)(
        _scope(headers=[(b"host", b"127.0.0.1:8002")]), _receive, send_local
    )
    assert _start_status(local) == 200


def test_sanitize_text_strips_markup_and_control_chars():
    assert sanitize_text("<script>alert(1)</script>Hi") == "alert(1) Hi"
    cleaned = sanitize_text("<b>Bold</b> & <i>italic</i>")
    assert "<" not in cleaned and ">" not in cleaned
    assert sanitize_text(None) == ""
    assert sanitize_text("A   B\tC\nD") == "A B C D"
    assert len(sanitize_text("x" * 1000, limit=50)) == 50
    assert sanitize_text(123) == "123"  # non-string input is stringified, never crashes