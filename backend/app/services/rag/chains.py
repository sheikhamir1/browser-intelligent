"""
LangChain orchestration (LCEL).

Every model interaction in the product is a composable ``Runnable`` built here:

``retrieve | build_context | ANSWER_PROMPT | ChatGoogleGenerativeAI | StrOutputParser | normalise``

Notes on the choices:

* **No LangGraph.** Control flow in this app is a linear pipeline plus one
  optional step (query condensation), so LCEL composition is enough and keeps the
  runtime surface small.
* **`ainvoke` / `astream` everywhere** - the FastAPI handlers are async, so chains
  are awaited rather than blocking a thread.
* **Structured steps are separate chains** (condense, suggest, title, summarise) so
  each can pick its own model via ``get_chat_model(fast=True)`` and fail
  independently without taking the answer down with it.
"""

from __future__ import annotations

import re
from collections.abc import AsyncIterator, Sequence
from typing import Any, Literal

from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.output_parsers import StrOutputParser
from langchain_core.runnables import Runnable, RunnableLambda
from pydantic import BaseModel, Field

from app.core.logging import get_logger, log_data
from app.core.retry import await_with_retry, is_retryable, suggested_wait
from app.services.providers.llm import get_chat_model
from app.services.rag import prompts

logger = get_logger(__name__)

#: ``[3]`` / ``[1,2]`` / ``[1-3]`` style inline citations.
_CITATION_RE = re.compile(r"\[(\d+(?:\s*[-,]\s*\d+)*)\]")


def _clean(text: str) -> str:
    """Trim provider chatter and collapse 3+ blank lines."""
    cleaned = (text or "").strip()
    cleaned = re.sub(r"^(?:Here(?:'s| is)|Answer:|Response:)\s*", "", cleaned, flags=re.I)
    return re.sub(r"\n{3,}", "\n\n", cleaned).strip()


def _refusal_box() -> dict[str, str | None]:
    """
    A one-slot holder for a provider-side refusal, filled by a callback.

    Guardrailed models (NVIDIA's nemotron family among them) can answer a
    grounded question with an *empty* completion and a ``refusal`` note instead of
    text: sources are cited, zero tokens stream, and the UI used to hang on a
    silent "writing answer…" bubble. A callback is the LangChain-native way to see
    that note without a per-token wrapper (which would add a thread hop per delta).
    """
    box: dict[str, str | None] = {"refusal": None, "handler": None}

    class _RefusalSpy(BaseCallbackHandler):
        def on_chat_model_end(self, outputs: Any, **_kwargs: Any) -> None:
            if box["refusal"] is not None:
                return
            try:
                for generation_group in getattr(outputs, "generations", None) or []:
                    for generation in generation_group or []:
                        message = getattr(generation, "message", None)
                        note = (getattr(message, "additional_kwargs", None) or {}).get("refusal")
                        if note:
                            box["refusal"] = str(note)[:300]
                            return
            except Exception:  # noqa: BLE001 - observation only, never fatal
                return

    box["handler"] = _RefusalSpy()
    return box


def _spy_refusal(chat: BaseChatModel, refuse: dict[str, str | None]) -> BaseChatModel:
    """Bind the refusal callback to this model instance (once per call)."""
    return chat.with_config(callbacks=[refuse["handler"]])


def _strip_leading_filler(piece: str) -> str:
    """Remove the "Sure, here's ..." preamble from the very first delta."""
    return re.sub(r"^(?:\s*)(?:Sure[,.]?|OK[,.]?|Here(?:'s| is)[,:]?)\s*", "", piece, count=1, flags=re.I)


def _chunk_text(chunk: Any) -> str:
    content = getattr(chunk, "content", chunk)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            part if isinstance(part, str) else str(part.get("text", ""))
            for part in content
            if isinstance(part, (str, dict))
        )
    return str(content or "")


