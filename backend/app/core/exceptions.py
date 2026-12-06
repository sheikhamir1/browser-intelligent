"""
Domain exceptions + FastAPI error mapping.

Routers raise *domain* errors; the app-level handlers below translate them into
a single, predictable JSON envelope so the frontend can show useful messages:

    {"error": {"code": "provider_unavailable", "message": "...", "request_id": "..."}}
"""

from __future__ import annotations

import re

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.core.logging import get_logger, log_data, request_id_ctx

logger = get_logger(__name__)


class AppError(Exception):
    """Base class for every expected, client-visible failure."""

    status_code: int = status.HTTP_400_BAD_REQUEST
    code: str = "bad_request"

    def __init__(self, message: str, *, details: dict | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.details = details or {}


class NotFoundError(AppError):
    status_code = status.HTTP_404_NOT_FOUND
    code = "not_found"


class ConflictError(AppError):
    status_code = status.HTTP_409_CONFLICT
    code = "conflict"


class ValidationError(AppError):
    status_code = 422
    code = "validation_error"


class RateLimitedError(AppError):
    status_code = status.HTTP_429_TOO_MANY_REQUESTS
    code = "rate_limited"


class ProviderError(AppError):
    """An upstream model provider (Gemini) failed after all retries."""

    status_code = status.HTTP_502_BAD_GATEWAY
    code = "provider_error"


class ConfigurationError(AppError):
    status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    code = "configuration_error"


def provider_failure(exc: BaseException) -> tuple[int, str, str] | None:
    """
    Classify a raw provider-SDK failure (Gemini 429/503, langchain wrappers)
    into ``(http_status, code, client_message)``, or None when it isn't one.

    Without this, quota exhaustion surfaced as an opaque 500
    "Internal server error" — the user just saw "retry" with no idea the
    provider was rate-limiting them (observed live 2026-12-06).
    """
    status_value = None
    for candidate in (getattr(exc, "code", None), getattr(exc, "status_code", None)):
        if isinstance(candidate, int):
            status_value = candidate
            break
    text = str(exc)
    lowered = text.lower()
    if status_value == 429 or "429" in text or "resource_exhausted" in lowered or "quota" in lowered:
        message = (
            "AI provider rate limit reached (quota exhausted). Wait a minute and try again — "
            "or switch the chat model in Settings."
        )
        # Google spells the daily-quota wait out ("Please retry in 12h20m12.3s") —
        # surface it so "wait a minute" doesn't mislead when it's really hours.
        retry_in = re.search(r"retry in\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)", text, re.I)
        if retry_in and retry_in.group(1):
            cleaned = re.sub(r"(\d+)(\.\d+)?s$", r"\1s", retry_in.group(1))
            message += f" Google's estimate: retry in ~{cleaned}."
        return (status.HTTP_429_TOO_MANY_REQUESTS, "rate_limited", message)
    if status_value == 503 or "503" in text or "unavailable" in lowered or "high demand" in lowered:
        return (
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "provider_unavailable",
            "AI provider is temporarily busy (503). Please try again in a moment.",
        )
    if status_value is not None and status_value >= 400:
        return (
            status.HTTP_502_BAD_GATEWAY,
            "provider_error",
            f"AI provider failed ({status_value}): {text[:200]}",
        )
    return None


def friendly_provider_message(exc: BaseException) -> str | None:
    """The client-facing message for a provider failure, or None if not one."""
    classified = provider_failure(exc)
    return classified[2] if classified else None


def error_body(code: str, message: str, **details: object) -> dict[str, dict]:
    body = {"code": code, "message": message}
    request_id = request_id_ctx.get()
    if request_id:
        body["request_id"] = request_id
    if details:
        body["details"] = details
    return {"error": body}


def register_exception_handlers(app: FastAPI) -> None:
    """Attach handlers so *every* response uses the same error envelope."""

    @app.exception_handler(AppError)
    async def _app_error(_: Request, exc: AppError) -> JSONResponse:
        # ProviderError after retries: if the root cause was quota/busy, say so
        # honestly instead of a generic 502 (the wrapped message carries it).
        if exc.code == "provider_error":
            classified = provider_failure(exc)
            if classified:
                http_status, code, message = classified
                logger.warning("provider failure mapped", extra=log_data(code=code, message=message))
                return JSONResponse(status_code=http_status, content=error_body(code, message))
        logger.warning("domain error", extra=log_data(code=exc.code, message=exc.message))
        return JSONResponse(
            status_code=exc.status_code,
            content=error_body(exc.code, exc.message, **exc.details),
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        # Preserves FastAPI's HTTPException semantics (404, 405, auth, ...)
        # while keeping the envelope shape identical.
        detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
        return JSONResponse(
            status_code=exc.status_code,
            content=error_body(f"http_{exc.status_code}", detail),
            headers=getattr(exc, "headers", None),
        )

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [
            {
                "field": ".".join(str(p) for p in err.get("loc", [])[1:]) or "body",
                "message": err.get("msg", "invalid value"),
                "type": err.get("type", "value_error"),
            }
            for err in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content=error_body(
                "validation_error",
                "Request payload failed validation.",
                errors=errors,
            ),
        )

    @app.exception_handler(Exception)
    async def _unhandled(_: Request, exc: Exception) -> JSONResponse:
        classified = provider_failure(exc)
        if classified:
            http_status, code, message = classified
            logger.warning(
                "provider failure mapped (raw SDK error)",
                extra=log_data(code=code, error=type(exc).__name__),
            )
            return JSONResponse(status_code=http_status, content=error_body(code, message))
        logger.exception("unhandled server error", extra=log_data(error=repr(exc)))
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content=error_body("internal_error", "Internal server error. Check backend logs."),
        )
