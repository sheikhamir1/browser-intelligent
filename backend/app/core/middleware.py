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