def normalise_citations(answer: str, source_count: int) -> str:
    """
    Drop citation markers that point at nothing.

    Models occasionally emit ``[7]`` when only 4 passages were supplied (usually a
    leaked few-shot pattern from the context headers). Leaving those in makes the
    UI show a broken chip and, worse, makes an unsupported claim look supported.
    """
    if source_count <= 0 or not answer:
        return answer

    def replace(match: re.Match[str]) -> str:
        numbers = [int(n) for n in re.findall(r"\d+", match.group(0))]
        valid = [n for n in numbers if 1 <= n <= source_count]
        if not valid:
            return ""
        return "[" + ",".join(str(n) for n in dict.fromkeys(valid)) + "]"

    cleaned = _CITATION_RE.sub(replace, answer)
    return re.sub(r" {2,}", " ", cleaned).strip()


# --------------------------------------------------------------------------- #
# chain builders
# --------------------------------------------------------------------------- #


def build_answer_chain(
    *,
    model: BaseChatModel | None = None,
    with_history: bool = True,
    streaming: bool = False,
) -> Runnable[dict[str, Any], str]:
    """
    context + question (+ optional history) -> grounded markdown answer.

    Input dict keys: ``question``, ``context``, ``system_prompt``, ``history``.
    """
    chat = model or get_chat_model(streaming=streaming)
    prompt = prompts.ANSWER_PROMPT

    def _prepare(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "system_prompt": (payload.get("system_prompt") or prompts.DEFAULT_SYSTEM_PROMPT).strip(),
            # When history is disabled we still must satisfy the placeholder, so it
            # is explicitly emptied rather than left to chance.
            "history": list(payload.get("history") or []) if with_history else [],
            "context": payload.get("context") or "(no passages retrieved)",
            "question": payload.get("question") or "",
        }

    return _prepare | prompt | chat | StrOutputParser() | RunnableLambda(_clean)


def build_streaming_answer_chain(
    *,
    model: BaseChatModel | None = None,
    with_history: bool = True,
) -> tuple[Runnable[dict[str, Any], str], dict[str, str | None]]:
    """Same chain, but token-wise: ``async for piece in chain.ainvoke``."""
    chat = model or get_chat_model(streaming=True)
    refuse = _refusal_box()
    chat = _spy_refusal(chat, refuse)
    prompt = prompts.ANSWER_PROMPT

    def _prepare(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "system_prompt": (payload.get("system_prompt") or prompts.DEFAULT_SYSTEM_PROMPT).strip(),
            "history": list(payload.get("history") or []) if with_history else [],
            "context": payload.get("context") or "(no passages retrieved)",
            "question": payload.get("question") or "",
        }

    return _prepare | prompt | chat | StrOutputParser(), refuse


def build_condense_chain(model: BaseChatModel | None = None) -> Runnable[dict[str, Any], str]:
    """Follow-up question + history -> standalone search query."""
    chat = model or get_chat_model(temperature=0.0, max_tokens=256, fast=True)
    return (
        prompts.CONDENSE_PROMPT
        | chat
        | StrOutputParser()
        | RunnableLambda(lambda text: _one_line(text, limit=400))
    )


def build_suggestions_chain(model: BaseChatModel | None = None) -> Runnable[dict[str, Any], list[str]]:
    """Answer + question -> up to 3 follow-up prompts for the UI."""
    chat = model or get_chat_model(temperature=0.3, max_tokens=512, fast=True)

    def _to_list(text: str) -> list[str]:
        items = [
            re.sub(r"^\s*(?:[-*]|\d+[.)])\s*", "", line).strip().strip('"')
            for line in (text or "").splitlines()
        ]
        out = [item for item in items if item.endswith("?") or len(item.split()) > 3]
        return [item[:120] for item in out][:3]

    return prompts.SUGGEST_PROMPT | chat | StrOutputParser() | RunnableLambda(_to_list)


def build_title_chain(model: BaseChatModel | None = None) -> Runnable[str, str]:
    """First question -> short thread title."""
    chat = model or get_chat_model(temperature=0.2, max_tokens=256, fast=True)
    return (
        prompts.TITLE_PROMPT
        | chat
        | StrOutputParser()
        | RunnableLambda(lambda text: _one_line(text, limit=80))
    )


