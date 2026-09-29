"""
RAG orchestration - the single place where retrieval, prompting, generation and
persistence meet.

Two public entry points share one implementation:

* :func:`answer_query`  - returns the finished answer (``POST /api/chat``).
* :func:`stream_query`  - yields typed events (``POST /api/chat/stream``), which
  the SSE router forwards verbatim.

Pipeline (per question):

1. load conversation + token-budgeted history window (older turns are summarised)
2. persist the user turn (so a crash never loses what was asked)
3. condense a follow-up into a standalone query (history-aware retrieval)
4. hybrid retrieve -> fuse -> optional rerank -> diversify
5. build a budgeted, numbered context block
6. generate with LangChain (Gemini), streaming or not
7. normalise citations, persist the assistant turn with its sources + debug meta
8. refine the thread title and propose follow-ups (best effort, never fatal)

Failure policy: steps 3, 7's title/suggestions are *quality extras* and never fail
the request; steps 1, 4, 6 are required and surface as domain errors.
"""

from __future__ import annotations

import time
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass, field
from typing import Any

from app.core.config import settings
from app.core.exceptions import NotFoundError
from app.core.logging import get_logger, log_data
from app.db.database import db_call
from app.models import MessageRole, MessageStatus
from app.services import conversations as conversation_repo
from app.services.providers.llm import active_model_name, supports_extras
from app.services.rag import chains
from app.services.rag.prompts import DEFAULT_SYSTEM_PROMPT
from app.services.retrieval.retriever import RetrievalOutcome, build_context, retrieve

logger = get_logger(__name__)


@dataclass
class ChatAnswer:
    """Everything one question produces."""

    answer: str
    sources: list[dict[str, Any]] = field(default_factory=list)
    retrieval: dict[str, Any] = field(default_factory=dict)
    suggestions: list[str] = field(default_factory=list)
    user_message_id: str | None = None
    assistant_message_id: str | None = None
    conversation_id: str | None = None
    model: str | None = None
    latency_ms: float = 0.0
    rewritten_query: str | None = None
    complete: bool = True


@dataclass
class _RunContext:
    """Mutable state threaded through both the streaming and non-streaming path."""

    question: str
    conversation: Any | None = None
    history: Any | None = None
    overrides: dict[str, Any] = field(default_factory=dict)
    outcome: RetrievalOutcome | None = None
    user_message_id: str | None = None
    assistant_message_id: str | None = None
    started: float = field(default_factory=time.perf_counter)
    answer_parts: list[str] = field(default_factory=list)

    @property
    def latency_ms(self) -> float:
        return (time.perf_counter() - self.started) * 1000

    def model_for_run(self) -> dict[str, Any]:
        """Per-conversation decoding overrides, filtered to valid keys/values."""
        conversation = self.conversation
        kwargs: dict[str, Any] = {}
        if conversation is None:
            return kwargs
        if conversation.model:
            kwargs["model"] = conversation.model
        if conversation.temperature is not None:
            kwargs["temperature"] = float(conversation.temperature)
        if conversation.max_tokens:
            kwargs["max_tokens"] = int(conversation.max_tokens)
        if conversation.top_p:
            kwargs["top_p"] = float(conversation.top_p)
        return kwargs


# --------------------------------------------------------------------------- #
# public API
# --------------------------------------------------------------------------- #


