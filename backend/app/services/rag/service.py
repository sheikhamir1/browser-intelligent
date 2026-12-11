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

import re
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
from app.services.providers.llm import (
    active_model_name,
    coerce_provider,
    sanitize_model_for_provider,
    supports_extras,
)
from app.services.rag import chains, corpus_meta, prompts
from app.services.rag.prompts import DEFAULT_SYSTEM_PROMPT, OVERVIEW_SYSTEM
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
    #: Resolved collection scope: [{id, name, document_count}] for the collections
    #: this turn is restricted to. Empty when the corpus is searched whole.
    collection_scope: list[dict[str, Any]] = field(default_factory=list)
    #: Provider-side refusal note when the model declined the question (an empty
    #: completion carrying ``additional_kwargs["refusal"]``). Only a signal.
    refusal: str | None = None
    user_message_id: str | None = None
    assistant_message_id: str | None = None
    started: float = field(default_factory=time.perf_counter)
    answer_parts: list[str] = field(default_factory=list)
    #: Model chosen for this request by the caller (the UI's model picker).
    #: Wins over the conversation's stored model, which wins over the env default.
    model: str | None = None
    #: Chat *provider* chosen for this request (the UI's provider picker). ``None``
    #: = follow the configured/default arm (backwards-compatible default). Set it
    #: and this one question is answered by that engine - Gemini or Ollama - even
    #: when it is not what ``LLM_PROVIDER`` says, so a down provider never blocks
    #: the user. It is orthogonal to ``model`` (both are sent together) and never
    #: touches embeddings, so the vector space is unaffected.
    provider: str | None = None
    #: How this question is handled: ``retrieve`` (RAG), ``direct`` (no
    #: retrieval, answer from the model + history), ``clarify`` (ask back) or
    #: ``meta`` (answered from the document table, not the pages).
    mode: str = "retrieve"
    #: Prebuilt answer for ``mode == "meta"`` (deterministic, from the DB).
    meta_answer: str | None = None
    #: Whole-corpus overview request ("summarise everything in my knowledge base"):
    #: retrieve broadly and answer with the overview prompt instead of refusing.
    summary: bool = False

    @property
    def latency_ms(self) -> float:
        return (time.perf_counter() - self.started) * 1000

    def model_for_run(self) -> dict[str, Any]:
        """Per-request model/provider/decoding overrides, filtered to valid values."""
        conversation = self.conversation
        kwargs: dict[str, Any] = {}
        # A request-scoped provider (the picker) wins for THIS question; leaving it
        # None lets the configured arm answer, which is what every existing client
        # and every "server default" selection expects.
        if self.provider:
            kwargs["provider"] = self.provider
        # A request-scoped model beats the conversation's stored model. Either way, a
        # model saved under a different provider arm is dropped so the target arm's
        # configured model is used instead (a stale `llama3.2:1b` threaded to Gemini
        # is a hard 404, not a fallback) - sanitised against the request provider.
        chosen = self.model or (conversation.model if conversation is not None else None)
        chosen = sanitize_model_for_provider(chosen, self.provider)
        if chosen:
            kwargs["model"] = chosen
        if conversation is not None:
            if conversation.temperature is not None:
                kwargs["temperature"] = float(conversation.temperature)
            if conversation.max_tokens:
                kwargs["max_tokens"] = int(conversation.max_tokens)
            if conversation.top_p:
                kwargs["top_p"] = float(conversation.top_p)
        return kwargs

    def chosen_model_name(self) -> str:
        """
        The model name to report on the answer: the explicit one if chosen,
        otherwise the *target arm's* configured model (not the process default).
        A metadata answer reports its own label so it is not misattributed to a
        chat engine that never ran.
        """
        if self.mode == "meta":
            return corpus_meta.CORPUS_META_MODEL
        run = self.model_for_run()
        return run.get("model") or active_model_name(run.get("provider"))


# --------------------------------------------------------------------------- #
# public API
# --------------------------------------------------------------------------- #