def build_summary_chain(model: BaseChatModel | None = None) -> Runnable[dict[str, Any], str]:
    """(previous summary + new turns) -> compact running summary."""
    chat = model or get_chat_model(temperature=0.0, max_tokens=400, fast=True)
    return prompts.SUMMARY_PROMPT | chat | StrOutputParser() | RunnableLambda(_clean)


def build_router_chain(model: BaseChatModel | None = None) -> Runnable[dict[str, Any], Any]:
    """Question (+ history) -> a chat model, ready for ``with_structured_output``.

    Returning the bare ``prompt | chat`` (no string parser) is deliberate: it lets
    the caller attach LangChain's structured-output runnable, which is the
    framework-native way to get a typed routing decision instead of regex-scraping
    a one-word reply.
    """
    chat = model or get_chat_model(temperature=0.0, max_tokens=32, fast=True)
    return prompts.ROUTER_PROMPT | chat


def _build_direct_chain(
    *, model: BaseChatModel | None, streaming: bool
) -> tuple[Runnable[dict[str, Any], str], dict[str, str | None]]:
    chat = model or get_chat_model(streaming=streaming)
    prompt = prompts.DIRECT_PROMPT
    refuse = _refusal_box()
    chat = _spy_refusal(chat, refuse)

    def _prepare(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "system_prompt": (payload.get("system_prompt") or prompts.DIRECT_SYSTEM_PROMPT).strip(),
            # History rides along when the caller supplied it; the direct prompt
            # renders it as context (an empty list is simply not rendered).
            "history": list(payload.get("history") or []),
            "question": payload.get("question") or "",
        }

    return _prepare | prompt | chat | StrOutputParser() | RunnableLambda(_clean), refuse


def build_direct_chain(model: BaseChatModel | None = None) -> tuple[Runnable[dict[str, Any], str], dict[str, str | None]]:
    """Non-grounded chat answer (no retrieval, no citations)."""
    return _build_direct_chain(model=model, streaming=False)


def build_streaming_direct_chain(
    model: BaseChatModel | None = None,
) -> tuple[Runnable[dict[str, Any], str], dict[str, str | None]]:
    """Direct answer, token-wise."""
    return _build_direct_chain(model=model, streaming=True)


# --------------------------------------------------------------------------- #
# execution helpers
# --------------------------------------------------------------------------- #


async def _stream_with_retry(factory, *, what: str):
    """
    Yield pieces from ``factory()`` (a fresh async iterator per attempt),
    retrying failures that happen *before the first piece* — a rate-limit or
    503 spike at stream start is worth a backoff + restart, while a mid-stream
    failure keeps the partial answer the caller already collected.

    Before each retry sleep it yields ``{"retrying": attempt, "wait_s": …}``
    so the caller can tell the user "server busy — retrying…" instead of
    leaving a silent, apparently hung bubble.
    """
    import asyncio

    attempt = 0
    while True:
        attempt += 1
        yielded = False
        try:
            async for piece in factory():
                yielded = True
                yield piece
            return
        except Exception as exc:  # classified below
            if yielded or not is_retryable(exc) or attempt >= 3:
                raise
            wait = suggested_wait(exc)
            if wait is not None and wait > 120:
                # Daily-quota scale wait: retrying now cannot succeed — fail
                # fast with the clear rate-limit message instead.
                raise
            if wait is None:
                wait = min(20.0, 2.0 * (2 ** (attempt - 1)))
            wait = min(max(wait, 0.5), 20.0)
            logger.warning(
                f"{what} busy before first token (attempt {attempt}/3); retrying in {wait:.1f}s",
                extra=log_data(attempt=attempt, retry_in_s=round(wait, 2), error=type(exc).__name__, message=str(exc)[:240]),
            )
            yield {"retrying": attempt, "wait_s": round(wait, 1)}
            await asyncio.sleep(wait)