async def answer_query(
    question: str,
    *,
    conversation_id: str | None = None,
    document_ids: Sequence[str] | None = None,
    retrieval_overrides: dict[str, Any] | None = None,
    persist: bool = True,
    want_suggestions: bool = True,
) -> ChatAnswer:
    """Answer one question, optionally as a turn in a conversation."""
    ctx = await _prepare(question, conversation_id, document_ids, retrieval_overrides, persist)
    context_text = build_context(ctx.outcome.hits) if ctx.outcome else ""

    answer, _ = await chains.answer_question(
        question=ctx.question,
        context=context_text,
        system_prompt=(ctx.conversation.system_prompt if ctx.conversation else None) or DEFAULT_SYSTEM_PROMPT,
        history=ctx.history.messages if ctx.history else None,
        source_count=len(ctx.outcome.hits) if ctx.outcome else 0,
        model_settings=ctx.model_for_run(),
    )
    answer = chains.normalise_citations(answer, len(ctx.outcome.hits) if ctx.outcome else 0)

    if persist:
        ctx.assistant_message_id = await _persist_assistant(ctx, answer, error=None)

    suggestions: list[str] = []
    # Suggestions cost one extra generation, so only the keyless extractive model
    # (which cannot follow the instruction shape) opts out - a local Ollama model is
    # a real instruct model and keeps the feature.
    if want_suggestions and ctx.outcome and ctx.outcome.found and supports_extras():
        suggestions = await chains.suggest_followups(ctx.question, answer, ctx.outcome.sources())

    return ChatAnswer(
        answer=answer,
        sources=ctx.outcome.sources() if ctx.outcome else [],
        retrieval=ctx.outcome.debug_payload() if ctx.outcome else {},
        suggestions=suggestions,
        user_message_id=ctx.user_message_id,
        assistant_message_id=ctx.assistant_message_id,
        conversation_id=str(ctx.conversation.id) if ctx.conversation else None,
        model=ctx.model_for_run().get("model", active_model_name()),
        latency_ms=round(ctx.latency_ms, 1),
        rewritten_query=ctx.outcome.effective_query if (ctx.outcome and ctx.outcome.rewritten) else None,
    )


async def stream_query(
    question: str,
    *,
    conversation_id: str | None = None,
    document_ids: Sequence[str] | None = None,
    retrieval_overrides: dict[str, Any] | None = None,
    persist: bool = True,
) -> AsyncIterator[dict[str, Any]]:
    """
    Yield SSE-ready event dicts: ``status``/``sources``/``token``/``done``/``error``.

    The consumer may stop early (browser closed). We still persist whatever was
    generated, because a half-answer with sources is more useful than a gap.
    """
    yield {"type": "status", "stage": "preparing", "message": "Loading conversation"}
    try:
        ctx = await _prepare(question, conversation_id, document_ids, retrieval_overrides, persist)
    except Exception as exc:
        logger.exception("chat preparation failed")
        yield {"type": "error", "code": getattr(exc, "code", "preparation_failed"), "message": str(exc)[:500]}
        return

    assert ctx.outcome is not None
    yield {
        "type": "status",
        "stage": "retrieving",
        "message": f"Searching {len(ctx.outcome.hits)} matched passages",
        "effective_query": ctx.outcome.effective_query,
        "rewritten": ctx.outcome.rewritten,
        "strategy": ctx.outcome.strategy,
    }
    # Sources arrive *before* the answer so the UI can render the citation rail
    # immediately instead of after the last token.
    yield {"type": "sources", "sources": ctx.outcome.sources(), "debug": ctx.outcome.debug_payload()}

    if ctx.assistant_message_id:
        yield {
            "type": "meta",
            "conversation_id": str(ctx.conversation.id) if ctx.conversation else None,
            "user_message_id": ctx.user_message_id,
            "assistant_message_id": ctx.assistant_message_id,
            "model": ctx.model_for_run().get("model", active_model_name()),
        }

    context_text = build_context(ctx.outcome.hits)
    error: str | None = None
    try:
        async for piece in chains.stream_answer(
            question=ctx.question,
            context=context_text,
            system_prompt=(ctx.conversation.system_prompt if ctx.conversation else None)
            or DEFAULT_SYSTEM_PROMPT,
            history=ctx.history.messages if ctx.history else None,
            source_count=len(ctx.outcome.hits),
            model_settings=ctx.model_for_run(),
        ):
            ctx.answer_parts.append(piece)
            yield {"type": "token", "content": piece}
    except Exception as exc:
        error = str(exc)[:500]
        logger.exception("streaming generation failed")
        yield {"type": "error", "code": getattr(exc, "code", "generation_failed"), "message": error}

    answer = "".join(ctx.answer_parts).strip()
    answer = chains.normalise_citations(answer, len(ctx.outcome.hits))
    if answer and "Not enough information" not in answer[:60]:
        yield {"type": "normalized", "content": answer}

    if persist:
        await _persist_assistant(ctx, answer, error=error)

    yield {
        "type": "done",
        "answer": answer,
        "conversation_id": str(ctx.conversation.id) if ctx.conversation else None,
        "assistant_message_id": ctx.assistant_message_id,
        "latency_ms": round(ctx.latency_ms, 1),
        "token_estimate": sum(len(part) for part in ctx.answer_parts) // 4,
        "rewritten_query": ctx.outcome.effective_query if ctx.outcome.rewritten else None,
        "sources": ctx.outcome.sources(),
        "error": error,
    }