async def answer_query(
    question: str,
    *,
    conversation_id: str | None = None,
    document_ids: Sequence[str] | None = None,
    collection_ids: Sequence[str] | None = None,
    chunk_ids: Sequence[str] | None = None,
    retrieval_overrides: dict[str, Any] | None = None,
    persist: bool = True,
    want_suggestions: bool = True,
    model: str | None = None,
    provider: str | None = None,
) -> ChatAnswer:
    """Answer one question, optionally as a turn in a conversation."""
    ctx = await _prepare(
        question,
        conversation_id,
        document_ids,
        chunk_ids,
        collection_ids,
        retrieval_overrides,
        persist,
        model=model,
        provider=provider,
    )

    answer = ""
    if ctx.mode == "meta":
        answer = ctx.meta_answer or ""
    elif ctx.mode == "clarify":
        answer = prompts.CLARIFY_ANSWER
    elif ctx.mode in ("direct", "retrieve"):

        async def _generate(bumped: bool) -> str:
            run_settings = dict(ctx.model_for_run())
            if bumped:
                run_settings["max_tokens"] = max(
                    run_settings.get("max_tokens") or settings.llm_max_tokens, _EMPTY_RETRY_TOKENS
                )
            if ctx.mode == "direct":
                text, _ = await chains.answer_direct(
                    question=ctx.question,
                    history=ctx.history.messages if ctx.history else None,
                    model_settings=run_settings,
                )
                return text
            context_text = build_context(ctx.outcome.hits, collection_scope=ctx.collection_scope) if ctx.outcome else ""
            text, _ = await chains.answer_question(
                question=ctx.question,
                context=context_text,
                system_prompt=(ctx.conversation.system_prompt if ctx.conversation else None)
                or (OVERVIEW_SYSTEM if ctx.summary else DEFAULT_SYSTEM_PROMPT),
                history=ctx.history.messages if ctx.history else None,
                source_count=len(ctx.outcome.hits) if ctx.outcome else 0,
                model_settings=run_settings,
            )
            return chains.normalise_citations(text, len(ctx.outcome.hits) if ctx.outcome else 0)

        answer = await _generate(False)
        if not answer.strip():
            # Thinking models intermittently burn the whole completion budget on
            # reasoning and return nothing. One retry with headroom recovers most.
            logger.info(
                "empty completion; retrying once with a larger token budget",
                extra=log_data(model=ctx.chosen_model_name(), mode=ctx.mode),
            )
            answer = await _generate(True)

    if not answer.strip():
        # Same guardrailed-empty-completion story as the streaming path: raise a
        # classified provider error so scripts/tests get a 502 with a reason
        # instead of a silent empty answer.
        from app.core.exceptions import ProviderError

        logger.warning(
            "empty model completion (non-streaming)",
            extra=log_data(model=ctx.chosen_model_name(), mode=ctx.mode),
        )
        raise ProviderError(
            f"The model ({ctx.chosen_model_name()}) returned an empty answer for this question - "
            "it may have declined to answer. Try rephrasing, or pick another model."
        )

    if persist:
        ctx.assistant_message_id = await _persist_assistant(ctx, answer, error=None)

    suggestions: list[str] = []
    # Suggestions cost one extra generation, so only the keyless extractive model
    # (which cannot follow the instruction shape) opts out - a local Ollama model is
    # a real instruct model and keeps the feature.
    if want_suggestions and ctx.outcome and ctx.outcome.found and supports_extras(ctx.provider):
        suggestions = await chains.suggest_followups(
            ctx.question, answer, ctx.outcome.sources(), provider=ctx.provider
        )

    retrieval = ctx.outcome.debug_payload() if ctx.outcome else {}
    retrieval["mode"] = ctx.mode
    retrieval["collection_scope"] = ctx.collection_scope
    return ChatAnswer(
        answer=answer,
        sources=ctx.outcome.sources() if ctx.outcome else [],
        retrieval=retrieval,
        suggestions=suggestions,
        user_message_id=ctx.user_message_id,
        assistant_message_id=ctx.assistant_message_id,
        conversation_id=str(ctx.conversation.id) if ctx.conversation else None,
        model=ctx.chosen_model_name(),
        latency_ms=round(ctx.latency_ms, 1),
        rewritten_query=ctx.outcome.effective_query if (ctx.outcome and ctx.outcome.rewritten) else None,
    )