async def answer_question(
    *,
    question: str,
    context: str,
    system_prompt: str | None = None,
    history: Sequence[Any] | None = None,
    source_count: int = 0,
    model: BaseChatModel | None = None,
    model_settings: dict[str, Any] | None = None,
) -> tuple[str, float]:
    """
    Non-streaming answer. Returns ``(answer, latency_ms)``.

    When nothing was retrieved we short-circuit with a canned reply: it is free,
    instant, and cannot hallucinate.
    """
    import time

    if source_count == 0:
        return prompts.NO_CONTEXT_ANSWER, 0.0

    chat = model or get_chat_model(**(model_settings or {}))
    chain = build_answer_chain(model=chat, with_history=bool(history))
    started = time.perf_counter()
    payload = {
        "question": question,
        "context": context,
        "system_prompt": system_prompt or prompts.DEFAULT_SYSTEM_PROMPT,
        "history": list(history or []),
    }
    # Provider rate limits / 503 spikes are transient: retry with backoff
    # instead of failing the answer on the first busy response.
    raw = await await_with_retry(
        lambda: chain.ainvoke(payload),
        attempts=3,
        what="chat generation",
        base_delay=2.0,
        max_delay=20.0,
        max_suggested_wait_s=120.0,
    )
    latency = (time.perf_counter() - started) * 1000
    answer = normalise_citations(raw, source_count)
    logger.debug("answer generated", extra=log_data(chars=len(answer), ms=round(latency, 1)))
    return answer, latency


def stream_answer(
    *,
    question: str,
    context: str,
    system_prompt: str | None = None,
    history: Sequence[Any] | None = None,
    source_count: int = 0,
    model: BaseChatModel | None = None,
    model_settings: dict[str, Any] | None = None,
) -> tuple[AsyncIterator[Any], dict[str, str | None]]:
    """
    Answer fragments as they arrive, plus the refusal box for this call.

    Returns ``(iterator, refuse)``: the caller iterates the pieces (str pieces;
    dicts are retry notices) and reads ``refuse["refusal"]`` once the stream ends
    to explain an *empty* completion (a guardrailed model declining to answer).
    Citations are *not* rewritten mid-stream (that would flicker); the caller
    normalises the concatenated text once at the end and the UI re-renders.
    """
    if source_count == 0:

        async def _no_context() -> AsyncIterator[Any]:
            yield prompts.NO_CONTEXT_ANSWER

        return _no_context(), {"refusal": None}

    chat = model or get_chat_model(streaming=True, **(model_settings or {}))
    chain, refuse = build_streaming_answer_chain(model=chat, with_history=bool(history))
    payload = {
        "question": question,
        "context": context,
        "system_prompt": system_prompt or prompts.DEFAULT_SYSTEM_PROMPT,
        "history": list(history or []),
    }

    async def _pieces():
        first = True
        async for piece in chain.astream(payload):
            piece = piece if isinstance(piece, str) else _chunk_text(piece)
            if not piece:
                continue
            if first:
                piece = _strip_leading_filler(piece)
                first = False
            if piece:
                yield piece

    async def _run() -> AsyncIterator[Any]:
        async for item in _stream_with_retry(_pieces, what="chat generation"):
            yield item

    return _run(), refuse


def _normalise_route(text: str) -> str:
    """Map a router reply to one of the three modes (default: retrieve)."""
    lowered = (text or "").lower()
    for mode in ("retrieve", "direct", "clarify"):
        if mode in lowered:
            return mode
    return "retrieve"


class RouteDecision(BaseModel):
    """Typed routing verdict (LangChain ``with_structured_output`` target)."""

    mode: Literal["retrieve", "direct", "clarify"] = Field(
        description="retrieve = needs saved pages; direct = answer from model/history; clarify = ask back"
    )