# --------------------------------------------------------------------------- #
# shared preparation
# --------------------------------------------------------------------------- #

#: ChatRequest.retrieval (per-question spelling) -> the stored/lookup spelling.
_OVERRIDE_KEY_ALIASES = {
    "hybrid": "enable_hybrid_search",
    "rerank": "enable_reranking",
    "rewrite_query": "enable_query_rewrite",
}


def _normalise_overrides(overrides: dict[str, Any]) -> dict[str, Any]:
    """
    Unify the two override spellings into the one the lookups below read.

    ``ChatRequest.retrieval`` documents its fields as ``hybrid``/``rerank``/
    ``rewrite_query`` (the frontend sends exactly those), while conversations
    store ``enable_hybrid_search``/``enable_reranking``/``enable_query_rewrite``.
    Merging both maps raw used to leave the per-question controls invisible to
    :func:`retrieve`, i.e. the UI toggles did nothing.
    """
    out = dict(overrides)
    for alias, stored in _OVERRIDE_KEY_ALIASES.items():
        if alias in out:
            # A per-question value is more specific, so it wins over a duplicate
            # of the stored spelling sent in the same payload.
            out[stored] = out.pop(alias)
    return out


async def _prepare(
    question: str,
    conversation_id: str | None,
    document_ids: Sequence[str] | None,
    overrides: dict[str, Any] | None,
    persist: bool,
) -> _RunContext:
    """Load settings, persist the user turn, rewrite the query, retrieve."""
    question = (question or "").strip()
    if not question:
        from app.core.exceptions import ValidationError

        raise ValidationError("message must not be empty")

    ctx = _RunContext(question=question)

    if conversation_id:
        conversation, history = await db_call(_load_conversation, conversation_id)
        if conversation is None:
            raise NotFoundError(f"Conversation {conversation_id} not found")
        ctx.conversation = conversation
        ctx.history = history
        ctx.overrides = dict(conversation.retrieval_overrides or {})
    if overrides:
        # Two spellings reach this merge and they must be unified before the
        # lookups below, or half the controls silently no-op:
        #   * ConversationUpdate.retrieval_overrides (stored on the thread) uses
        #     `enable_hybrid_search` / `enable_reranking` / `enable_query_rewrite`;
        #   * ChatRequest.retrieval (per question) uses `hybrid` / `rerank` /
        #     `rewrite_query`.
        # The chat, conversation-chat and preview endpoints all funnel through
        # here, so translating once here keeps them consistent.
        ctx.overrides.update(_normalise_overrides(overrides))

    # 1. Retrieval query: rewrite follow-ups into standalone form using history.
    effective_query = question
    rewritten = False
    rewrite_enabled = ctx.overrides.get("enable_query_rewrite", settings.enable_query_rewrite)
    if rewrite_enabled and ctx.history and ctx.history.messages:
        candidate = await chains.condense_query(question, ctx.history.messages, previous_summary=None)
        if candidate and candidate != question:
            effective_query, rewritten = candidate, True

    # 2. Persist the question *before* the slow part.
    if conversation_id and persist:
        ctx.user_message_id = await db_call(
            _persist_user,
            conversation_id,
            question,
            {"effective_query": effective_query, "rewritten": rewritten},
        )

    outcome = await retrieve(
        question,
        effective_query=effective_query,
        top_k=ctx.overrides.get("top_k") or settings.top_k_results,
        # candidate_k was previously dropped entirely (the recall pool ignored the
        # per-question control); pass it through so the slider does something.
        candidate_k=ctx.overrides.get("candidate_k"),
        hybrid=ctx.overrides.get("enable_hybrid_search", settings.enable_hybrid_search),
        use_reranking=ctx.overrides.get("enable_reranking", settings.enable_reranking),
        # None (not the settings value) when the caller did not set a floor: that
        # keeps retrieve()'s "default floor may degrade gracefully" behaviour, which
        # an explicitly-passed default would disable (floor_explicit=True).
        min_similarity=ctx.overrides.get("min_similarity"),
        max_chunks_per_document=ctx.overrides.get(
            "max_chunks_per_document", settings.max_chunks_per_document
        ),
        document_ids=document_ids or ctx.overrides.get("document_ids"),
    )
    outcome.rewritten = rewritten
    if not outcome.rewritten and effective_query != question:
        outcome.rewritten = True
    ctx.outcome = outcome
    return ctx


