"""
``conversations`` + ``messages`` - chat history and per-thread settings.

Notes
-----
* ``groq_api_key`` from the original schema is **removed**: storing provider
  secrets per-row in the database is a needless risk for a local-first app, and
  a unified Gemini backend makes per-conversation credentials pointless.
* Model/decoding overrides stay (per-thread knobs are a real feature) but the
  whole override set lives in one JSONB column so adding a knob never needs a
  migration.
* ``sources`` is JSONB and stores a *snapshot* of each cited chunk (title, url,
  snippet, score). Historical answers must not change when the underlying
  document is edited or deleted, so we denormalise on purpose.
"""

from __future__ import annotations

import enum
import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.config import settings
from app.models.base import Base, TimestampMixin
from app.services.providers.llm import active_model_name


class ConversationStatus(str, enum.Enum):
    ACTIVE = "active"
    ARCHIVED = "archived"


class MessageRole(str, enum.Enum):
    SYSTEM = "system"
    USER = "user"
    ASSISTANT = "assistant"


class MessageStatus(str, enum.Enum):
    COMPLETE = "complete"
    STREAMING = "streaming"  # in flight; a crash leaves it visible but marked
    ERROR = "error"


# --------------------------------------------------------------------------- #
# conversations
# --------------------------------------------------------------------------- #


class Conversation(TimestampMixin, Base):
    """A chat thread with its own prompt/decoding/retrieval overrides."""

    __tablename__ = "conversations"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    title: Mapped[str] = mapped_column(String(512), nullable=False, default="New conversation")
    system_prompt: Mapped[str | None] = mapped_column(Text, nullable=True)

    # --- LLM overrides (NULL = use the server default) -----------------------
    model: Mapped[str | None] = mapped_column(
        String(128), nullable=True, default=active_model_name
    )
    temperature: Mapped[float | None] = mapped_column(Float, nullable=True)
    max_tokens: Mapped[int | None] = mapped_column(Integer, nullable=True)
    top_p: Mapped[float | None] = mapped_column(Float, nullable=True)

    #: Retrieval overrides, e.g. ``{"top_k": 8, "enable_reranking": true}``.
    retrieval_overrides: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb")
    )

    status: Mapped[str] = mapped_column(
        String(16), nullable=False, default=ConversationStatus.ACTIVE.value, index=True
    )
    pinned: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default=text("false"))

    # --- denormalised counters so the sidebar renders without N+1 queries ------
    message_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    last_message_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: First user question, cached for the sidebar label.
    preview: Mapped[str | None] = mapped_column(String(512), nullable=True)

    messages: Mapped[list[Message]] = relationship(
        back_populates="conversation",
        cascade="all, delete-orphan",
        passive_deletes=True,
        order_by="Message.created_at",
    )

    __table_args__ = (
        CheckConstraint("status IN ('active','archived')", name="status_valid"),
        CheckConstraint(
            "temperature IS NULL OR (temperature >= 0 AND temperature <= 2)", name="temperature_range"
        ),
        CheckConstraint("top_p IS NULL OR (top_p > 0 AND top_p <= 1)", name="top_p_range"),
        # Sidebar query: active threads, pinned first, then most recent activity.
        Index(
            "ix_conversations_status_pinned_last",
            "status",
            text("pinned DESC"),
            text("COALESCE(last_message_at, updated_at) DESC"),
        ),
    )

    def __repr__(self) -> str:
        return f"<Conversation id={self.id} title={self.title[:40]!r} messages={self.message_count}>"


# --------------------------------------------------------------------------- #
# messages
# --------------------------------------------------------------------------- #


class Message(Base):
    """A single turn. ``role`` decides which fields are meaningful."""

    __tablename__ = "messages"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    conversation_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("conversations.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, default=MessageStatus.COMPLETE.value, server_default=text("'complete'")
    )

    #: Cited sources, denormalised snapshot:
    #: ``[{"index":1,"document_id":..,"title":..,"url":..,"snippet":..,"score":..}]``
    sources: Mapped[list[dict[str, Any]]] = mapped_column(
        JSONB, nullable=False, default=list, server_default=text("'[]'::jsonb")
    )
    #: Retrieval bookkeeping for debugging/UX: standalone query, candidate count,
    #: fusion weights, per-stage timings.
    retrieval_meta: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb")
    )

    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    token_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    latency_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)

    # --- answer feedback (F-UX-08): up | down | wrong_citation --------------
    feedback: Mapped[str | None] = mapped_column(String(16), nullable=True)
    feedback_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    feedback_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=text("now()"), index=True
    )

    conversation: Mapped[Conversation] = relationship(back_populates="messages")

    __table_args__ = (
        CheckConstraint("role IN ('system','user','assistant')", name="role_valid"),
        CheckConstraint("status IN ('complete','streaming','error')", name="status_valid"),
        CheckConstraint(
            "feedback IS NULL OR feedback IN ('up','down','wrong_citation')", name="feedback_valid"
        ),
        # Rendering a thread: all messages, oldest first.
        Index("ix_messages_conversation_created", "conversation_id", "created_at"),
    )

    def __repr__(self) -> str:
        return f"<Message id={self.id} role={self.role} status={self.status} len={len(self.content)}>"