async def stream_query(
    question: str,
    *,
    conversation_id: str | None = None,
    document_ids: Sequence[str] | None = None,
    collection_ids: Sequence[str] | None = None,
    chunk_ids: Sequence[str] | None = None,
    retrieval_overrides: dict[str, Any] | None = None,
    persist: bool = True,
    model: str | None = None,
    provider: str | None = None,
) -> AsyncIterator[dict[str, Any]]:
    """
    Yield SSE-ready event dicts: ``status``/``sources``/``token``/``done``/``error``.

    The consumer may stop early (browser closed). We still persist whatever was
    generated, because a half-answer with sources is more useful than a gap.
    """
    yield {"type": "status", "stage": "preparing", "message": "Loading conversation"}
    try:
        ctx = await _prepare(
            question,
            conversation_id,
            document_ids,
            chunk_ids,
            collection_ids,
            retrieval_overrides,
            persist,
            model=model,
            provider=provider,
        )
    except Exception as exc:
        logger.exception("chat preparation failed")
        yield {"type": "error", "code": getattr(exc, "code", "preparation_failed"), "message": str(exc)[:500]}
        return

    # Adaptive routing may have skipped retrieval (direct/clarify): no sources,
    # no context - just answer (or ask back).
    if ctx.outcome is not None:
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
    else:
        yield {
            "type": "status",
            "stage": "answering",
            "message": (
                "Answering directly"
                if ctx.mode == "direct"
                else "Answering from your library"
                if ctx.mode == "meta"
                else "Asking for clarification"
            ),
        }
        yield {"type": "sources", "sources": [], "debug": {"mode": ctx.mode}}

    # Sent before any token so the streaming bubble - and the transcript header - know
    # which engine/model actually answers, instead of falling back to the
    # conversation's stored default. The assistant id is unknown until the answer is
    # persisted (it rides the `done` frame), so this is deliberately unconditional.
    yield {
        "type": "meta",
            "conversation_id": str(ctx.conversation.id) if ctx.conversation else None,
        "user_message_id": ctx.user_message_id,
        "assistant_message_id": ctx.assistant_message_id,
        "model": ctx.chosen_model_name(),
    }

    error: str | None = None
    if ctx.mode == "meta":
        # Deterministic answer: send it whole (no model streaming), then the normal
        # persisted/normalised frames below still run.
        answer_text = ctx.meta_answer or ""
        ctx.answer_parts.append(answer_text)
        if answer_text:
            yield {"type": "token", "content": answer_text}
    elif ctx.mode == "clarify":
        ctx.answer_parts.append(prompts.CLARIFY_ANSWER)
        yield {"type": "token", "content": prompts.CLARIFY_ANSWER}
    else:

        async def _gen(bumped: bool) -> AsyncIterator[dict[str, Any]]:
            run_settings = dict(ctx.model_for_run())
            if bumped:
                run_settings["max_tokens"] = max(
                    run_settings.get("max_tokens") or settings.llm_max_tokens, _EMPTY_RETRY_TOKENS
                )
            if ctx.mode == "direct":
                stream, refuse = chains.stream_direct(
                    question=ctx.question,
                    history=ctx.history.messages if ctx.history else None,
                    model_settings=run_settings,
                )
            else:
                stream, refuse = chains.stream_answer(
                    question=ctx.question,
                    context=build_context(ctx.outcome.hits, collection_scope=ctx.collection_scope),
                    system_prompt=(ctx.conversation.system_prompt if ctx.conversation else None)
                    or (OVERVIEW_SYSTEM if ctx.summary else DEFAULT_SYSTEM_PROMPT),
                    history=ctx.history.messages if ctx.history else None,
                    source_count=len(ctx.outcome.hits),
                    model_settings=run_settings,
                )
            ctx.refusal = refuse.get("refusal") or ctx.refusal
            async for piece in stream:
                if isinstance(piece, dict):  # retry notice from _stream_with_retry
                    yield {
                        "type": "status",
                        "stage": "retrying",
                        "message": f"Server is busy — retrying (attempt {piece.get('retrying')})…",
                    }
                    continue
                ctx.answer_parts.append(piece)
                yield {"type": "token", "content": piece}

        try:
            async for frame in _gen(False):
                yield frame
            if not "".join(ctx.answer_parts).strip():
                # Thinking models intermittently burn the whole completion budget
                # on reasoning and return nothing (sources shown, zero tokens).
                # One retry with headroom recovers most of those; the error below
                # is only for when even that comes back empty.
                logger.info(
                    "empty completion; retrying once with a larger token budget",
                    extra=log_data(model=ctx.chosen_model_name(), mode=ctx.mode),
                )
                async for frame in _gen(True):
                    yield frame
        except Exception as exc:
            from app.core.exceptions import friendly_provider_message

            error = friendly_provider_message(exc) or str(exc)[:500]
            logger.exception("streaming generation failed")
            yield {"type": "error", "code": getattr(exc, "code", "generation_failed"), "message": error}

    answer = "".join(ctx.answer_parts).strip()
    if ctx.outcome is not None:
        answer = chains.normalise_citations(answer, len(ctx.outcome.hits))
    if answer and "Not enough information" not in answer[:60]:
        yield {"type": "normalized", "content": answer}

    if not answer:
        # A guardrailed model (NVIDIA's nemotron family) can answer a grounded
        # question with zero tokens and a refusal note: sources were cited,
        # nothing streamed, and the UI used to sit on a silent "writing answer…"
        # bubble. Say what happened, keep the sources visible, and persist the
        # turn so a refresh shows it as an error rather than an empty exchange.
        error = (
            f"The model declined to answer this question"
            f"{f' ({ctx.refusal})' if ctx.refusal else ''}. "
            "Try rephrasing, or pick another model in the composer."
        )
        logger.warning(
            "empty model completion",
            extra=log_data(model=ctx.chosen_model_name(), refusal=ctx.refusal or "-", mode=ctx.mode),
        )

    if persist:
        # Assign, don't discard: the done frame below carries this id, and the
        # client keys feedback/suggestions/export off the committed bubble id.
        ctx.assistant_message_id = await _persist_assistant(ctx, answer, error=error)

    yield {
        "type": "done",
        "answer": answer,
"conversation_id": str(ctx.conversation.id) if ctx.conversation else None,
            "user_message_id": ctx.user_message_id,
            "assistant_message_id": ctx.assistant_message_id,
            "model": ctx.chosen_model_name(),
            "latency_ms": round(ctx.latency_ms, 1),
        "token_estimate": sum(len(part) for part in ctx.answer_parts) // 4,
        "rewritten_query": ctx.outcome.effective_query if (ctx.outcome and ctx.outcome.rewritten) else None,
        "sources": ctx.outcome.sources() if ctx.outcome else [],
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
    "hyde": "enable_query_expansion",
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


#: Short, clearly-conversational messages that never need the saved pages:
#: greetings/pleasantries and questions about the assistant itself (its memory,
#: knowledge, capabilities, identity). Anchored (^...$) and matched whole, so
#: "what did I save about the database" is NOT swallowed - it still retrieves.
_DIRECT_RE = re.compile(
    r"^(?:"
    r"hi|hii|hey|hello|yo|hiya|howdy|greetings|good\s?(?:morning|afternoon|evening)|"
    r"thanks|thank\s?you|thx|ty|ok|okay|cool|nice|great|awesome|bye|goodbye|see\s?ya|help|"
    r"who\s+are\s+you|what\s+are\s+you|are\s+you\s+(?:an?\s+)?(?:ai|bot|assistant|real)|"
    r"what\s+can\s+you\s+do|what\s+can\s+you\s+help\s+(?:me\s+)?with|what\s+is\s+your\s+name|"
    r"what\s+(?:model|llm)\s+are\s+you|tell\s+me\s+about\s+yourself|"
    r"what\s+(?:is|'s)\s+(?:in\s+)?your\s+(?:memory|knowledge(?:\s+base)?)|"
    r"what\s+do\s+you\s+(?:remember|know)|"
    r"(?:what\s+(?:is|'s)|tell\s+me\s+what\s+(?:is|'s))\s+(?:in\s+)?(?:the\s+)?(?:database|db)"
    r")\b[\s!.?]*$",
    re.IGNORECASE,
)

#: Words that can OPEN a purely conversational message ("hey there how are you").
#: The anchored regex above only tolerates punctuation after the greeting word,
#: which misses every normal multi-word greeting - so greeting-OPENED messages
#: are matched structurally (see :func:`_is_greeting_smalltalk`) instead.
_GREETING_WORDS = frozenset(
    {"hi", "hii", "hiii", "hey", "heyy", "heyyy", "hello", "helloo", "hiya", "howdy", "greetings", "yo",
     "sup", "thanks", "thank", "thx", "ty", "ok", "okay", "cool", "nice", "great", "awesome", "bye",
     "goodbye", "see", "ya", "help", "good"}
)

#: Tokens that can follow a greeting in pure small talk. Anything outside this
#: lexeme (or an anagram/fat-finger of one) makes the router decide instead.
_SMALLTALK_WORDS = frozenset(
    {"there", "friend", "buddy", "pal", "guys", "all", "everyone", "folks", "again", "how", "hows", "who",
     "are", "you", "u", "doing", "what", "whats", "up", "going", "hope", "youre", "well", "to", "meet",
     "see", "team", "it", "is", "its", "do", "nice", "hi", "hello", "hey", "yo", "morning", "afternoon",
     "evening", "day", "life", "everything", "cool", "great", "thanks", "thank", "so", "much", "very",
     "good", "sup"}
)

#: Words that mean the user wants their SAVED PAGES. One of these vetoes the
#: greeting fast-path outright, so "hey, what did I save about docker?" is still
#: routed (and retrieved) no matter how the message opens.
_CONTENT_WORDS = frozenset(
    {"save", "saved", "saving", "document", "documents", "doc", "docs", "note", "notes", "page", "pages",
     "file", "files", "library", "knowledge", "base", "summarise", "summarize", "summary", "search",
     "find", "according", "quote", "cite", "citation", "citations", "article", "articles", "repo",
     "repository", "readme", "source", "sources", "collection", "collections", "ingest", "ingesting",
     "processing", "reindex", "embed", "embedded", "chunk", "chunks"}
)

#: A greeting-led message longer than this is probably a real question that
#: happens to start politely; hand those to the router (which still classifies).
_SMALLTALK_MAX_WORDS = 8

#: Completion budget for the one empty-answer retry. Thinking models (nemotron,
#: minimax) spend most of ``max_tokens`` on reasoning; when that leaves nothing
#: for the answer text the completion comes back EMPTY (no tokens, no error).
#: One retry with real headroom recovers nearly all of those - verified live.
_EMPTY_RETRY_TOKENS = 4096


def _is_greeting_smalltalk(question: str) -> bool:
    """
    True for greeting-OPENED small talk: "hey there", "hey there how are you ?",
    "hi there, what's up?", "good morning all" - including common typos.

    Structure, not vibes: the first word must be a greeting, the message must be
    short, every later word must be small talk, and no word may ask about the
    saved pages. That keeps "hey, what did I save about docker?" out (it has
    content words) and "hey, what does my notes say about indexes?" out (too
    long / content words), while "hey there hwo are you ?" (an anagram typo of
    "how/who") still lands on the free, no-retrieval path.
    """
    # Apostrophes are removed before tokenising so "what's up" reads as
    # "whats up" ("what", "s" would poison every contraction tail).
    words = re.sub(r"[^a-z0-9\s]", " ", (question or "").lower().replace("'", "")).split()
    if not words or len(words) > _SMALLTALK_MAX_WORDS:
        return False
    if words[0] not in _GREETING_WORDS:
        return False
    if any(word in _CONTENT_WORDS for word in words):
        return False
    return all(word in _SMALLTALK_WORDS or _is_fat_fingered(word) for word in words[1:])


def _is_fat_fingered(word: str) -> bool:
    """An anagram of a small-talk word ("hwo" for "who"/"how", "teh" for "the")."""
    return any(sorted(word) == sorted(known) for known in _SMALLTALK_WORDS)


def _is_direct(question: str) -> bool:
    """True for a greeting / chit-chat / about-the-assistant message (no RAG)."""
    if _DIRECT_RE.match((question or "").strip()):
        return True
    return _is_greeting_smalltalk(question)


async def _prepare(
    question: str,
    conversation_id: str | None,
    document_ids: Sequence[str] | None,
    chunk_ids: Sequence[str] | None,
    collection_ids: Sequence[str] | None,
    overrides: dict[str, Any] | None,
    persist: bool,
    model: str | None = None,
    provider: str | None = None,
) -> _RunContext:
    """Load settings, persist the user turn, rewrite the query, retrieve."""
    question = (question or "").strip()
    if not question:
        from app.core.exceptions import ValidationError

        raise ValidationError("message must not be empty")

    # Coalesce once here: a bad provider string silently becomes "follow the
    # configured arm", and every downstream arm (model_for_run, condense/route,
    # the reported model) then works off a clean `gemini|ollama|offline` or None.
    ctx = _RunContext(question=question, model=model or None, provider=coerce_provider(provider))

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

    # Resolve the collection scope (id + name + member count) so the answer can
    # say *what* it is scoped to. Without this a question like "what is inside my
    # this Collection" is unanswerable from the passages alone - no passage ever
    # says it belongs to which collection. Best-effort: a lookup failure must
    # never fail the turn (the scope still restricts retrieval by id).
    effective_collection_ids = collection_ids or ctx.overrides.get("collection_ids")
    if effective_collection_ids:
        try:
            ctx.collection_scope = await db_call(_load_collection_scope, effective_collection_ids)
        except Exception:  # a scope note must never break the answer
            logger.exception("collection scope lookup failed; continuing without the preamble")
            ctx.collection_scope = []

    # An explicit chunk selection is the strongest scope: it must win over
    # corpus-meta shortcuts, the "summarise everything" mode and adaptive routing,
    # otherwise the model could answer from the corpus or its own knowledge while
    # ignoring the passages the user actually picked.
    selected_chunks = chunk_ids or ctx.overrides.get("chunk_ids")

    # 0. Corpus-metadata question? ("how many documents...", "which came from a
    #    URL source", "what did I save last"). These are answered from the document
    #    table, not the page text, so skip retrieval, routing and the model. It is
    #    deterministic and cheap; if building it ever fails we fall back to the
    #    normal pipeline rather than failing the question.
    if corpus_meta.is_corpus_meta(question) and not selected_chunks:
        try:
            ctx.meta_answer = await db_call(corpus_meta.build_corpus_meta_answer, question)
            ctx.mode = "meta"
            ctx.outcome = None
            return ctx
        except Exception:  # metadata is best-effort, never fatal
            logger.exception("corpus-metadata answer failed; falling back to retrieval")

    # A whole-corpus overview is still a retrieve job, but it needs breadth and a
    # synthesising prompt, so flag it before routing/retrieval below.
    ctx.summary = corpus_meta.is_corpus_summary(question) and not selected_chunks

    # 1. Retrieval query: rewrite follow-ups into standalone form using history.
    effective_query = question
    rewritten = False
    rewrite_enabled = ctx.overrides.get("enable_query_rewrite", settings.enable_query_rewrite)
    if rewrite_enabled and ctx.history and ctx.history.messages:
        candidate = await chains.condense_query(
            question, ctx.history.messages, previous_summary=None, provider=ctx.provider
        )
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

    # 3. Adaptive routing: decide whether this question needs the saved pages at
    #    all. A greeting/short chit-chat is answered directly (free, no LLM call);
    #    otherwise a tiny router call picks retrieve / direct / clarify. When the
    #    answer does not need retrieval we skip it entirely (no empty-context
    #    "not enough information" wall, no wasted embedding + search).
    adaptive = ctx.overrides.get("adaptive_routing", settings.enable_adaptive_routing)
    # A whole-corpus overview must retrieve broadly; routing it to "direct" would
    # answer from the model's own knowledge with no saved-page context at all.
    if adaptive and not ctx.summary and not selected_chunks:
        if _is_direct(question):
            ctx.mode = "direct"
        else:
            ctx.mode = await chains.route_query(
                question, ctx.history.messages if ctx.history else None, provider=ctx.provider
            )
    if ctx.mode in ("direct", "clarify"):
        ctx.outcome = None
        return ctx

    # HyDE expansion (U-RAG-04, opt-in): embed a hypothetical answer passage
    # instead of the question for the vector arm only; keyword search and
    # snippets keep the user's wording. Skipped for exact chunk selections
    # (ranking already bypassed) and whole-corpus summaries (broad recall).
    vector_query = effective_query
    if (
        ctx.overrides.get("enable_query_expansion", settings.query_expansion_enabled)
        and not selected_chunks
        and not ctx.summary
    ):
        hypothetical = await chains.hyde_query(effective_query, provider=ctx.provider)
        if hypothetical and hypothetical != effective_query:
            vector_query = hypothetical

    outcome = await retrieve(
        question,
        effective_query=effective_query,
        top_k=(
            max(ctx.overrides.get("top_k") or settings.top_k_results, corpus_meta.SUMMARY_TOP_K)
            if ctx.summary
            else ctx.overrides.get("top_k") or settings.top_k_results
        ),
        # candidate_k was previously dropped entirely (the recall pool ignored the
        # per-question control); pass it through so the slider does something.
        candidate_k=(
            max(ctx.overrides.get("candidate_k") or settings.retrieval_candidate_k, corpus_meta.SUMMARY_CANDIDATE_K)
            if ctx.summary
            else ctx.overrides.get("candidate_k")
        ),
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
        collection_ids=effective_collection_ids,
        collection_scope=ctx.collection_scope,
        chunk_ids=selected_chunks,
        vector_query=vector_query,
    )
    outcome.rewritten = rewritten
    if not outcome.rewritten and effective_query != question:
        outcome.rewritten = True
    ctx.outcome = outcome
    return ctx


# --------------------------------------------------------------------------- #
# persistence (sync, run via db_call)
# --------------------------------------------------------------------------- #


def _load_collection_scope(session: Any, collection_ids: Sequence[str] | None) -> list[dict[str, Any]]:
    """
    Resolve a collection scope into ``[{id, name, document_count}]`` for the prompt.

    Runs in a sync DB session (via db_call). Unknown or malformed ids are dropped
    silently - they narrow nothing and must never break the answer. The document
    count is the membership count, so "what's inside my collection" can quote a
    real number instead of refusing.
    """
    if not collection_ids:
        return []
    import uuid as _uuid

    from sqlalchemy import func, select

    from app.models import Collection, DocumentCollection

    ids: list[_uuid.UUID] = []
    for value in collection_ids:
        try:
            ids.append(value if isinstance(value, _uuid.UUID) else _uuid.UUID(str(value)))
        except (ValueError, AttributeError, TypeError):
            continue
    if not ids:
        return []
    rows = session.execute(
        select(
            Collection.id,
            Collection.name,
            func.count(DocumentCollection.document_id),
        )
        .outerjoin(DocumentCollection, DocumentCollection.collection_id == Collection.id)
        .where(Collection.id.in_(ids))
        .group_by(Collection.id, Collection.name)
    ).all()
    return [{"id": str(row[0]), "name": row[1], "document_count": int(row[2] or 0)} for row in rows]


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
    debug = outcome.debug_payload() if outcome else {}
    debug["mode"] = ctx.mode
    return await db_call(
        _persist_assistant_sync,
        str(ctx.conversation.id),
        answer,
        outcome.sources() if outcome else [],
        debug,
        ctx.chosen_model_name(),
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