async def route_query(question: str, history: Sequence[Any] | None = None, *, provider: str | None = None) -> str:
    """
    Decide how to answer: ``retrieve`` / ``direct`` / ``clarify``.

    Uses LangChain structured output (the framework-native router) and falls back
    to a one-word parse, then to ``retrieve`` - the safe default is the original
    always-retrieve behaviour, so a broken router never makes the assistant answer
    from stale knowledge. ``provider`` routes the (cheap) router call through the
    same arm as the answer, so a question answered by Ollama is also *routed* by
    Ollama rather than waiting on a Gemini call the user is trying to avoid.
    """
    turns = _render_history(history or [], previous_summary=None, max_turns=4)
    chain = build_router_chain(model=get_chat_model(provider=provider, temperature=0.0, max_tokens=32, fast=True))
    try:
        decision = await chain.with_structured_output(RouteDecision).ainvoke(
            {"history": turns, "question": question}
        )
        route = decision.mode
    except Exception as exc:  # noqa: BLE001 - structured output is provider-dependent
        logger.debug("structured routing unavailable; trying text parse", extra=log_data(error=str(exc)[:160]))
        try:
            text_chain = chain | StrOutputParser() | RunnableLambda(lambda t: _one_line(t, limit=40).lower())
            route = _normalise_route(await text_chain.ainvoke({"history": turns, "question": question}))
        except Exception as exc2:  # noqa: BLE001
            logger.debug("routing skipped", extra=log_data(error=str(exc2)[:160]))
            return "retrieve"
    logger.debug("query routed", extra=log_data(route=route, question=question[:80]))
    return route


async def answer_direct(
    *,
    question: str,
    system_prompt: str | None = None,
    history: Sequence[Any] | None = None,
    model: BaseChatModel | None = None,
    model_settings: dict[str, Any] | None = None,
) -> tuple[str, float]:
    """Non-grounded chat answer (direct mode). Returns ``(answer, latency_ms)``."""
    import time

    chat = model or get_chat_model(**(model_settings or {}))
    chain, _refuse = build_direct_chain(model=chat)
    started = time.perf_counter()
    payload = {
        "question": question,
        "system_prompt": system_prompt or prompts.DIRECT_SYSTEM_PROMPT,
        "history": list(history or []),
    }
    raw = await await_with_retry(
        lambda: chain.ainvoke(payload),
        attempts=3,
        what="direct chat generation",
        base_delay=2.0,
        max_delay=20.0,
        max_suggested_wait_s=120.0,
    )
    latency = (time.perf_counter() - started) * 1000
    return raw, latency


def stream_direct(
    *,
    question: str,
    system_prompt: str | None = None,
    history: Sequence[Any] | None = None,
    model: BaseChatModel | None = None,
    model_settings: dict[str, Any] | None = None,
) -> tuple[AsyncIterator[Any], dict[str, str | None]]:
    """Direct (non-grounded) answer token by token: ``(iterator, refusal_box)``."""
    chat = model or get_chat_model(streaming=True, **(model_settings or {}))
    chain, refuse = build_streaming_direct_chain(model=chat)
    payload = {
        "question": question,
        "system_prompt": system_prompt or prompts.DIRECT_SYSTEM_PROMPT,
        "history": list(history or []),
    }

    async def _pieces():
        first = True
        async for piece in chain.astream(payload):
            piece = piece if isinstance(piece, str) else _chunk_text(piece)
            if not piece:
                continue
            if first:
                piece = _strip_leading_filler(piece)
                first = False
            if piece:
                yield piece

    async def _run() -> AsyncIterator[Any]:
        async for item in _stream_with_retry(_pieces, what="direct chat generation"):
            yield item

    return _run(), refuse


