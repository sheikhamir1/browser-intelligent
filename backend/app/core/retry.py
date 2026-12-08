"""
Retry / backoff helpers shared by every outbound provider call.

Design notes
------------
* Retry only on *transient* conditions: 408/409/425/429/5xx, timeouts,
  connection errors. 400/401/403 mean a bad request or a bad key - retrying
  those just delays the error the user needs to see.
* A server-provided wait time (``Retry-After`` header or Google's
  ``error.details[].retryInfo.retryDelay`` / ``"retryDelay": "3.2s"``) wins over
  our own schedule.
* Exponential backoff with jitter avoids a thundering herd when a quota window
  resets.

The loop is written explicitly (rather than via ``tenacity`` decorators) because
the wait time has to be *derived from the exception* on each attempt.
"""

from __future__ import annotations

import asyncio
import random
import re
from collections.abc import Awaitable, Callable
from typing import Any, TypeVar

import httpx

from app.core.exceptions import ProviderError
from app.core.logging import get_logger, log_data

logger = get_logger(__name__)
T = TypeVar("T")

RETRYABLE_STATUS = frozenset({408, 409, 425, 429, 500, 502, 503, 504})
_RETRY_DELAY_RE = re.compile(r'"?retryDelay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)s', re.I)
#: Some clients (ollama's, for one) carry the status only inside the message text.
_STATUS_TEXT_RE = re.compile(r"status(?: code)?:?\s*(\d{3})", re.I)


class RetryableHTTPStatus(Exception):
    """Raised by :func:`raise_for_status` when the response should be retried."""

    def __init__(
        self, status_code: int, body: str = "", headers: dict[str, str] | None = None
    ) -> None:
        super().__init__(f"HTTP {status_code}")
        self.status_code = status_code
        self.body = body[:1000]
        # Lower-cased so callers can read ``retry-after`` regardless of casing.
        self.headers = {key.lower(): value for key, value in (headers or {}).items()}


async def raise_for_status(response: httpx.Response) -> httpx.Response:
    """``raise_for_status`` that classifies transient vs permanent failures."""
    if response.status_code < 400:
        return response
    if response.status_code in RETRYABLE_STATUS:
        raise RetryableHTTPStatus(response.status_code, response.text, dict(response.headers))
    response.raise_for_status()  # -> httpx.HTTPStatusError (not retried)
    return response


def _status_of(exc: BaseException) -> int | None:
    """Best-effort HTTP status for any provider exception shape (httpx, ollama, google)."""
    for candidate in (
        getattr(exc, "status_code", None),
        getattr(getattr(exc, "response", None), "status_code", None),
    ):
        if isinstance(candidate, int):
            return candidate
    match = _STATUS_TEXT_RE.search(str(exc))
    if match:
        return int(match.group(1))
    return None


def is_retryable(exc: BaseException) -> bool:
    """Should this exception be retried? Used as the single source of truth."""
    if isinstance(exc, RetryableHTTPStatus):
        return True
    if isinstance(exc, asyncio.TimeoutError):
        return True
    # A local daemon that is restarting (or an embedding model being loaded) drops
    # connections as plain OSError/ConnectionError - transient by nature, so worth
    # one or two retries before we tell the operator to go start it.
    if isinstance(exc, (ConnectionError, TimeoutError)):
        return True
    if isinstance(exc, httpx.TimeoutException | httpx.TransportError):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        return exc.response.status_code in RETRYABLE_STATUS
    # Providers that expose the status as an attribute (ollama.ResponseError) rather
    # than as an httpx response: read it instead of guessing from the wording.
    if _status_of(exc) in RETRYABLE_STATUS:
        return True
    # google-genai / langchain wrap provider errors in their own exception types
    # that move between versions, so match on the type name and message text
    # instead of importing a private class.
    name = type(exc).__name__.lower()
    if any(
        k in name
        for k in (
            "resourceexhausted",
            "transient",
            "unavailable",
            "timeout",
            "ratelimit",
            "serviceunavailable",
        )
    ):
        return True
    text = str(exc).lower()
    # Substrings observed in the wild (2026-09, Gemini/OpenAI-compatible APIs).
    # "resource exhausted" alone misses Google's actual phrasing
    # "Resource has been exhausted (e.g. check quota)", which is the single most
    # common embedding-batch failure and MUST be retried or a bulk import dies.
    return any(
        k in text
        for k in (
            "429",
            "503",
            "exhausted",
            "rate limit",
            "ratelimit",
            "please retry",
            "try again",
            "retry after",
            "backoff",
            "unavailable",
            "overloaded",
            "high demand",
            "deadline exceeded",
            "timed out",
            "timeout",
            "connection reset",
            "connection aborted",
            "connection refused",
            "failed to connect",
            "connection error",
            "temporarily blocked",
            "please check your quota",
        )
    )


