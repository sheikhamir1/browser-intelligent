"""Webhook subscription endpoints (F-DEV-07).

CRUD for outbound subscriptions plus a synchronous test delivery so the
Settings UI can prove a receiver works before relying on it. Deliveries
themselves are handled by ``app.services.webhooks``.
"""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Response, status
from pydantic import Field
from sqlalchemy import select

from app.api.deps import SessionDep
from app.core.exceptions import NotFoundError, ValidationError
from app.models import WebhookSubscription
from app.schemas.common import ApiModel
from app.services import webhooks as webhook_service

router = APIRouter(tags=["webhooks"])


class WebhookCreate(ApiModel):
    url: str = Field(min_length=1, max_length=2048)
    events: list[str] = Field(default_factory=list, max_length=20)
    secret: str | None = Field(default=None, max_length=255)


class WebhookUpdate(ApiModel):
    url: str | None = Field(default=None, max_length=2048)
    events: list[str] | None = Field(default=None, max_length=20)
    secret: str | None = Field(default=None, max_length=255)
    enabled: bool | None = None


def _payload(row: WebhookSubscription) -> dict[str, Any]:
    return {
        "id": row.id,
        "url": row.url,
        "events": row.events or [],
        "secret": row.secret,
        "enabled": bool(row.enabled),
        "created_at": row.created_at,
    }


def _validated(*, url: str, events: list[str]) -> tuple[str, list[str]]:
    try:
        return webhook_service.validate_url(url), webhook_service.validate_events(events)
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc


@router.get("/webhooks", summary="List webhook subscriptions")
def list_webhooks(session: SessionDep) -> dict[str, Any]:
    rows = list(
        session.scalars(select(WebhookSubscription).order_by(WebhookSubscription.created_at.asc())).all()
    )
    return {"items": [_payload(r) for r in rows], "count": len(rows), "event_types": list(webhook_service.EVENT_TYPES)}


@router.post("/webhooks", status_code=status.HTTP_201_CREATED, summary="Create a webhook subscription")
def create_webhook(payload: WebhookCreate, session: SessionDep) -> dict[str, Any]:
    url, events = _validated(url=payload.url, events=payload.events)
    if not events:
        raise ValidationError(f"Pick at least one event: {', '.join(webhook_service.EVENT_TYPES)}")
    row = WebhookSubscription(
        url=url,
        events=events,
        secret=(payload.secret or "").strip() or webhook_service.generate_secret(),
        enabled=True,
    )
    session.add(row)
    session.flush()
    session.commit()
    session.refresh(row)
    return _payload(row)


@router.patch("/webhooks/{subscription_id}", summary="Update a webhook subscription")
def update_webhook(subscription_id: uuid.UUID, payload: WebhookUpdate, session: SessionDep) -> dict[str, Any]:
    row = session.get(WebhookSubscription, subscription_id)
    if row is None:
        raise NotFoundError(f"Webhook subscription {subscription_id} not found")
    if payload.url is not None:
        row.url, _ = _validated(url=payload.url, events=row.events or [])
    if payload.events is not None:
        _, events = _validated(url=row.url, events=payload.events)
        if not events:
            raise ValidationError(f"Pick at least one event: {', '.join(webhook_service.EVENT_TYPES)}")
        row.events = events
    if "secret" in payload.model_fields_set:
        row.secret = (payload.secret or "").strip() or None
    if payload.enabled is not None:
        row.enabled = payload.enabled
    session.commit()
    session.refresh(row)
    return _payload(row)


@router.delete(
    "/webhooks/{subscription_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a webhook subscription",
)
def delete_webhook(subscription_id: uuid.UUID, session: SessionDep, response: Response) -> None:
    row = session.get(WebhookSubscription, subscription_id)
    if row is None:
        raise NotFoundError(f"Webhook subscription {subscription_id} not found")
    session.delete(row)
    session.commit()
    response.status_code = status.HTTP_204_NO_CONTENT


@router.post("/webhooks/{subscription_id}/test", summary="Send a sync test delivery to this subscription")
def test_webhook(subscription_id: uuid.UUID, session: SessionDep) -> dict[str, Any]:
    row = session.get(WebhookSubscription, subscription_id)
    if row is None:
        raise NotFoundError(f"Webhook subscription {subscription_id} not found")
    return webhook_service.deliver_test(row.url, row.secret)
