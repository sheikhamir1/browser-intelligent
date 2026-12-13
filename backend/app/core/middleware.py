"""
HTTP middleware: request id, latency log, per-request DB session context.

``RequestIdMiddleware`` is pure ASGI (not ``BaseHTTPMiddleware``) on purpose:
BaseHTTPMiddleware buffers streaming responses, which would break Server-Sent
Events used by ``/api/chat/stream``.
"""

from __future__ import annotations

import hashlib
import hmac
import time
import uuid

from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import settings
from app.core.logging import get_logger, log_data, request_id_ctx

access_logger = get_logger("app.access")

# Hostnames the API will answer for. Covers the configured bind host(s) plus the
# hostnames embedded in the CORS origins, so the dashboard/extension keep working
# while a rebounded or foreign host gets a 403 before it reaches a handler.
_ALLOWED_HOSTNAMES = set(settings.allowed_hosts_list) | {
    u.split("://", 1)[-1].split("/", 1)[0].split(":", 1)[0].lower()
    for u in settings.cors_origins_list
    if "://" in u
}


class RequestIdMiddleware:
    """Assign an id per request, expose it via ``X-Request-Id`` and log the outcome."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        # Trust an inbound id so a browser extension / proxy trace survives hops.
        request_id = headers.get("x-request-id") or uuid.uuid4().hex

        token = request_id_ctx.set(request_id)
        start = time.perf_counter()
        status_code = 500  # overwritten below unless the app crashed early

        async def send_wrapper(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message["status"])
                raw_headers = list(message.get("headers", []))
                raw_headers.append((b"x-request-id", request_id.encode()))
                raw_headers.append(
                    (b"x-process-time-ms", f"{(time.perf_counter() - start) * 1000:.1f}".encode())
                )
                message = {**message, "headers": raw_headers}
                if message["status"] >= 500:  # type: ignore[comparison-overlap]
                    access_logger.error(
                        "request failed",
                        extra=log_data(
                            method=scope.get("method"),
                            path=scope.get("path"),
                            status_code=message["status"],
                            duration_ms=round((time.perf_counter() - start) * 1000, 1),
                        ),
                    )
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            request_id_ctx.reset(token)
            # Log successful/4xx requests at info/debug; 5xx handled above.
            if status_code < 500:
                level = "info" if status_code >= 400 else "debug"
                getattr(access_logger, level)(
                    "http",
                    extra=log_data(
                        method=scope.get("method"),
                        path=scope.get("path"),
                        status_code=status_code,
                        duration_ms=round((time.perf_counter() - start) * 1000, 1),
                    ),
                )


def app_lock_token(passphrase: str) -> str:
    """Stateless unlock token: sha256 of the passphrase (never sent/stored raw)."""
    return hashlib.sha256(passphrase.encode()).hexdigest()


#: Paths reachable while locked: health probes and the unlock call itself.
_APP_LOCK_EXEMPT_PREFIXES = ("/api/health", "/api/auth/unlock", "/openapi.json", "/docs", "/redoc")


class AppLockMiddleware:
    """
    Optional passphrase gate (U-SEC-13). Pure ASGI like RequestIdMiddleware so
    SSE streaming is untouched. Active only when ``APP_LOCK_PASSPHRASE`` is set;
    requests must then carry ``X-App-Lock: <token>`` from ``POST /api/auth/unlock``.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        passphrase = settings.app_lock_passphrase
        path = scope.get("path", "")
        if not passphrase or path.startswith(_APP_LOCK_EXEMPT_PREFIXES):
            await self.app(scope, receive, send)
            return
        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        if hmac.compare_digest(headers.get("x-app-lock", ""), app_lock_token(passphrase)):
            await self.app(scope, receive, send)
            return
        response = JSONResponse(
            status_code=401,
            content={
                "error": {
                    "code": "app_locked",
                    "message": "App is locked. Unlock with your passphrase.",
                    "details": {},
                }
            },
        )
        await response(scope, receive, send)


def cors_middleware_kwargs() -> dict[str, object]:
    """
    Arguments for ``starlette.middleware.cors.CORSMiddleware``.

    Chrome MV3 extensions send ``Origin: chrome-extension://<id>``. For an unpacked
    local extension that id is not knowable in advance, so we use an origin
    *regex* (allowed by the CORS spec for credentialed-less requests) rather than
    the unsafe ``allow_origins=["*"]``.
    """
    kwargs: dict[str, object] = {
        "allow_origins": settings.cors_origins_list,
        "allow_credentials": False,
        "allow_methods": ["*"],
        "allow_headers": ["*"],
        "expose_headers": ["X-Request-Id", "X-Process-Time-Ms"],
        "max_age": 600,
    }
    if settings.cors_allow_chrome_extensions:
        kwargs["allow_origin_regex"] = r"chrome-extension://.*"
    return kwargs


