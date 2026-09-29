"""
Structured logging.

Two output shapes, chosen by ``LOG_JSON``:

* JSON  - one object per line; ideal for ``docker logs``, Loki, CloudWatch.
* text  - compact, coloured, human readable; ideal for a terminal.

Every record carries the active ``request_id`` (see :mod:`app.core.middleware`)
so a single browser click can be traced across ingestion + retrieval + LLM logs.
"""

from __future__ import annotations

import json
import logging
import sys
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

#: Set by the request-id middleware for each request/task.
request_id_ctx: ContextVar[str | None] = ContextVar("request_id", default=None)

_RESERVED = frozenset(logging.LogRecord("", 0, "", 0, "", None, None).__dict__.keys()) | {"taskName"}

# Extra fields worth surfacing at the top level of each JSON line.
_ATTRIBUTE_KEYS = (
    "request_id",
    "document_id",
    "job_id",
    "conversation_id",
    "duration_ms",
    "method",
    "path",
    "status_code",
    "chunk_index",
    "attempt",
    "query",
    "model",
)

_COLORS = {
    "DEBUG": "\033[38;5;245m",
    "INFO": "\033[38;5;39m",
    "WARNING": "\033[38;5;214m",
    "ERROR": "\033[38;5;203m",
    "CRITICAL": "\033[1;97;41m",
}
_RESET = "\033[0m"
_DIM = "\033[2m"


def _redact(value: Any) -> Any:
    """Never let a secret reach stdout, even in debug logs."""
    if isinstance(value, str):
        lowered = value.lower()
        for marker in ("sk-", "gsk_", "aiza", "bearer "):
            if marker in lowered:
                return "<redacted-token>"
        return value
    if isinstance(value, dict):
        return {
            k: (
                "<redacted>"
                if any(s in k.lower() for s in ("api_key", "token", "password", "secret"))
                else _redact(v)
            )
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_redact(v) for v in value]
    return value


class JsonFormatter(logging.Formatter):
    """Render a LogRecord as a single JSON object."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        # Merge anything passed through ``logger.info(..., extra={...})``.
        extra = getattr(record, "extra_fields", None)
        if isinstance(extra, dict):
            payload.update(_redact(extra))
        for key in _ATTRIBUTE_KEYS:
            if key != "request_id" and hasattr(record, key):
                payload[key] = _redact(getattr(record, key))
        request_id = request_id_ctx.get() or getattr(record, "request_id", None)
        if request_id:
            payload["request_id"] = request_id
        if record.exc_info:
            payload["exception"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False, default=str)


class TextFormatter(logging.Formatter):
    """Pretty one-line format for local development."""

    def format(self, record: logging.LogRecord) -> str:
        colour = _COLORS.get(record.levelname, "")
        ts = datetime.fromtimestamp(record.created).strftime("%H:%M:%S")
        parts = [f"{_DIM}{ts}{_RESET}", f"{colour}{record.levelname:<7}{_RESET}"]
        request_id = request_id_ctx.get() or getattr(record, "request_id", None)
        if request_id:
            parts.append(f"{_DIM}[{str(request_id)[:8]}]{_RESET}")
        parts.append(f"{_DIM}{record.name.replace('app.', '')}:{_RESET} {record.getMessage()}")
        extra = getattr(record, "extra_fields", None)
        if isinstance(extra, dict) and extra:
            joined = " ".join(f"{k}={v}" for k, v in _redact(extra).items())
            parts.append(f"{_DIM}{joined}{_RESET}")
        if record.exc_info:
            parts.append("\n" + self.formatException(record.exc_info))
        return " ".join(parts)


def setup_logging(level: str = "INFO", json_logs: bool = True) -> None:
    """Configure the root logger exactly once (idempotent)."""
    root = logging.getLogger()
    for handler in list(root.handlers):
        root.removeHandler(handler)

    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter() if json_logs else TextFormatter())
    root.addHandler(handler)
    root.setLevel(getattr(logging, level.upper(), logging.INFO))

    # Third-party chattiness that adds noise but no insight.
    for noisy in ("httpx", "httpcore", "urllib3", "asyncio", "multipart"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    # Uvicorn ships its own formatters; drop them so our JSON wins.
    for uvicorn_logger in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        lg = logging.getLogger(uvicorn_logger)
        lg.handlers = []
        lg.propagate = True
    logging.getLogger(__name__).debug("logging configured (level=%s, json=%s)", level, json_logs)


def get_logger(name: str) -> logging.Logger:
    """Named logger with a tiny ``log_fields`` convenience attached."""
    return logging.getLogger(name)


def log_data(**fields: Any) -> dict[str, Any]:
    """Build the ``extra`` payload: ``logger.info("msg", extra=log_data(job_id=..))``.

    Using a single nested dict (instead of spreading keys onto the LogRecord)
    keeps the formatter simple and avoids clashing with reserved record attrs.
    """
    return {"extra_fields": fields}
