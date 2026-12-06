"""``audit_events`` - durable record of destructive/corpus actions (U-OPS-02).

The app already logs actions to ``logs/app.log`` (ephemeral, rotating); this
table is the queryable twin the Status page renders: deletes (soft/permanent),
restores, re-indexes, imports, and delete-all, each with its target and a
small detail payload. Written in the same transaction as the action itself,
so the feed can never claim an action that did not commit.
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import String, Text, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class AuditEvent(TimestampMixin, Base):
    """One recorded corpus action (newest first in the feed)."""

    __tablename__ = "audit_events"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    #: Dotted action name, e.g. ``document.soft_delete`` / ``corpus.reindex``.
    action: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    #: ``document`` | ``corpus``.
    target_type: Mapped[str] = mapped_column(String(32), nullable=False, default="document")
    #: Document id as text, or ``"corpus"`` for whole-corpus actions.
    target_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    #: Small structured context (title, count, permanent flag...). Never secrets.
    detail: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb")
    )
