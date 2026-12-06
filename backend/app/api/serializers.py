"""
ORM -> API payload helpers.

Kept in one module so list/detail/POST endpoints cannot disagree about what a
``Document`` looks like on the wire (the classic source of "field present in one
endpoint, missing in another" frontend bugs).
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from app.models import Collection, Conversation, Document, DocumentChunk, IngestionJob, Message, SavedView
from app.utils.text import truncate


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if isinstance(value, datetime) else None


def document_payload(
    document: Document,
    *,
    job: IngestionJob | None = None,
    include_stats: bool = False,
    collection_ids: list[str] | None = None,
) -> dict[str, Any]:
    metadata = dict(document.extra_metadata or {})
    return {
        "id": document.id,
        "url": document.url,
        "normalized_url": document.normalized_url,
        "title": document.title,
        "description": document.description,
        "site_name": document.site_name,
        "author": document.author,
        "language": document.language,
        "source": document.source,
        "ingestion_status": document.ingestion_status,
        "error_message": document.error_message,
        "chunk_count": document.chunk_count,
        "word_count": document.word_count,
        "char_count": document.char_count,
        "reading_minutes": document.reading_minutes,
        "tags": [str(t) for t in (metadata.get("tags") or [])],
        "starred": bool(getattr(document, "starred", False)),
        "collection_id": str(document.collection_id) if getattr(document, "collection_id", None) else None,
        # All memberships (move/copy): explicit batch value wins; else the
        # legacy primary pointer is the only membership we know about.
        "collection_ids": (
            list(collection_ids)
            if collection_ids is not None
            else ([str(document.collection_id)] if getattr(document, "collection_id", None) else [])
        ),
        "created_at": document.created_at,
        "updated_at": document.updated_at,
        "deleted_at": document.deleted_at,
        "job": job_payload(job) if job is not None else None,
        **({"extraction_stats": document.extraction_stats, "metadata": metadata} if include_stats else {}),
    }


def job_payload(job: IngestionJob, *, document: Document | None = None) -> dict[str, Any]:
    """
    One ingestion job.

    ``document`` is optional but strongly recommended: a job row on its own only
    carries a UUID, and the dashboard then had to render "local" (the hostname
    fallback) for every row because there was no title or URL to show. The
    nested ``document_payload`` call passes ``job`` without ``document`` because
    the document is already the outer object there.
    """
    total = job.total_chunks or 0
    done = (job.embedded_chunks or 0) + (job.failed_chunks or 0)
    payload = {
        "id": job.id,
        "document_id": job.document_id,
        "status": job.status,
        "total_chunks": total,
        "embedded_chunks": job.embedded_chunks or 0,
        "failed_chunks": job.failed_chunks or 0,
        "percent": round(100.0 * done / total, 1) if total else 0.0,
        "started_at": job.started_at,
        "finished_at": job.finished_at,
        "duration_ms": job.duration_ms,
        "error_message": job.error_message,
        "error_details": job.error_details or [],
        "options": job.options or {},
        "created_at": job.created_at,
    }
    if document is not None:
        payload["title"] = document.title
        payload["url"] = document.url
        payload["source"] = document.source
    return payload


def job_status_payload(job: IngestionJob) -> dict[str, Any]:
    """``GET /api/ingest/status/{job_id}`` shape (includes progress + ETA)."""
    total = job.total_chunks or 0
    embedded = job.embedded_chunks or 0
    failed = job.failed_chunks or 0
    done = embedded + failed
    percent = round(100.0 * done / total, 1) if total else 0.0

    eta: float | None = None
    if job.status == "running" and embedded > 0 and total > done:
        elapsed = (
            (datetime.now(job.started_at.tzinfo) - job.started_at).total_seconds() if job.started_at else 0.0
        )
        if elapsed > 0:
            eta = round(max(0.0, (elapsed / embedded) * (total - done)), 1)

    return {
        "job_id": job.id,
        "document_id": job.document_id,
        "status": job.status,
        "progress": {
            "total": total,
            "embedded": embedded,
            "failed": failed,
            "percent": percent,
            "eta_seconds": eta,
        },
        "started_at": job.started_at,
        "finished_at": job.finished_at,
        "duration_ms": job.duration_ms,
        "error_message": job.error_message,
        "error_details": job.error_details or [],
        "options": job.options or {},
    }


def chunk_payload(chunk: DocumentChunk, *, include_content: bool = True) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "id": chunk.id,
        "chunk_index": chunk.chunk_index,
        "heading_path": chunk.heading_path,
        "block_type": chunk.block_type,
        "token_estimate": chunk.token_estimate,
        "char_count": chunk.char_count,
        "has_embedding": chunk.embedding is not None,
    }
    if include_content:
        payload["content"] = chunk.content
    return payload


def conversation_payload(conversation: Conversation, *, include_prompt: bool = True) -> dict[str, Any]:
    return {
        "id": conversation.id,
        "title": conversation.title,
        "preview": conversation.preview,
        "status": conversation.status,
        "pinned": bool(conversation.pinned),
        "model": conversation.model,
        "temperature": conversation.temperature,
        "max_tokens": conversation.max_tokens,
        "top_p": conversation.top_p,
        "system_prompt": conversation.system_prompt if include_prompt else None,
        "retrieval_overrides": conversation.retrieval_overrides or {},
        "message_count": conversation.message_count or 0,
        "last_message_at": conversation.last_message_at,
        "created_at": conversation.created_at,
        "updated_at": conversation.updated_at,
    }


def message_payload(message: Message) -> dict[str, Any]:
    return {
        "id": message.id,
        "conversation_id": message.conversation_id,
        "role": message.role,
        "content": message.content,
        "status": message.status,
        "model": message.model,
        "created_at": message.created_at,
        "latency_ms": message.latency_ms,
        "token_count": message.token_count or 0,
        "sources": message.sources or [],
        "retrieval_meta": message.retrieval_meta or {},
        "error_message": message.error_message,
        "feedback": getattr(message, "feedback", None),
        "feedback_note": getattr(message, "feedback_note", None),
        "feedback_at": getattr(message, "feedback_at", None),
    }


def collection_payload(collection: Collection, *, document_count: int = 0) -> dict[str, Any]:
    return {
        "id": collection.id,
        "name": collection.name,
        "color": collection.color,
        "document_count": int(document_count or 0),
        "created_at": collection.created_at,
        "updated_at": collection.updated_at,
    }


def saved_view_payload(view: SavedView) -> dict[str, Any]:
    return {
        "id": view.id,
        "name": view.name,
        "params": view.params or {},
        "created_at": view.created_at,
        "updated_at": view.updated_at,
    }


def hit_payload(hit: Any, *, include_content: bool = False, query: str = "") -> dict[str, Any]:
    """``RetrievedChunk`` -> search API shape."""
    from app.utils.text import make_snippet

    data = {
        "chunk_id": hit.chunk_id,
        "document_id": hit.document_id,
        "chunk_index": hit.chunk_index,
        "title": hit.title,
        "url": hit.url,
        "heading_path": hit.heading_path,
        "snippet": hit.snippet(query) if hasattr(hit, "snippet") else make_snippet(hit.content, query),
        "similarity": round(float(hit.similarity or 0.0), 4),
        "keyword_score": round(float(hit.keyword_score or 0.0), 4),
        "fused_score": round(float(hit.fused_score or 0.0), 6),
        "rank": hit.rank,
        "rerank_score": hit.rerank_score,
        "matched_by": hit.how,
    }
    if include_content:
        data["content"] = truncate(hit.content, 6000)
    return data