def suggested_wait(exc: BaseException) -> float | None:
    """Return the server's requested delay in seconds, if it told us one."""
    raw: str | None = None
    if isinstance(exc, RetryableHTTPStatus):
        # Honour the standard HTTP ``Retry-After`` header first; only fall back to
        # a body-embedded delay (Google-style) when the header is absent. Without
        # this a site's 429 was retried ~1s later even when it asked for longer.
        raw = exc.headers.get("retry-after")
        if raw:
            try:
                return max(0.0, float(raw))
            except ValueError:
                return None
        match = _RETRY_DELAY_RE.search(exc.body or "")
        if match:
            return float(match.group(1))
        return None
    response: httpx.Response | None = getattr(exc, "response", None)
    if isinstance(response, httpx.Response):
        raw = response.headers.get("retry-after")
        if raw:
            try:
                return max(0.0, float(raw))
            except ValueError:
                return None
        match = _RETRY_DELAY_RE.search(response.text or "")
        if match:
            return float(match.group(1))
    # google-api-core / grpc-style exceptions sometimes carry .retry_delay
    delay = getattr(exc, "retry_delay", None)
    if isinstance(delay, (int, float)):
        return float(delay)
    # Google SDK errors often carry the delay only inside the message text
    # (e.g. '... "retryDelay": "32s" ...'); honor it when present.
    match = _RETRY_DELAY_RE.search(str(exc))
    if match:
        return float(match.group(1))
    return None


async def await_with_retry(
    factory: Callable[[], Awaitable[T]],
    *,
    attempts: int = 4,
    what: str = "provider call",
    base_delay: float = 1.0,
    max_delay: float = 30.0,
    max_suggested_wait_s: float | None = None,
) -> T:
    """
    Await ``factory()`` with bounded retries.

    ``factory`` is a zero-arg coroutine factory (not a coroutine) because an
    awaited coroutine cannot be re-run. Raises :class:`ProviderError` when all
    attempts are exhausted so callers get one consistent error type.

    ``max_suggested_wait_s``: when the server's own suggested wait exceeds
    this (daily-quota resets are measured in hours), stop retrying at once —
    sleeping through a 12h reset helps nobody and each attempt may itself
    count against quota.
    """
    attempts = max(1, int(attempts))
    last: BaseException | None = None
    used = 0

    for attempt in range(1, attempts + 1):
        used = attempt
        try:
            return await factory()
        except Exception as exc:  # noqa: BLE001 - classified below
            last = exc
            retryable = is_retryable(exc)
            if not retryable or attempt == attempts:
                break
            wait = suggested_wait(exc)
            if wait is not None and max_suggested_wait_s is not None and wait > max_suggested_wait_s:
                logger.warning(
                    f"{what} not retrying: server asked to wait {wait:.0f}s (above {max_suggested_wait_s:.0f}s budget)",
                    extra=log_data(attempt=attempt, retry_in_s=round(wait, 2), error=type(exc).__name__),
                )
                break
            if wait is None:
                # exponential backoff + up to 30% jitter
                wait = min(max_delay, base_delay * (2 ** (attempt - 1))) * random.uniform(0.85, 1.15)
            wait = min(max(wait, 0.0), max_delay)
            logger.warning(
                f"{what} failed (attempt {attempt}/{attempts}); retrying in {wait:.1f}s",
                extra=log_data(
                    attempt=attempt,
                    max_attempts=attempts,
                    retry_in_s=round(wait, 2),
                    error=type(exc).__name__,
                    message=str(exc)[:300],
                ),
            )
            await asyncio.sleep(wait)

    assert last is not None  # loop always runs at least once
    if isinstance(last, ProviderError):
        raise last
    # Say honestly whether we gave up early or ran out of attempts: "failed after
    # 4 attempts" for an invalid API key sends people looking at the network.
    if not is_retryable(last):
        raise ProviderError(f"{what} failed (not retryable): {last}") from last
    # Report the number of attempts actually made: an early stop (server asked for
    # a wait longer than our budget) is not "failed after N" where N never ran.
    raise ProviderError(f"{what} failed after {used} attempt(s): {last}") from last


def classify_provider_error(exc: Exception) -> dict[str, Any]:
    """
    Small helper for the routers: turn a provider exception into API details.

    The hints exist because the two provider arms fail for completely different
    reasons, and one generic "upstream error" message sends a local-model user to
    check a key they never configured. Statuses are matched on both the hosted
    (429/400/403) and the local (404 model missing, connection failure) shapes.
    """
    retryable = is_retryable(exc)
    status = _status_of(exc)
    text = str(exc).lower()
    hint = "temporary upstream failure - retry shortly" if retryable else "check GOOGLE_API_KEY / model name"
    if status == 429:
        hint = "quota exhausted - lower EMBEDDING_MAX_CONCURRENCY or wait for the window to reset"
    if status in (400, 403):
        hint = "model or API key rejected - verify GEMINI_LLM_MODEL / EMBEDDING_MODEL in .env"
    if status == 404 and "model" in text:
        hint = "the Ollama model is not installed there - run: ollama pull <model> (check OLLAMA_* settings)"
    if "failed to connect" in text or "connection refused" in text or "cannot reach ollama" in text:
        hint = (
            "the local model server is not reachable - start it (ollama serve) and confirm "
            "OLLAMA_BASE_URL, or switch the provider back to gemini/offline in Settings"
        )
    return {"retryable": retryable, "status_code": status, "hint": hint}