#: Hardening headers applied to every API response (U-SEC-04). CSP is added
#: separately because it must be relaxed for the dev Swagger docs.
_SECURITY_HEADERS = (
    (b"x-content-type-options", b"nosniff"),
    (b"x-frame-options", b"DENY"),
    (b"referrer-policy", b"no-referrer"),
    (b"permissions-policy", b"camera=(), microphone=(), geolocation=(), interest-cohort=()"),
    (b"cross-origin-opener-policy", b"same-origin"),
    (b"cross-origin-resource-policy", b"same-origin"),
)
#: API responses carry only JSON, so a lock-down CSP is safe; the dev docs paths
#: (/docs, /redoc, /openapi.json) are exempted because Swagger needs its own asset
#: sources to render.
_API_CSP = (
    b"content-security-policy",
    b"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
)
_DOC_PATHS = ("/docs", "/redoc")


class SecurityHeadersAndSizeMiddleware:
    """Central body-size cap (U-SEC-07) + hardening response headers (U-SEC-04).

    * Rejects any request whose ``Content-Length`` exceeds ``MAX_UPLOAD_MB`` with
      413 before it reaches a handler - one central guard instead of per-endpoint
      checks (it wraps ``/api/chat/transcribe`` and the ingest endpoints too).
    * Adds ``X-Content-Type-Options``, ``X-Frame-Options``, ``Referrer-Policy``,
      ``Permissions-Policy`` and a lock-down CSP to API responses.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        max_bytes = settings.max_upload_bytes
        content_length = headers.get("content-length")
        if max_bytes and content_length:
            try:
                if int(content_length) > max_bytes:
                    await self._reject(send, 413, "payload too large")
                    return
            except ValueError:
                pass  # a malformed length is harmless; the handler/stream bounds it

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start" and settings.security_headers_enabled:
                extra = list(_SECURITY_HEADERS)
                path = scope.get("path", "")
                if not any(path.startswith(prefix) for prefix in _DOC_PATHS) and "/openapi.json" not in path:
                    extra.append(_API_CSP)
                message = {**message, "headers": list(message.get("headers", [])) + extra}
            await send(message)

        await self.app(scope, receive, send_wrapper)

    @staticmethod
    async def _reject(send: Send, status: int, reason: str) -> None:
        body = f'{{"detail":"{reason}"}}'.encode()
        response_headers = [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode()),
        ]
        if settings.security_headers_enabled:
            response_headers.extend(_SECURITY_HEADERS)
        await send(
            {"type": "http.response.start", "status": status, "headers": response_headers}
        )
        await send({"type": "http.response.body", "body": body})


class HostOriginGuardMiddleware:
    """Reject requests whose Host (or http(s) Origin) is not local.

    DNS rebinding lets a page you visit resolve to 127.0.0.1 and POST here; the
    browser then sends ``Host: <evil-domain>``. CORS only guards JSON preflight,
    so a plain form POST can still reach a handler. A Host allowlist (plus an
    http(s) Origin check) is the cheap local-only defense. chrome-extension:// and
    file:// origins are exempt from the Origin check because the Host header still
    names this machine (localhost).
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
        # X-Forwarded-Host is set by reverse proxies (e.g. Vite dev proxy, nginx) and
        # names the original client host. Prefer it over the raw Host header so that
        # proxied requests (Host: api:8003) are still validated against the real
        # client host (localhost). A malicious site cannot forge X-Forwarded-Host to
        # bypass this: the browser's same-origin policy still forces Host to match
        # the origin, so DNS rebinding sends Host: <evil-domain> which is rejected.
        host = headers.get("x-forwarded-host", headers.get("host", "")).split(":", 1)[0].lower()
        origin = headers.get("origin", "")

        if host and host not in _ALLOWED_HOSTNAMES:
            await self._reject(send, "host not allowed")
            return

        if origin and origin.startswith(("http://", "https://")):
            oh = origin.split("://", 1)[1].split("/", 1)[0].split(":", 1)[0].lower()
            if oh not in _ALLOWED_HOSTNAMES:
                await self._reject(send, "origin not allowed")
                return

        await self.app(scope, receive, send)

    @staticmethod
    async def _reject(send: Send, reason: str) -> None:
        body = f'{{"detail":"{reason}"}}'.encode()
        await send(
            {
                "type": "http.response.start",
                "status": 403,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})
