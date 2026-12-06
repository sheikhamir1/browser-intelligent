"""Outbound webhooks (F-DEV-07): notify your own scripts when library events happen.

Delivery contract:
* ``POST <url>`` with JSON ``{"event", "occurred_at", "data"}``.
* Headers: ``Content-Type: application/json``, ``X-BI-Event: <event>`` and,
  when the subscription has a secret, ``X-BI-Signature: sha256=<hex hmac>``
  over the exact request body — receivers verify before trusting it.
* Fire-and-forget from daemon threads with bounded retries (0s, 2s, 6s gaps,
  5s timeout each). Failures are logged, never raised into the request path.
* Payloads carry ids, titles, URLs and counts only — never document bodies.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import threading
import time
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import select

from app.core.logging import get_logger, log_data
from app.models import WebhookSubscription

logger = get_logger(__name__)

EVENT_TYPES = ("document.saved", "embedding.completed", "embedding.failed", "document.deleted")
TEST_EVENT = "webhook.test"

_TIMEOUT_SECONDS = 5.0
_RETRY_DELAYS = (0.0, 2.0, 6.0)


def validate_url(url: str) -> str:
    value = str(url or "").strip()
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("Webhook URL must start with http:// or https:// (e.g. http://localhost:9999/hook)")
    return value


def validate_events(events: list[str]) -> list[str]:
    cleaned = [str(e).strip() for e in events or [] if str(e).strip()]
    unknown = [e for e in cleaned if e not in EVENT_TYPES]
    if unknown:
        raise ValueError(f"Unknown event(s): {', '.join(unknown)} (expected one of {', '.join(EVENT_TYPES)})")
    # Stable order, de-duplicated.
    return [event for event in EVENT_TYPES if event in cleaned]


def generate_secret() -> str:
    return secrets.token_hex(16)


def sign(secret: str | None, body: bytes) -> str | None:
    if not secret:
        return None
    return "sha256=" + hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()


def build_payload(event: str, data: dict[str, Any]) -> bytes:
    payload = {"event": event, "occurred_at": datetime.now(UTC).isoformat(), "data": data}
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def deliver_once(url: str, body: bytes, *, event: str, secret: str | None) -> dict[str, Any]:
    """One synchronous delivery attempt. Returns {ok, status|error} — never raises."""
    headers = {"Content-Type": "application/json", "X-BI-Event": event}
    signature = sign(secret, body)
    if signature:
        headers["X-BI-Signature"] = signature
    try:
        with httpx.Client(timeout=_TIMEOUT_SECONDS) as client:
            response = client.post(url, content=body, headers=headers)
        ok = 200 <= response.status_code < 300
        return {"ok": ok, "status": response.status_code, "error": None if ok else f"HTTP {response.status_code}"}
    except Exception as exc:  # noqa: BLE001 - reported to the caller, never raised
        return {"ok": False, "status": None, "error": str(exc)[:240]}


def _deliver_with_retries(url: str, body: bytes, *, event: str, secret: str | None) -> None:
    result: dict[str, Any] = {"ok": False, "error": "not attempted"}
    for attempt, delay in enumerate(_RETRY_DELAYS):
        if delay:
            time.sleep(delay)
        result = deliver_once(url, body, event=event, secret=secret)
        if result["ok"]:
            logger.info(
                "webhook delivered",
                extra=log_data(event=event, url=url, attempt=attempt + 1),
            )
            return
    logger.warning(
        "webhook delivery failed after retries",
        extra=log_data(event=event, url=url, error=str(result.get("error"))[:240]),
    )


def fire_event(event: str, data: dict[str, Any]) -> int:
    """Deliver ``event`` to every enabled subscription subscribed to it.

    Called synchronously from request/job code, so it only reads the
    subscriptions and spawns daemon delivery threads — it never performs
    network I/O itself. Returns how many subscriptions matched.
    """
    if event not in EVENT_TYPES:
        return 0
    from app.db.database import session_scope

    try:
        with session_scope() as session:
            rows = list(
                session.scalars(
                    select(WebhookSubscription).where(WebhookSubscription.enabled.is_(True))
                ).all()
            )
            subs = [
                (row.url, row.secret)
                for row in rows
                if event in (row.events or [])
            ]
    except Exception as exc:  # noqa: BLE001 - webhooks must never break the caller
        logger.warning("webhook lookup failed", extra=log_data(event=event, error=str(exc)[:200]))
        return 0
    if not subs:
        return 0
    body = build_payload(event, data)
    for url, secret in subs:
        threading.Thread(
            target=_deliver_with_retries,
            args=(url, body),
            kwargs={"event": event, "secret": secret},
            daemon=True,
            name=f"webhook-{event}",
        ).start()
    return len(subs)


def deliver_test(url: str, secret: str | None) -> dict[str, Any]:
    """Synchronous single-attempt test delivery for the Settings UI."""
    body = build_payload(
        TEST_EVENT,
        {"message": "This is a test delivery from Browser Intelligence webhooks."},
    )
    result = deliver_once(url, body, event=TEST_EVENT, secret=secret)
    return {**result, "event": TEST_EVENT, "signed": bool(secret)}
