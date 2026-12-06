"""Conversation/message schemas (``/api/conversations*``)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import Field, field_validator

from app.schemas.chat import SourceDocument
from app.schemas.common import ApiModel, ResponseModel


class ConversationCreate(ApiModel):
    title: str | None = Field(default=None, max_length=512)
    system_prompt: str | None = Field(default=None, max_length=8000)
    model: str | None = Field(default=None, max_length=128)
    temperature: float | None = Field(default=None, ge=0.0, le=2.0)
    max_tokens: int | None = Field(default=None, ge=64, le=32000)
    top_p: float | None = Field(default=None, gt=0.0, le=1.0)
    retrieval_overrides: dict[str, Any] | None = None


class ConversationUpdate(ApiModel):
    """PATCH semantics: ``None`` means "leave unchanged"."""

    title: str | None = Field(default=None, max_length=512)
    system_prompt: str | None = Field(default=None, max_length=8000)
    model: str | None = Field(default=None, max_length=128)
    temperature: float | None = Field(default=None, ge=0.0, le=2.0)
    max_tokens: int | None = Field(default=None, ge=64, le=32000)
    top_p: float | None = Field(default=None, gt=0.0, le=1.0)
    status: Literal["active", "archived"] | None = None
    pinned: bool | None = None
    #: Merged with the stored dict (never replaced implicitly).
    retrieval_overrides: dict[str, Any] | None = None

    @field_validator("retrieval_overrides")
    @classmethod
    def _known_keys(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        if value is None:
            return None
        allowed = {
            "top_k",
            "candidate_k",
            "enable_hybrid_search",
            "enable_reranking",
            "min_similarity",
            "max_chunks_per_document",
            "document_ids",
            "chunk_ids",
        }
        unknown = set(value) - allowed
        if unknown:
            raise ValueError(f"unknown retrieval override(s): {', '.join(sorted(unknown))}")
        return value


class ConversationResponse(ResponseModel):
    id: uuid.UUID
    title: str
    preview: str | None = None
    status: Literal["active", "archived"] = "active"
    pinned: bool = False
    model: str | None = None
    temperature: float | None = None
    max_tokens: int | None = None
    top_p: float | None = None
    system_prompt: str | None = None
    retrieval_overrides: dict[str, Any] = Field(default_factory=dict)
    message_count: int = 0
    last_message_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None


class ConversationListResponse(ResponseModel):
    items: list[ConversationResponse] = Field(default_factory=list)
    total: int = 0
    limit: int = 50
    offset: int = 0


class MessageResponse(ResponseModel):
    id: uuid.UUID
    conversation_id: uuid.UUID
    role: Literal["system", "user", "assistant"]
    content: str
    status: Literal["complete", "streaming", "error"] = "complete"
    model: str | None = None
    created_at: datetime | None = None
    latency_ms: int | None = None
    token_count: int = 0
    sources: list[SourceDocument] = Field(default_factory=list)
    #: Retrieval diagnostics (effective query, scores, timings) - powers the
    #: "why this answer?" disclosure in the UI.
    retrieval_meta: dict[str, Any] = Field(default_factory=dict)
    error_message: str | None = None
    #: F-UX-08 answer feedback: "up" | "down" | "wrong_citation" | null.
    feedback: str | None = None
    feedback_note: str | None = None
    feedback_at: datetime | None = None


class MessageListResponse(ResponseModel):
    items: list[MessageResponse] = Field(default_factory=list)
    conversation: ConversationResponse | None = None
    count: int = 0


class MessageFeedbackRequest(ApiModel):
    """Answer feedback (F-UX-08): thumbs up/down plus "wrong citation".

    Accepts the friendly string values (``"up"``/``"down"``/``"wrong_citation"``,
    ``null`` to clear); the legacy integer ratings (``1``/``-1``/``0``) are
    normalised to the same values so older callers keep working.
    """

    rating: Literal["up", "down", "wrong_citation"] | int | None = None
    note: str | None = Field(default=None, max_length=2000)

    @field_validator("rating", mode="before")
    @classmethod
    def _normalise_rating(cls, value: Any) -> Any:
        if value is None or isinstance(value, str):
            return value
        return {1: "up", -1: "down", 0: None}.get(value, value)
