"""
Conversation endpoints (``/api/conversations``).

Beyond plain CRUD, three things make the feature actually usable:

* **PATCH merges retrieval overrides** instead of replacing them, so the settings
  panel can save one control at a time (the MVP clobbered the whole object).
* **Streaming + non-streaming chat scoped to a thread** are aliases of
  ``/api/chat`` with the conversation id pre-filled, which keeps one RAG code path.
* **Export** (markdown/JSON) turns a thread into something you can keep; the MVP
  had no way to get work out of it.
"""

from __future__ import annotations

import json as jsonlib
import uuid
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Query, Request, Response, status
from fastapi.responses import PlainTextResponse, StreamingResponse

from app.api.deps import SessionDep
from app.api.routers.chat import SSE_HEADERS, sse_stream_events
from app.api.serializers import conversation_payload, message_payload
from app.core.exceptions import NotFoundError, ValidationError
from app.models import MessageRole
from app.schemas.chat import ChatRequest
from app.schemas.conversation import (
    ConversationCreate,
    ConversationListResponse,
    ConversationResponse,
    ConversationUpdate,
    MessageListResponse,
    MessageResponse,
)
from app.services import conversations as conversation_repo
from app.services.rag import service as rag_service

router = APIRouter(prefix="/conversations", tags=["conversations"])


@router.post(
    "",
    response_model=ConversationResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create a conversation",
)
def create_conversation(payload: ConversationCreate, session: SessionDep) -> ConversationResponse:
    conversation = conversation_repo.create(session, **payload.model_dump(exclude_none=True))
    session.commit()
    return ConversationResponse(**conversation_payload(conversation))  # type: ignore[arg-type]


