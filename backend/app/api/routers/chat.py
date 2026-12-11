"""
Chat endpoints: one-shot Q&A and token streaming over Server-Sent Events.

Why SSE (``text/event-stream``) and not WebSockets: the response is a single
one-way stream of text, so a plain HTTP GET/POST stream gives us reconnection
semantics, works through every proxy with ``proxy_buffering off``, needs no
protocol upgrade or session stickiness, and is trivially consumable from the
extension too.

Stream contract (each event is ``data: {json}\\n\\n``)::

    event: status     {"stage": "retrieving", "message": "..."}
    event: sources    {"sources": [...], "debug": {...}}     <- before the answer
    event: meta       {"assistant_message_id": "..."}
    event: token      {"content": "..."}                     <- many
    event: normalized {"content": "<final text w/ fixed citations>"}
    event: done       {"answer": "...", "latency_ms": 1234}
    event: error      {"code": "...", "message": "..."}

Comments (``: ping``) are sent as heartbeats so reverse proxies and Safari do not
close an idle stream during a long generation.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse

from app.api.deps import SessionDep
from app.core.config import settings
from app.core.logging import get_logger
from app.schemas.chat import ChatRequest, ChatResponse
from app.services.rag import service as rag_service

logger = get_logger(__name__)
router = APIRouter(tags=["chat"])


def _sse(event: str, payload: dict[str, Any]) -> str:
    """Serialise one SSE frame. ``ensure_ascii=False`` keeps non-English text readable."""
    body = {"type": event, **payload}
    return f"event: {event}\ndata: {json.dumps(body, ensure_ascii=False, default=str)}\n\n"


@router.post("/chat", response_model=ChatResponse, summary="Ask the knowledge base (non-streaming)")
async def chat(payload: ChatRequest) -> ChatResponse:
    """
    Answer one question. Prefer ``/chat/stream`` in the UI; this endpoint exists
    for scripts, tests and clients that cannot consume streams.
    """
    result = await rag_service.answer_query(
        payload.message,
        conversation_id=str(payload.conversation_id) if payload.conversation_id else None,
        document_ids=[str(d) for d in payload.document_ids] if payload.document_ids else None,
        collection_ids=[str(c) for c in payload.collection_ids] if payload.collection_ids else None,
        chunk_ids=[str(c) for c in payload.chunk_ids] if payload.chunk_ids else None,
        retrieval_overrides=payload.retrieval.model_dump(exclude_none=True) if payload.retrieval else None,
        model=payload.model,
        provider=payload.provider,
    )
    sources = result.sources if payload.include_sources else []
    retrieval = result.retrieval if payload.include_debug else {"strategy": result.retrieval.get("strategy")}
    return ChatResponse(
        answer=result.answer,
        sources=sources,  # type: ignore[arg-type]
        conversation_id=result.conversation_id,
        user_message_id=result.user_message_id,
        assistant_message_id=result.assistant_message_id,
        model=result.model,
        latency_ms=result.latency_ms,
        rewritten_query=result.rewritten_query,
        suggestions=result.suggestions,
        retrieval=retrieval,
        grounded=bool(result.sources),
    )


@router.post("/chat/stream", summary="Ask the knowledge base (SSE token stream)")
async def chat_stream(payload: ChatRequest, request: Request) -> StreamingResponse:
    """
    Streamed variant of ``/api/chat``.

    The RAG generator is pumped through a queue so we can emit heartbeats while
    the model is thinking, and so a client disconnect cancels generation instead of
    leaving a task running.
    """
    return StreamingResponse(
        sse_stream_events(
            request,
            rag_service.stream_query(
                payload.message,
            conversation_id=str(payload.conversation_id) if payload.conversation_id else None,
            model=payload.model,
            provider=payload.provider,
            document_ids=[str(d) for d in payload.document_ids] if payload.document_ids else None,
        collection_ids=[str(c) for c in payload.collection_ids] if payload.collection_ids else None,
            chunk_ids=[str(c) for c in payload.chunk_ids] if payload.chunk_ids else None,
            retrieval_overrides=payload.retrieval.model_dump(exclude_none=True)
            if payload.retrieval
            else None,
        ),
        ),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )


@router.get("/chat/stream", summary="Streamed ask via GET (EventSource-friendly)")
async def chat_stream_get(
    request: Request,
    message: str,
    conversation_id: str | None = None,
) -> StreamingResponse:
    """
    GET variant so a plain ``EventSource`` can consume it (used by the docs page
    and by quick ``curl`` checks). Accepts only ``message`` and ``conversation_id``;
    advanced options (document/chunk scope, model, provider, retrieval overrides)
    require the POST form.
    """
    return StreamingResponse(
        sse_stream_events(request, rag_service.stream_query(message, conversation_id=conversation_id)),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )


SSE_HEADERS = {
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",  # nginx: disable response buffering for this stream
    "X-Content-Type-Options": "nosniff",
}


def _split_delta(text: str, *, size: int = 90) -> list[str]:
    """Break an oversized token delta into UI-friendly frames (<= size chars)."""
    if len(text) <= size:
        return [text] if text else []
    out: list[str] = []
    rest = text
    while len(rest) > size:
        # Prefer cutting at a word boundary so markdown tokens stay intact.
        window = rest[: size + 12]
        cut = max(window.rfind(" "), window.rfind("\n"))
        cut = cut if cut > size // 2 else size
        out.append(rest[: cut + 1])
        rest = rest[cut + 1 :]
    if rest:
        out.append(rest)
    return out


async def sse_stream_events(request: Request, generator: AsyncIterator[dict[str, Any]]) -> AsyncIterator[str]:
    """
    Relay RAG events as SSE frames with heartbeats and disconnect handling.

    A dedicated pump task writes into a queue; this generator only reads. That
    separation is what makes the heartbeat possible (we can emit a comment while
    the model is still thinking) and lets us cancel generation when the browser
    goes away.
    """
    queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(maxsize=256)

    async def pump() -> None:
        try:
            async for event in generator:
                await queue.put(event)
        except asyncio.CancelledError:  # client vanished mid-generation
            logger.debug("stream cancelled by client")
            raise
        except Exception as exc:
            logger.exception("stream failed")
            await queue.put({"type": "error", "code": "stream_failed", "message": str(exc)[:400]})
        finally:
            await queue.put(None)  # sentinel: stream finished

    task = asyncio.create_task(pump(), name="sse-pump")
    try:
        while True:
            try:
                event = await asyncio.wait_for(queue.get(), timeout=max(5, settings.sse_heartbeat_seconds))
            except TimeoutError:
                # Nothing to send: either the client is gone (stop generating, so
                # we stop paying for tokens) or the stream is merely idle (heartbeat).
                if await request.is_disconnected():
                    break
                yield ": ping\n\n"  # SSE comment frame: keeps proxies/browsers awake
                continue
            if event is None:
                break
            event_type = str(event.get("type", "token"))
            if event_type == "token":
                # Providers can hand back one large delta (or several tiny ones);
                # normalising the frame size keeps the UI animation smooth either
                # way without changing semantics for the client.
                for piece in _split_delta(str(event.get("content") or "")):
                    yield _sse("token", {"content": piece})
                continue
            yield _sse(event_type, {k: v for k, v in event.items() if k != "type"})
    finally:
        if not task.done():
            task.cancel()
        # Persist whatever the generator already produced (it does that in its own
        # finally block), then reap the task.
        try:
            await asyncio.wait_for(task, timeout=5)
        except Exception:  # noqa: BLE001 - teardown must never raise into the server
            pass


@router.post("/chat/preview", summary="Retrieval preview for a question (no LLM call)")
async def chat_preview(payload: ChatRequest, session: SessionDep) -> JSONResponse:
    """
    Show *which passages* would be used, before spending tokens on an answer.

    The "Inspect retrieval" button in the UI calls this; it is also the quickest
    way to answer "why is the answer wrong?" (usually: retrieval was wrong).
    """
    from app.services.retrieval.retriever import build_context, retrieve

    outcome = await retrieve(
        payload.message,
        effective_query=payload.message,
        top_k=(
            payload.retrieval.top_k
            if payload.retrieval and payload.retrieval.top_k
            else settings.top_k_results
        ),
        hybrid=payload.retrieval.hybrid
        if payload.retrieval and payload.retrieval.hybrid is not None
        else None,
        use_reranking=payload.retrieval.rerank
        if payload.retrieval and payload.retrieval.rerank is not None
        else None,
        document_ids=[str(d) for d in payload.document_ids] if payload.document_ids else None,
        collection_ids=[str(c) for c in payload.collection_ids] if payload.collection_ids else None,
        chunk_ids=[str(c) for c in payload.chunk_ids] if payload.chunk_ids else None,
    )
    return JSONResponse(
        {
            "query": payload.message,
            "effective_query": outcome.effective_query,
            "strategy": outcome.strategy,
            "count": len(outcome.hits),
            "timing_ms": outcome.timing.as_dict(),
            "notes": outcome.notes,
            "context_preview": build_context(outcome.hits)[:4000],
            "context_chars": len(build_context(outcome.hits)),
            "hits": [
                {
                    "title": hit.title,
                    "url": hit.url,
                    "heading_path": hit.heading_path,
                    "chunk_index": hit.chunk_index,
                    "similarity": round(hit.similarity, 4),
                    "keyword_score": round(hit.keyword_score, 4),
                    "fused_score": round(hit.fused_score, 6),
                    "matched_by": hit.how,
                    "rerank_score": hit.rerank_score,
                    "snippet": hit.snippet(payload.message),
                }
                for hit in outcome.hits
            ],
        }
    )
