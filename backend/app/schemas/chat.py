"""Chat + retrieval schemas (``/api/chat*``, ``/api/search*``)."""

from __future__ import annotations

import uuid
from typing import Any, Literal

from pydantic import Field, model_validator

from app.schemas.common import ApiModel, ResponseModel


class RetrievalOverrides(ApiModel):
    """
    Per-request retrieval knobs.

    Every field is optional and, inside a conversation, merges over the stored
    conversation overrides - so the UI can send just the one control a user
    toggled without resetting the others.
    """

    top_k: int | None = Field(default=None, ge=1, le=50, description="Passages handed to the model")
    candidate_k: int | None = Field(
        default=None, ge=5, le=200, description="Candidates per search arm before fusion"
    )
    hybrid: bool | None = Field(default=None, description="Combine pgvector + Postgres full-text (RRF)")
    rerank: bool | None = Field(default=None, description="Extra LLM listwise rerank pass")
    min_similarity: float | None = Field(default=None, ge=0.0, le=1.0)
    max_chunks_per_document: int | None = Field(default=None, ge=1, le=10)
    rewrite_query: bool | None = Field(default=None, description="Rewrite follow-ups into standalone queries")
    hyde: bool | None = Field(
        default=None, description="Embed a hypothetical answer passage instead of the question (HyDE)"
    )
    adaptive_routing: bool | None = Field(
        default=None,
        description="Let the model decide whether to retrieve, answer directly, or ask for clarification",
    )


class TranscribeResponse(ResponseModel):
    """Transcribed mic audio, ready to drop into the composer."""

    text: str = Field(default="", description="Transcribed speech (may be empty for silence)")
    language: str | None = Field(default=None, description="Detected language, when the provider reports it")
    model: str | None = Field(default=None, description="The transcription model that produced the text")


class ChatRequest(ApiModel):
    """One question, optionally inside a conversation."""

    message: str = Field(min_length=1, max_length=8000, description="The question to answer")
    conversation_id: uuid.UUID | None = Field(
        default=None, description="Thread to append to; omitted = stateless one-shot question"
    )
    document_ids: list[uuid.UUID] | None = Field(
        default=None, max_length=200, description="Restrict retrieval to these documents"
    )
    #: Collection scope: restrict retrieval to the documents filed into these
    #: collections (the Library's filing target, one level above documents).
    #: Intersected with ``document_ids`` when both are sent; ``chunk_ids`` still
    #: wins over both, because picking exact passages is the most specific scope.
    collection_ids: list[uuid.UUID] | None = Field(
        default=None, max_length=200, description="Restrict retrieval to these collections"
    )
    #: Exact passages the user picked in the retrieval lab. When present these are
    #: the *whole* context: ranking, the similarity floor and reranking are skipped,
    #: so the model sees only what was selected (and in that order). More specific
    #: than ``document_ids``; the UI sends one or the other.
    chunk_ids: list[uuid.UUID] | None = Field(
        default=None, max_length=50, description="Use exactly these chunks as context (skips ranking)"
    )
    retrieval: RetrievalOverrides | None = None
    #: Override the answering LLM for this request (any model the configured
    #: provider accepts). Omitted = the server's configured model, which is what
    #: the Settings page shows as current. This is the knob the model picker
    #: sends, so switching models needs no backend restart and no env edit.
    model: str | None = Field(default=None, max_length=200, description="Override the answering model for this request")
    #: Override the *chat provider* for this request: ``gemini`` | ``ollama`` |
    #: ``offline`` (aliases like ``google``/``local`` accepted). Omitted/``auto``/
    #: unknown = the server's configured arm. Paired with ``model`` this is the
    #: one-click "answer this with the other engine" switch: if Gemini is down the
    #: UI selects Ollama here (and vice-versa) without touching the process default
    #: shown in Settings. It never changes embeddings, so the vector space is safe.
    provider: str | None = Field(
        default=None,
        max_length=20,
        description="Override the answering provider for this request (gemini|ollama|offline); omitted = server default",
    )
    include_sources: bool = True
    include_debug: bool = Field(default=False, description="Add per-stage retrieval scores to the response")

    @model_validator(mode="after")
    def _not_blank(self) -> ChatRequest:
        if not self.message.strip():
            raise ValueError("message must not be blank")
        return self


class SourceDocument(ResponseModel):
    """A cited passage - enough to verify and to jump back to the page."""

    citation: int
    document_id: uuid.UUID
    chunk_id: uuid.UUID | None = None
    chunk_index: int = 0
    title: str
    url: str
    heading_path: str | None = None
    snippet: str = ""
    similarity: float = 0.0
    keyword_score: float = 0.0
    fused_score: float = 0.0
    matched_by: list[str] = Field(default_factory=list)
    rerank_score: float | None = None


class ChatResponse(ResponseModel):
    answer: str
    sources: list[SourceDocument] = Field(default_factory=list)
    conversation_id: uuid.UUID | None = None
    user_message_id: uuid.UUID | None = None
    assistant_message_id: uuid.UUID | None = None
    model: str | None = None
    latency_ms: float = 0.0
    rewritten_query: str | None = Field(default=None, description="Standalone query used for retrieval")
    suggestions: list[str] = Field(default_factory=list, description="Follow-up questions to suggest")
    retrieval: dict[str, Any] = Field(default_factory=dict)
    #: False when the corpus had nothing relevant (answer is the canned message).
    grounded: bool = True


class StreamEvent(ResponseModel):
    """
    One SSE ``data:`` payload. Discriminated by ``type``.

    Emitted order: ``status`` -> ``sources`` -> ``meta`` -> ``token``* ->
    ``normalized`` -> ``done`` (or ``error`` at any point).
    """

    type: Literal["status", "sources", "meta", "token", "normalized", "done", "error", "heartbeat"]
    content: str | None = None
    message: str | None = None
    stage: str | None = None
    sources: list[SourceDocument] | None = None
    conversation_id: uuid.UUID | None = None
    user_message_id: uuid.UUID | None = None
    assistant_message_id: uuid.UUID | None = None
    model: str | None = None
    latency_ms: float | None = None
    token_estimate: float | None = None
    rewritten: bool | None = None
    rewritten_query: str | None = None
    effective_query: str | None = None
    strategy: str | None = None
    debug: dict[str, Any] | None = None
    answer: str | None = None
    code: str | None = None
    error: str | None = None