@router.get("", response_model=ConversationListResponse, summary="List conversations")
def list_conversations(
    session: SessionDep,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    status_filter: str = Query("active", alias="status", pattern="^(active|archived|all)$"),
    q: str | None = Query(None, max_length=200),
) -> ConversationListResponse:
    items, total = conversation_repo.list_conversations(
        session, limit=limit, offset=offset, status=status_filter, query=q
    )
    return ConversationListResponse(
        items=[conversation_payload(c) for c in items],  # type: ignore[arg-type]
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/{conversation_id}", response_model=ConversationResponse, summary="One conversation")
def get_conversation(conversation_id: uuid.UUID, session: SessionDep) -> ConversationResponse:
    conversation = conversation_repo.get(session, conversation_id)
    if conversation is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    return ConversationResponse(**conversation_payload(conversation))  # type: ignore[arg-type]


@router.patch(
    "/{conversation_id}",
    response_model=ConversationResponse,
    summary="Update settings / merge retrieval overrides",
)
def update_conversation(
    conversation_id: uuid.UUID, payload: ConversationUpdate, session: SessionDep
) -> ConversationResponse:
    conversation = conversation_repo.update(session, conversation_id, **payload.model_dump(exclude_none=True))
    if conversation is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    return ConversationResponse(**conversation_payload(conversation))  # type: ignore[arg-type]


@router.delete("/{conversation_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Delete a conversation")
def delete_conversation(conversation_id: uuid.UUID, session: SessionDep, response: Response) -> None:
    if not conversation_repo.delete(session, conversation_id):
        raise NotFoundError(f"Conversation {conversation_id} not found")
    response.status_code = status.HTTP_204_NO_CONTENT


# --------------------------------------------------------------------------- #
# messages
# --------------------------------------------------------------------------- #


@router.get("/{conversation_id}/messages", response_model=MessageListResponse, summary="Messages in a thread")
def list_messages(
    conversation_id: uuid.UUID,
    session: SessionDep,
    limit: int = Query(200, ge=1, le=1000),
    order: str = Query("asc", pattern="^(asc|desc)$"),
) -> MessageListResponse:
    conversation = conversation_repo.get(session, conversation_id)
    if conversation is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    messages = conversation_repo.get_messages(session, conversation_id, limit=limit, order=order)
    return MessageListResponse(
        items=[message_payload(message) for message in messages],  # type: ignore[arg-type]
        conversation=conversation_payload(conversation),  # type: ignore[arg-type]
        count=len(messages),
    )


@router.post(
    "/{conversation_id}/messages",
    response_model=MessageResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Append a raw message (no retrieval/generation)",
)
def add_message(conversation_id: uuid.UUID, payload: dict[str, Any], session: SessionDep) -> MessageResponse:
    """
    Used by import/restore flows and tests. Does NOT call the model - for a real
    question use ``POST /api/chat`` with this ``conversation_id``.
    """
    role = str(payload.get("role") or "user")
    content = str(payload.get("content") or "")
    if role not in {r.value for r in MessageRole}:
        raise ValidationError(f"role must be one of {[r.value for r in MessageRole]}")
    if not content.strip():
        raise ValidationError("content must not be blank")
    message = conversation_repo.add_message(
        session,
        conversation_id,
        role=role,
        content=content,
        sources=payload.get("sources") or [],
    )
    if message is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    return MessageResponse(**message_payload(message))  # type: ignore[arg-type]


@router.delete("/{conversation_id}/messages", summary="Clear the thread (keeps settings)")
def clear_messages(conversation_id: uuid.UUID, session: SessionDep) -> dict[str, Any]:
    if not conversation_repo.clear_messages(session, conversation_id):
        raise NotFoundError(f"Conversation {conversation_id} not found")
    return {"status": "cleared", "conversation_id": str(conversation_id)}


@router.delete(
    "/{conversation_id}/messages/{message_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete one message",
)
def delete_message(
    conversation_id: uuid.UUID, message_id: uuid.UUID, session: SessionDep, response: Response
) -> None:
    if not conversation_repo.delete_message(session, message_id):
        raise NotFoundError(f"Message {message_id} not found")
    response.status_code = status.HTTP_204_NO_CONTENT


# --------------------------------------------------------------------------- #
# export
# --------------------------------------------------------------------------- #


@router.get("/{conversation_id}/export", summary="Export the thread as markdown or JSON")
def export_conversation(
    conversation_id: uuid.UUID,
    session: SessionDep,
    format: str = Query("markdown", pattern="^(markdown|md|json)$"),
    include_sources: bool = True,
) -> Response:
    conversation = conversation_repo.get(session, conversation_id)
    if conversation is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    safe_name = "".join(
        ch if ch.isalnum() or ch in "-_" else "-" for ch in (conversation.title or "conversation")
    )[:60]

    if format in {"markdown", "md"}:
        body = (
            conversation_repo.export_markdown(session, conversation_id, include_sources=include_sources) or ""
        )
        return PlainTextResponse(
            body,
            media_type="text/markdown; charset=utf-8",
            headers={"content-disposition": f'attachment; filename="{safe_name}.md"'},
        )

    messages = conversation_repo.get_messages(session, conversation_id, limit=1000)
    payload = {
        "conversation": conversation_payload(conversation),
        "messages": [message_payload(message) for message in messages],
        "exported_at": datetime.now(UTC).isoformat(),
    }
    return Response(
        jsonlib.dumps(payload, ensure_ascii=False, indent=2, default=str),
        media_type="application/json",
        headers={"content-disposition": f'attachment; filename="{safe_name}.json"'},
    )


@router.post("/{conversation_id}/title", summary="Regenerate the thread title with the model")
async def regenerate_title(conversation_id: uuid.UUID, session: SessionDep) -> dict[str, Any]:
    conversation = conversation_repo.get(session, conversation_id)
    if conversation is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    first_question = next(
        (
            m.content
            for m in conversation_repo.get_messages(session, conversation_id, limit=50)
            if m.role == "user"
        ),
        None,
    )
    if not first_question:
        return {"title": conversation.title, "changed": False}
    title = await rag_service.generate_title(first_question) or conversation_repo.auto_title(first_question)
    conversation_repo.update(session, conversation_id, title=title[:512])
    return {"title": title, "changed": title != conversation.title}


# --------------------------------------------------------------------------- #
# chat scoped to this conversation (aliases of /api/chat*)
# --------------------------------------------------------------------------- #


@router.post("/{conversation_id}/chat", summary="Ask within this conversation (non-streaming)")
async def conversation_chat(
    conversation_id: uuid.UUID, payload: ChatRequest, session: SessionDep
) -> dict[str, Any]:
    if conversation_repo.get(session, conversation_id) is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    result = await rag_service.answer_query(
        payload.message,
        conversation_id=str(conversation_id),
        document_ids=[str(d) for d in payload.document_ids] if payload.document_ids else None,
        chunk_ids=[str(c) for c in payload.chunk_ids] if payload.chunk_ids else None,
        retrieval_overrides=payload.retrieval.model_dump(exclude_none=True) if payload.retrieval else None,
        model=payload.model,
        provider=payload.provider,
    )
    return {
        "answer": result.answer,
        "sources": result.sources,
        "conversation_id": result.conversation_id,
        "user_message_id": result.user_message_id,
        "assistant_message_id": result.assistant_message_id,
        "model": result.model,
        "latency_ms": result.latency_ms,
        "rewritten_query": result.rewritten_query,
        "suggestions": result.suggestions,
        "retrieval": result.retrieval,
        "grounded": bool(result.sources),
    }


@router.post("/{conversation_id}/chat/stream", summary="Ask within this conversation (SSE stream)")
async def conversation_chat_stream(
    conversation_id: uuid.UUID, payload: ChatRequest, request: Request, session: SessionDep
) -> StreamingResponse:
    if conversation_repo.get(session, conversation_id) is None:
        raise NotFoundError(f"Conversation {conversation_id} not found")
    generator = rag_service.stream_query(
        payload.message,
        conversation_id=str(conversation_id),
        document_ids=[str(d) for d in payload.document_ids] if payload.document_ids else None,
        chunk_ids=[str(c) for c in payload.chunk_ids] if payload.chunk_ids else None,
        retrieval_overrides=payload.retrieval.model_dump(exclude_none=True) if payload.retrieval else None,
        model=payload.model,
        provider=payload.provider,
    )
    return StreamingResponse(
        sse_stream_events(request, generator),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )
