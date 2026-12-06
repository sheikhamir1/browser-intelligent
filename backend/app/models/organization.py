"""Library organisation (F-UX-03 collections, F-UX-04 saved views, F-UX-10 stars).

Collections are *labels* on a document, not a folder move: a saved page keeps
its tags/URL identity and can belong to several collections at once (copy),
or just one (move) — membership lives in ``document_collections``.
``documents.collection_id`` is kept as the primary/first collection pointer
for backward compatibility with older clients. Saved views store the Library
filter set as JSONB so applying one is just re-issuing the list query.
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import Boolean, ForeignKey, String, UniqueConstraint, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, TimestampMixin


class DocumentCollection(TimestampMixin, Base):
    """One document's membership in one collection (copy semantics, F-UX-03).

    Composite PK; deleting either side cascades the membership away. A
    document with no rows here is "unfiled".
    """

    __tablename__ = "document_collections"

    document_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("documents.id", ondelete="CASCADE"),
        primary_key=True,
    )
    collection_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("collections.id", ondelete="CASCADE"),
        primary_key=True,
    )

    def __repr__(self) -> str:  # debugging aid
        return f"<DocumentCollection doc={self.document_id} col={self.collection_id}>"


class Collection(TimestampMixin, Base):
    """A named folder-like bucket for documents (F-UX-03)."""

    __tablename__ = "collections"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    name: Mapped[str] = mapped_column(String(255), nullable=False, unique=True, index=True)
    color: Mapped[str | None] = mapped_column(String(32), nullable=True)

    __table_args__ = (UniqueConstraint("name", name="uq_collections_name"),)

    def __repr__(self) -> str:  # debugging aid
        return f"<Collection id={self.id} name={self.name!r}>"


class SavedView(TimestampMixin, Base):
    """A named Library filter set (F-UX-04): query/status/tags/sort/starred/collection."""

    __tablename__ = "saved_views"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    name: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    params: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb")
    )

    def __repr__(self) -> str:  # debugging aid
        return f"<SavedView id={self.id} name={self.name!r}>"


class NeverSaveRule(TimestampMixin, Base):
    """One do-not-save host pattern (F-SAFE-02), mirroring the extension list.

    ``pattern`` is a normalized host pattern: ``example.com`` or
    ``*.example.com`` (wildcard also matches the bare host). Enforced server
    side in ``pipeline.prepare_document`` so web saves, bulk saves and the
    extension are all covered by the same list.
    """

    __tablename__ = "never_save_rules"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    pattern: Mapped[str] = mapped_column(String(255), nullable=False, unique=True, index=True)

    def __repr__(self) -> str:  # debugging aid
        return f"<NeverSaveRule pattern={self.pattern!r}>"


class WebhookSubscription(TimestampMixin, Base):
    """One outbound webhook (F-DEV-07): POST ``url`` when any of ``events`` fires.

    ``events`` is a JSONB list of event names (see services.webhooks.EVENT_TYPES).
    ``secret`` (optional) signs each delivery with HMAC-SHA256 in the
    ``X-BI-Signature`` header so receivers can verify authenticity.
    """

    __tablename__ = "webhook_subscriptions"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    url: Mapped[str] = mapped_column(String(2048), nullable=False)
    events: Mapped[list] = mapped_column(
        JSONB, nullable=False, default=list, server_default=text("'[]'::jsonb")
    )
    secret: Mapped[str | None] = mapped_column(String(255), nullable=True)
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default=text("true")
    )

    def __repr__(self) -> str:  # debugging aid
        return f"<WebhookSubscription id={self.id} url={self.url!r} events={self.events!r}>"
