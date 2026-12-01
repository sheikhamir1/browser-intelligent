"""
HTTP middleware: request id, latency log, per-request DB session context.

``RequestIdMiddleware`` is pure ASGI (not ``BaseHTTPMiddleware``) on purpose:
BaseHTTPMiddleware buffers streaming responses, which would break Server-Sent
Events used by ``/api/chat/stream``.
"""

from __future__ import annotations

import time
import uuid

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
        # proxied requests (Host: api:8001) are still validated against the real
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
