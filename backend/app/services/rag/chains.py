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
from typing import Any

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.output_parsers import StrOutputParser
from langchain_core.runnables import Runnable, RunnableLambda

from app.core.logging import get_logger, log_data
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
) -> Runnable[dict[str, Any], str]:
    """Same chain, but token-wise: ``async for piece in chain.ainvoke``."""
    chat = model or get_chat_model(streaming=True)
    prompt = prompts.ANSWER_PROMPT

    def _prepare(payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "system_prompt": (payload.get("system_prompt") or prompts.DEFAULT_SYSTEM_PROMPT).strip(),
            "history": list(payload.get("history") or []) if with_history else [],
            "context": payload.get("context") or "(no passages retrieved)",
            "question": payload.get("question") or "",
        }

    return _prepare | prompt | chat | StrOutputParser()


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


# --------------------------------------------------------------------------- #
# execution helpers
# --------------------------------------------------------------------------- #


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
    raw = await chain.ainvoke(
        {
            "question": question,
            "context": context,
            "system_prompt": system_prompt or prompts.DEFAULT_SYSTEM_PROMPT,
            "history": list(history or []),
        }
    )
    latency = (time.perf_counter() - started) * 1000
    answer = normalise_citations(raw, source_count)
    logger.debug("answer generated", extra=log_data(chars=len(answer), ms=round(latency, 1)))
    return answer, latency


async def stream_answer(
    *,
    question: str,
    context: str,
    system_prompt: str | None = None,
    history: Sequence[Any] | None = None,
    source_count: int = 0,
    model: BaseChatModel | None = None,
    model_settings: dict[str, Any] | None = None,
) -> AsyncIterator[str]:
    """
    Yield answer fragments as they arrive.

    Citations are *not* rewritten mid-stream (that would flicker); the caller
    normalises the concatenated text once at the end and the UI re-renders.
    """
    if source_count == 0:
        yield prompts.NO_CONTEXT_ANSWER
        return
    chat = model or get_chat_model(streaming=True, **(model_settings or {}))
    chain = build_streaming_answer_chain(model=chat, with_history=bool(history))
    first = True
    async for piece in chain.astream(
        {
            "question": question,
            "context": context,
            "system_prompt": system_prompt or prompts.DEFAULT_SYSTEM_PROMPT,
            "history": list(history or []),
        }
    ):
        piece = piece if isinstance(piece, str) else _chunk_text(piece)
        if not piece:
            continue
        if first:
            piece = _strip_leading_filler(piece)
            first = False
        if piece:
            yield piece


async def condense_query(
    question: str, history: Sequence[Any], *, previous_summary: str | None = None
) -> str:
    """
    Rewrite ``question`` into a standalone query. Returns the original on any
    error - a mildly worse query is far better than a failed request.
    """
    if not history:
        return question
    turns = _render_history(history, previous_summary=previous_summary, max_turns=6)
    if not turns:
        return question
    try:
        rewritten = await build_condense_chain().ainvoke({"history": turns, "question": question})
    except Exception as exc:  # noqa: BLE001 - optional quality step
        logger.debug("query condensation skipped", extra=log_data(error=str(exc)[:160]))
        return question
    if not rewritten or len(rewritten.split()) < 2:
        return question
    if rewritten.strip().lower() == question.strip().lower():
        return question
    logger.debug("query rewritten for retrieval", extra=log_data(before=question[:80], after=rewritten[:80]))
    return rewritten


async def suggest_followups(question: str, answer: str, sources: Sequence[dict[str, Any]]) -> list[str]:
    """Best-effort follow-up chips (empty list when not available)."""
    if not answer or answer.startswith("I could not find anything"):
        return []
    lines = "\n".join(
        f"- {src.get('title', '')} ({src.get('heading_path') or 'no section'})" for src in list(sources)[:6]
    )
    try:
        return await build_suggestions_chain().ainvoke(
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