# --------------------------------------------------------------------------- #
# persistence (sync, run via db_call)
# --------------------------------------------------------------------------- #


def _load_conversation(session: Any, conversation_id: str) -> tuple[Any, Any]:
    conversation = conversation_repo.get(session, conversation_id)
    if conversation is None:
        return None, None  # type: ignore[return-value]
    history = conversation_repo.build_history(
        session,
        conversation.id,
        # Leave room for context + answer: history gets the smaller slice.
        token_budget=max(400, int(settings.context_token_budget * 0.35)),
    )
    return conversation, history


def _persist_user(session: Any, conversation_id: str, question: str, meta: dict[str, Any]) -> str:
    message = conversation_repo.add_message(
        session,
        conversation_id,
        role=MessageRole.USER.value,
        content=question,
        retrieval_meta={"query_rewrite": meta},
    )
    return str(message.id) if message else ""


async def _persist_assistant(ctx: _RunContext, answer: str, *, error: str | None) -> str | None:
    if ctx.conversation is None:
        return None
    outcome = ctx.outcome
    return await db_call(
        _persist_assistant_sync,
        str(ctx.conversation.id),
        answer,
        outcome.sources() if outcome else [],
        outcome.debug_payload() if outcome else {},
        ctx.model_for_run().get("model", active_model_name()),
        int(ctx.latency_ms),
        error,
    )


def _persist_assistant_sync(
    session: Any,
    conversation_id: str,
    answer: str,
    sources: list[dict[str, Any]],
    retrieval_meta: dict[str, Any],
    model: str,
    latency_ms: int,
    error: str | None,
) -> str:
    message = conversation_repo.add_message(
        session,
        conversation_id,
        role=MessageRole.ASSISTANT.value,
        content=answer,
        sources=sources,
        retrieval_meta=retrieval_meta,
        model=model,
        latency_ms=latency_ms,
        status=MessageStatus.ERROR.value if error else MessageStatus.COMPLETE.value,
        error_message=error,
    )
    return str(message.id) if message else ""


# --------------------------------------------------------------------------- #
# thread-level helpers used by routers
# --------------------------------------------------------------------------- #


async def generate_title(question: str) -> str | None:
    """Model-written thread title (falls back to the deterministic heuristic)."""
    if not supports_extras():
        return None
    try:
        return await chains.build_title_chain().ainvoke(question) or None
    except Exception as exc:  # noqa: BLE001 - cosmetic
        logger.debug("title generation skipped", extra=log_data(error=str(exc)[:160]))
        return None