async def condense_query(
    question: str, history: Sequence[Any], *, previous_summary: str | None = None, provider: str | None = None
) -> str:
    """
    Rewrite ``question`` into a standalone query. Returns the original on any
    error - a mildly worse query is far better than a failed request. ``provider``
    keeps the rewrite on the same arm as the answer.
    """
    if not history:
        return question
    turns = _render_history(history, previous_summary=previous_summary, max_turns=6)
    if not turns:
        return question
    try:
        chat = get_chat_model(provider=provider, temperature=0.0, max_tokens=256, fast=True)
        rewritten = await build_condense_chain(model=chat).ainvoke({"history": turns, "question": question})
    except Exception as exc:  # noqa: BLE001 - optional quality step
        logger.debug("query condensation skipped", extra=log_data(error=str(exc)[:160]))
        return question
    if not rewritten or len(rewritten.split()) < 2:
        return question
    if rewritten.strip().lower() == question.strip().lower():
        return question
    logger.debug("query rewritten for retrieval", extra=log_data(before=question[:80], after=rewritten[:80]))
    return rewritten


def build_hyde_chain(model: BaseChatModel | None = None) -> Runnable[dict[str, Any], str]:
    """Question -> hypothetical answer passage for embedding (U-RAG-04)."""
    chat = model or get_chat_model(temperature=0.0, max_tokens=192, fast=True)
    return (
        prompts.HYDE_PROMPT
        | chat
        | StrOutputParser()
        | RunnableLambda(lambda text: _one_line(text, limit=600))
    )


async def hyde_query(question: str, *, provider: str | None = None) -> str:
    """
    Expand a question into a hypothetical passage to embed (HyDE).

    Returns the original question on any failure or implausible output -
    expansion is an optional quality step, never a hard dependency.
    """
    try:
        chat = get_chat_model(provider=provider, temperature=0.0, max_tokens=192, fast=True)
        passage = await build_hyde_chain(model=chat).ainvoke({"question": question})
    except Exception as exc:  # noqa: BLE001 - optional quality step
        logger.debug("hyde expansion skipped", extra=log_data(error=str(exc)[:160]))
        return question
    if not passage or len(passage.split()) < 4:
        return question
    logger.debug("hyde expansion generated", extra=log_data(question=question[:80], passage=passage[:80]))
    return passage


async def suggest_followups(question: str, answer: str, sources: Sequence[dict[str, Any]], *, provider: str | None = None) -> list[str]:
    """Best-effort follow-up chips (empty list when not available)."""
    if not answer or answer.startswith("I could not find anything"):
        return []
    lines = "\n".join(
        f"- {src.get('title', '')} ({src.get('heading_path') or 'no section'})" for src in list(sources)[:6]
    )
    try:
        chat = get_chat_model(provider=provider, temperature=0.3, max_tokens=512, fast=True)
        return await build_suggestions_chain(model=chat).ainvoke(
            {"question": question, "answer": answer[:2500], "sources": lines or "-"}
        )
    except Exception as exc:  # noqa: BLE001
        logger.debug("follow-up suggestions skipped", extra=log_data(error=str(exc)[:160]))
        return []


async def summarize_turns(previous: str, turns: str) -> str:
    """Roll older turns into a compact summary (long-thread memory)."""
    try:
        return await build_summary_chain().ainvoke({"previous": previous or "(none)", "turns": turns})
    except Exception as exc:  # noqa: BLE001
        logger.debug("summary skipped", extra=log_data(error=str(exc)[:160]))
        return previous or ""


# --------------------------------------------------------------------------- #
# formatting helpers
# --------------------------------------------------------------------------- #


def _one_line(text: str, *, limit: int) -> str:
    line = re.sub(r"\s+", " ", (text or "").strip()).strip().strip('"').strip("'")
    line = re.sub(r"^(?:Title|Query)\s*[:\-]\s*", "", line, flags=re.I)
    return line[:limit]


def _render_history(history: Sequence[Any], *, previous_summary: str | None, max_turns: int) -> str:
    """Render LangChain messages (plus optional rolling summary) as plain text."""
    parts: list[str] = []
    if previous_summary:
        parts.append(f"[Earlier conversation summary]\n{previous_summary}")
    for message in list(history)[-max_turns:]:
        role = getattr(message, "type", None) or type(message).__name__
        role = {"human": "User", "ai": "Assistant"}.get(str(role), str(role))
        content = _chunk_text(message)
        if content:
            parts.append(f"{role}: {content[:900]}")
    return "\n\n".join(parts)
