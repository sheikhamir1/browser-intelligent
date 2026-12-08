"""
Document repository: all ``documents``/``document_chunks`` persistence lives here.

Kept as plain functions taking a ``Session`` so the same code runs from a sync
request handler (``Depends(get_db)``) and from async code through
``await db_call(...)`` - one implementation, two execution contexts, and easy to
unit-test with an in-memory session.

Every read that the list endpoints perform uses SQL-side aggregation
(``count()``, ``max()``, ``ILIKE``) rather than filtering in Python: a personal
knowledge base can hold tens of thousands of chunks and the UI must stay
instant.
"""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import Text, and_, case, cast, delete, func, literal, or_, select, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, selectinload

from app.core.config import settings
from app.core.logging import get_logger, log_data
from app.models import AuditEvent, Document, DocumentChunk, DocumentCollection, IngestionJob, IngestionStatus, JobStatus
from app.utils.text import clean_text, count_words, reading_time_minutes
from app.utils.url import normalize_url

logger = get_logger(__name__)


@dataclass
class DocumentPage:
    items: list[Document]
    total: int
    limit: int
    offset: int

    def as_dict(self) -> dict[str, Any]:
        return {"total": self.total, "limit": self.limit, "offset": self.offset, "count": len(self.items)}


def hash_content(text: str) -> str:
    """Content fingerprint of the *extracted* text (whitespace/case normalised)."""
    normalised = " ".join(clean_text(text or "").lower().split())
    return hashlib.sha256(normalised.encode("utf-8")).hexdigest()


def find_by_url(session: Session, url: str) -> Document | None:
    """Exact match on the normalised URL (the dedupe key)."""
    normalized = normalize_url(url)
    if not normalized:
        return None
    return session.scalar(select(Document).where(Document.normalized_url == normalized))


def find_by_hash(session: Session, content_hash: str) -> Document | None:
    return session.scalar(
        select(Document).where(Document.content_hash == content_hash).order_by(Document.created_at.desc())
    )


def get(
    session: Session,
    document_id: str | uuid.UUID,
    *,
    with_chunks: bool = False,
    include_deleted: bool = False,
) -> Document | None:
    stmt = select(Document).where(Document.id == _as_uuid(document_id))
    if not include_deleted:
        stmt = stmt.where(Document.deleted_at.is_(None))
    if with_chunks:
        stmt = stmt.options(selectinload(Document.chunks))
    return session.scalar(stmt)


def list_documents(
    session: Session,
    *,
    limit: int = 50,
    offset: int = 0,
    query: str | None = None,
    status: str | None = None,
    sort: str = "newest",
    tags: Sequence[str] | None = None,
    deleted: bool = False,
    starred: bool | None = None,
    collection_id: str | uuid.UUID | None = None,
    unfiled: bool = False,
) -> DocumentPage:
    """
    Paginated library listing with optional text filter and status facet.

    ``query`` matches title/url/description via ``ILIKE``. Trigram indexing is not
    required here: title/url scans on a personal corpus (thousands of rows) are
    sub-millisecond, and full-text search belongs to ``/api/search``.

    ``tags`` is a *containment* filter, not a substring match: asking for ``ml``
    returns documents tagged exactly "ml" and not "html". Multiple tags are ANDed
    (the way a facet UI narrows a list).
    """
    conditions = [
        Document.deleted_at.is_not(None) if deleted else Document.deleted_at.is_(None)
    ]
    if tags:
        tags_json = cast(Document.extra_metadata["tags"], JSONB)
        for tag in list(tags)[:10]:
            clean = str(tag).strip()
            if clean:
                conditions.append(tags_json.op("@>")(func.jsonb_build_array(literal(clean))))
    if query:
        pattern = f"%{query.strip()}%"
        conditions.append(
            or_(
                Document.title.ilike(pattern),
                Document.url.ilike(pattern),
                Document.site_name.ilike(pattern),
                Document.description.ilike(pattern),
                # tags are a JSONB array; cast to text so "ml" matches ["ml","rag"].
                cast(Document.extra_metadata["tags"], Text).ilike(pattern),
            )
        )
    if status and status != "all":
        conditions.append(Document.ingestion_status == status)
    # F-UX-10/03 organisation filters (additive: absent params change nothing).
    # Collection membership is many-to-many (move/copy): filter via the join
    # table so a copied document shows under every collection it belongs to.
    if starred is not None:
        conditions.append(Document.starred.is_(starred) if hasattr(Document.starred, "is_") else Document.starred == starred)
    if collection_id is not None:
        member_ids = select(DocumentCollection.document_id).where(
            DocumentCollection.collection_id == _as_uuid(collection_id)
        )
        conditions.append(Document.id.in_(member_ids))
    elif unfiled:
        member_ids = select(DocumentCollection.document_id)
        conditions.append(~Document.id.in_(member_ids))
        conditions.append(Document.collection_id.is_(None))

    where = and_(*conditions) if conditions else literal(True)
    total = session.scalar(select(func.count()).select_from(Document).where(where)) or 0

    order_map = {
        "newest": Document.created_at.desc(),
        "oldest": Document.created_at.asc(),
        "title": Document.title.asc(),
        "chunks": Document.chunk_count.desc(),
        "words": Document.word_count.desc(),
    }
    # "starred" (F-UX-10): starred first, then newest - the one sort that needs
    # a two-key ORDER BY, so it is spelled out rather than squeezed into the map.
    order_clause = (
        (Document.starred.desc(), Document.created_at.desc())
        if sort == "starred"
        else (order_map.get(sort, Document.created_at.desc()),)
    )

    rows = (
        session.scalars(
            select(Document).where(where).order_by(*order_clause).limit(max(1, limit)).offset(max(0, offset))
        )
        .unique()
        .all()
    )
    return DocumentPage(items=list(rows), total=int(total), limit=limit, offset=offset)


def status_counts(session: Session) -> dict[str, int]:
    rows = session.execute(
        select(Document.ingestion_status, func.count())
        .where(Document.deleted_at.is_(None))
        .group_by(Document.ingestion_status)
    ).all()
    return {status: int(count) for status, count in rows}


def stats(session: Session) -> dict[str, Any]:
    """Aggregate numbers for the dashboard (single pass, no N+1)."""
    doc_row = session.execute(
        select(
            func.count(Document.id),
            func.coalesce(func.sum(Document.chunk_count), 0),
            func.coalesce(func.sum(Document.word_count), 0),
            func.max(Document.created_at),
        )
        .where(Document.deleted_at.is_(None))
    ).one()
    chunk_row = session.execute(
        select(
            func.count(DocumentChunk.id),
            func.count(DocumentChunk.embedding),
            func.coalesce(func.avg(DocumentChunk.token_estimate), 0),
        )
        .join(Document, Document.id == DocumentChunk.document_id)
        .where(Document.deleted_at.is_(None))
    ).one()
    trashed = session.scalar(
        select(func.count(Document.id)).where(Document.deleted_at.is_not(None))
    ) or 0
    starred_count = (
        session.scalar(
            select(func.count(Document.id)).where(Document.deleted_at.is_(None), Document.starred.is_(True))
        )
        or 0
    )
    job_row = session.execute(
        select(
            func.count(IngestionJob.id),
            func.coalesce(func.sum(case((IngestionJob.status == JobStatus.FAILED.value, 1), else_=0)), 0),
        )
    ).one()
    return {
        "documents": int(doc_row[0] or 0),
        "documents_chunks_total": int(doc_row[1] or 0),
        "words_total": int(doc_row[2] or 0),
        "last_ingested_at": doc_row[3],
        "chunks": int(chunk_row[0] or 0),
        "chunks_embedded": int(chunk_row[1] or 0),
        "avg_chunk_tokens": round(float(chunk_row[2] or 0), 1),
        "jobs_total": int(job_row[0] or 0),
        "jobs_failed": int(job_row[1] or 0),
        "trashed": int(trashed),
        "starred": int(starred_count),
        "by_status": status_counts(session),
    }


# --------------------------------------------------------------------------- #
# writes
# --------------------------------------------------------------------------- #


def upsert_from_page(
    session: Session,
    *,
    url: str,
    title: str | None,
    html: str,
    source: str = "extension",
    description: str | None = None,
    site_name: str | None = None,
    author: str | None = None,
    language: str | None = None,
    published_at: str | None = None,
    tags: Sequence[str] | None = None,
    text: str | None = None,
    extraction_stats: dict[str, Any] | None = None,
    replace_existing: bool = True,
) -> tuple[Document, bool]:
    """
    Insert or refresh a document row (status ``processing``), returning
    ``(document, created)``.

    Re-saving a URL *replaces* its chunks: stale chunks must not linger in the
    index, or the same page gets cited twice with conflicting text.
    """
    normalized = normalize_url(url) or url
    existing = session.scalar(select(Document).where(Document.normalized_url == normalized))
    now = datetime.now(UTC)

    if existing is None and text:
        # Cross-URL dedupe (U-DATA-06): identical extracted text under a new
        # URL refreshes the existing row instead of storing a second copy
        # (the normalized_url unique constraint would also block a literal
        # duplicate URL, but same-content-different-URL needs this check).
        by_hash = find_by_hash(session, hash_content(text))
        if by_hash is not None:
            existing = by_hash
            logger.info(
                "duplicate content under new URL; refreshing existing document",
                extra=log_data(document_id=str(by_hash.id), url=url),
            )

    if existing is not None:
        if not replace_existing:
            return existing, False
        # Re-ingest: drop old chunks (CASCADE on the FK removes vectors too).
        session.execute(delete(DocumentChunk).where(DocumentChunk.document_id == existing.id))
        document = existing
        # Re-saving a trashed URL brings it back (U-DATA-03): the fresh copy wins.
        document.deleted_at = None
    else:
        document = Document(url=url, normalized_url=normalized)
        session.add(document)

    document.url = url or document.url
    document.normalized_url = normalized
    document.title = (title or "Untitled")[:1024]
    document.description = description
    document.site_name = site_name
    document.author = author
    document.language = language
    document.published_at = published_at
    document.source = source
    document.ingestion_status = IngestionStatus.PROCESSING.value
    document.error_message = None
    document.chunk_count = 0
    document.extraction_stats = extraction_stats or {}
    if tags:
        meta = dict(document.extra_metadata or {})
        meta["tags"] = sorted({str(t).strip()[:48] for t in tags if str(t).strip()})[:12]
        document.extra_metadata = meta
    if text is not None:
        apply_extracted_text(document, text)
    document.updated_at = now
    session.flush()
    return document, existing is None


def apply_extracted_text(document: Document, text: str) -> None:
    """Derive the stored text statistics (and content hash) from extracted text."""
    document.content_hash = hash_content(text)
    document.word_count = count_words(text)
    document.char_count = len(text)
    document.reading_minutes = reading_time_minutes(text)


def create_job(
    session: Session,
    document: Document,
    *,
    total_chunks: int,
    options: dict[str, Any] | None = None,
) -> IngestionJob:
    # Snapshot the knobs that produced this indexing run, so a later change to .env
    # never makes old documents unexplainable. The embedding fields are read through
    # the RESOLVED provider: settings.embedding_model is the Gemini name even when the
    # vectors came from a local model, and recording that here made a local index look
    # like a Gemini one exactly when you most needed to tell them apart.
    provider = settings.resolved_embedding_provider()
    model = {"gemini": settings.embedding_model, "ollama": settings.ollama_embedding_model}.get(
        provider, "hashed-bag-of-words"
    )
    job = IngestionJob(
        document_id=document.id,
        # Pending, not running: the job has not started embedding yet. A worker
        # gate (pipeline.schedule_embedding_job) flips it to running when it
        # actually picks the job up — otherwise a 300-bookmark import instantly
        # shows 300 "running" jobs at 0% while Ollama works through its queue.
        status=JobStatus.PENDING.value,
        total_chunks=total_chunks,
        started_at=datetime.now(UTC),
        options={
            "chunk_size_words": settings.chunk_size_words,
            "chunk_overlap_words": settings.chunk_overlap_words,
            "embedding_provider": provider,
            "embedding_model": model,
            "embedding_dimension": settings.embedding_dimension,
            **(options or {}),
        },
    )
    session.add(job)
    session.flush()
    return job


def set_status(session: Session, document_id: uuid.UUID | str, status: str, error: str | None = None) -> None:
    session.execute(
        update(Document)
        .where(Document.id == _as_uuid(document_id))
        .values(ingestion_status=status, error_message=error, updated_at=datetime.now(UTC))
    )


def finalize(session: Session, document_id: uuid.UUID | str) -> str:
    """
    Recompute the document status from what actually landed in the index.

    Called after the embedding job: "completed" only if every chunk has a vector,
    "partial" if some do, "failed" if none do. Truth beats intention here.
    """
    document_id = _as_uuid(document_id)
    total = (
        session.scalar(select(func.count(DocumentChunk.id)).where(DocumentChunk.document_id == document_id))
        or 0
    )
    embedded = (
        session.scalar(
            select(func.count(DocumentChunk.id)).where(
                DocumentChunk.document_id == document_id, DocumentChunk.embedding.is_not(None)
            )
        )
        or 0
    )
    if total == 0:
        status = IngestionStatus.FAILED.value
    elif embedded == total:
        status = IngestionStatus.COMPLETED.value
    elif embedded == 0:
        status = IngestionStatus.FAILED.value
    else:
        status = IngestionStatus.PARTIAL.value

    session.execute(
        update(Document)
        .where(Document.id == document_id)
        .values(chunk_count=total, ingestion_status=status, updated_at=datetime.now(UTC))
    )
    logger.info(
        "document finalised",
        extra=log_data(document_id=str(document_id), status=status, embedded=embedded, total=total),
    )
    return status


def record_audit(
    session: Session,
    action: str,
    target_type: str = "document",
    target_id: str | uuid.UUID | None = None,
    detail: dict[str, Any] | None = None,
) -> AuditEvent:
    """Append one audit row in the caller's transaction (U-OPS-02)."""
    event = AuditEvent(
        action=action,
        target_type=target_type,
        target_id=str(target_id) if target_id is not None else None,
        detail=detail or {},
    )
    session.add(event)
    session.flush()
    return event


def _is_postgres_deadlock(exc: BaseException) -> bool:
    """True when PostgreSQL reports a lock cycle (SQLSTATE 40P01)."""
    original = getattr(exc, "orig", None)
    return getattr(original, "pgcode", None) == "40P01" or getattr(original, "sqlstate", None) == "40P01"


def _delete_rows_ordered(session: Session, model: Any, document_ids: Sequence[uuid.UUID], batch: int = 500) -> None:
    """
    Delete one table's rows for these documents in ascending primary-key batches.

    The ON DELETE CASCADE would do it in one unordered statement. Ordering it
    matters because an embedding job takes those same rows in its own order:
    two unordered paths over the same rows are exactly the cycle PostgreSQL
    reports as ``DeadlockDetected``. Batching keeps one statement from ballooning
    on a corpus-wide erase.
    """
    row_ids = list(
        session.scalars(select(model.id).where(model.document_id.in_(document_ids)).order_by(model.id)).all()
    )
    for start in range(0, len(row_ids), batch):
        session.execute(delete(model).where(model.id.in_(row_ids[start : start + batch])))


def _erase_children_first(session: Session, document_ids: Sequence[uuid.UUID]) -> None:
    """
    Erase a document's child rows before the parent row triggers any cascade.

    ``ingestion_jobs`` is the contended table (an embedding job updates those
    rows in batches), so it goes first; ``document_chunks`` follows for the same
    deterministic-order reason. Everything else (collection memberships, audit
    rows) is small, uncontended, and left to the FK cascade.
    """
    if not document_ids:
        return
    _delete_rows_ordered(session, IngestionJob, document_ids)
    _delete_rows_ordered(session, DocumentChunk, document_ids)


def cascade_safe_delete(session: Session, document_ids: Iterable[uuid.UUID | str]) -> None:
    """
    Erase documents without the documents -> ingestion_jobs deadlock.

    The failure this fixes, verbatim from CI: ``psycopg.errors.DeadlockDetected
    ... CONTEXT: while deleting tuple (0,192) in relation "ingestion_jobs"``. A
    permanent delete cascades into the job rows at the same moment a background
    embedding job is updating them; the two paths then each hold a row the other
    wants and PostgreSQL aborts one.

    Two independent defences, because either alone still leaves a window:
    the caller's quiesce first (:func:`app.services.ingestion.pipeline.await_document_jobs`)
    removes the writer in the common case; this function then deletes the child
    rows in primary-key order (so any surviving writer meets a consistent order)
    and retries the whole erase once on SQLSTATE 40P01.
    """
    ids = [_as_uuid(i) for i in document_ids]
    if not ids:
        return
    for attempt in (1, 2):
        try:
            # SAVEPOINT per attempt: a failed statement must not poison the
            # surrounding transaction, which may already hold the caller's work.
            with session.begin_nested():
                _erase_children_first(session, ids)
                session.execute(delete(Document).where(Document.id.in_(ids)))
            return
        except OperationalError as exc:
            if attempt == 2 or not _is_postgres_deadlock(exc):
                raise


def delete_document(session: Session, document_id: uuid.UUID | str) -> bool:
    """Permanent delete (trashed or live). Chunks/jobs disappear via CASCADE."""
    document = get(session, document_id, include_deleted=True)
    if document is None:
        return False
    # Child rows first (ordered), then the ORM delete: the parent's cascade then
    # has nothing left to lock, and the object still leaves the identity map the
    # way callers expect.
    _erase_children_first(session, [document.id])
    session.delete(document)
    session.flush()
    return True


def delete_many(session: Session, ids: Iterable[uuid.UUID | str]) -> list[uuid.UUID]:
    """Permanent delete; returns the ids that actually existed (any state)."""
    targets = [_as_uuid(i) for i in ids]
    if not targets:
        return []
    existing = list(
        session.scalars(select(Document.id).where(Document.id.in_(targets))).all()
    )
    if existing:
        cascade_safe_delete(session, existing)
    return existing


def soft_delete_document(session: Session, document_id: uuid.UUID | str) -> bool:
    """Move one document to Trash (``deleted_at`` set). Idempotent."""
    document = get(session, document_id, include_deleted=True)
    if document is None:
        return False
    if document.deleted_at is None:
        document.deleted_at = datetime.now(UTC)
        session.flush()
    return True


def soft_delete_many(session: Session, ids: Iterable[uuid.UUID | str]) -> list[uuid.UUID]:
    """Move live documents to Trash; returns ids trashed by this call."""
    targets = [_as_uuid(i) for i in ids]
    if not targets:
        return []
    live = list(
        session.scalars(
            select(Document.id).where(Document.id.in_(targets), Document.deleted_at.is_(None))
        ).all()
    )
    if not live:
        return []
    session.execute(
        update(Document)
        .where(Document.id.in_(live))
        .values(deleted_at=datetime.now(UTC))
    )
    session.flush()
    return live


def restore_many(session: Session, ids: Iterable[uuid.UUID | str]) -> list[uuid.UUID]:
    """Bring trashed documents back; returns ids actually restored."""
    targets = [_as_uuid(i) for i in ids]
    if not targets:
        return []
    trashed = list(
        session.scalars(
            select(Document.id).where(Document.id.in_(targets), Document.deleted_at.is_not(None))
        ).all()
    )
    if not trashed:
        return []
    session.execute(
        update(Document)
        .where(Document.id.in_(trashed))
        .values(deleted_at=None)
    )
    session.flush()
    return trashed


# --------------------------------------------------------------------------- #
# collection memberships (F-UX-03 move/copy)
# --------------------------------------------------------------------------- #


def collection_ids_for(session: Session, document_ids: Sequence[uuid.UUID]) -> dict[str, list[str]]:
    """Batch-load memberships: ``{document_id: [collection_id, ...]}`` (primary first)."""
    ids = [doc_id for doc_id in document_ids if doc_id is not None]
    if not ids:
        return {}
    rows = session.execute(
        select(DocumentCollection.document_id, DocumentCollection.collection_id, Document.collection_id)
        .join(Document, Document.id == DocumentCollection.document_id)
        .where(DocumentCollection.document_id.in_(ids))
        .order_by(DocumentCollection.created_at.asc())
    ).all()
    grouped: dict[uuid.UUID, list[uuid.UUID]] = {}
    for document_id, collection_id, primary_id in rows:
        bucket = grouped.setdefault(document_id, [])
        if collection_id not in bucket:
            bucket.append(collection_id)
        # Primary pointer first, so payloads read [primary, ...rest].
        if primary_id == collection_id and bucket[0] != collection_id:
            bucket.remove(collection_id)
            bucket.insert(0, collection_id)
    return {str(doc_id): [str(cid) for cid in cids] for doc_id, cids in grouped.items()}


def _sync_primary_pointer(session: Session, document: Document) -> None:
    """Keep the legacy ``collection_id`` column pointing at the first membership."""
    first = session.scalar(
        select(DocumentCollection.collection_id)
        .where(DocumentCollection.document_id == document.id)
        .order_by(DocumentCollection.created_at.asc())
        .limit(1)
    )
    document.collection_id = first


def set_document_collections(
    session: Session, document: Document, collection_ids: Sequence[uuid.UUID]
) -> list[str]:
    """Replace all memberships (move semantics); returns the new collection ids."""
    wanted: list[uuid.UUID] = []
    for cid in collection_ids:
        parsed = _as_uuid(cid)
        if parsed not in wanted:
            wanted.append(parsed)
    session.execute(delete(DocumentCollection).where(DocumentCollection.document_id == document.id))
    for cid in wanted:
        session.add(DocumentCollection(document_id=document.id, collection_id=cid))
    session.flush()
    _sync_primary_pointer(session, document)
    return [str(cid) for cid in wanted]


def add_document_collection(session: Session, document: Document, collection_id: uuid.UUID) -> list[str]:
    """Add one membership without touching the others (copy semantics)."""
    cid = _as_uuid(collection_id)
    existing = session.scalar(
        select(DocumentCollection.collection_id).where(
            DocumentCollection.document_id == document.id,
            DocumentCollection.collection_id == cid,
        )
    )
    if existing is None:
        session.add(DocumentCollection(document_id=document.id, collection_id=cid))
        session.flush()
        _sync_primary_pointer(session, document)
    return collection_ids_for(session, [document.id]).get(str(document.id), [])


def remove_document_collection(session: Session, document: Document, collection_id: uuid.UUID) -> list[str]:
    """Remove one membership (copy semantics in reverse); returns what remains."""
    cid = _as_uuid(collection_id)
    session.execute(
        delete(DocumentCollection).where(
            DocumentCollection.document_id == document.id,
            DocumentCollection.collection_id == cid,
        )
    )
    session.flush()
    _sync_primary_pointer(session, document)
    return collection_ids_for(session, [document.id]).get(str(document.id), [])


def replace_tags(session: Session, document_id: uuid.UUID | str, tags: Sequence[str]) -> list[str]:
    document = get(session, document_id)
    if document is None:
        return []
    cleaned = sorted({str(t).strip()[:48] for t in tags if str(t).strip()})[:12]
    meta = dict(document.extra_metadata or {})
    meta["tags"] = cleaned
    document.extra_metadata = meta
    session.flush()
    return cleaned


# --------------------------------------------------------------------------- #
# chunk access
# --------------------------------------------------------------------------- #


def insert_chunks(
    session: Session,
    document_id: uuid.UUID | str,
    chunks: Sequence[dict[str, Any]],
) -> int:
    """
    Bulk-insert chunk rows (without embeddings yet).

    ``chunks`` items carry content/heading_path/block_type/token_estimate/... and
    are written with ``embedding = NULL``; the worker updates each row with its
    vector. Two statements total instead of N inserts, which is what keeps a
    400-chunk page from being slow.
    """
    if not chunks:
        return 0
    doc_id = _as_uuid(document_id)
    rows = [
        {
            "document_id": doc_id,
            "chunk_index": item["chunk_index"],
            "content": item["content"],
            "heading_path": item.get("heading_path"),
            "block_type": item.get("block_type", "paragraph"),
            "token_estimate": int(item.get("token_estimate") or 0),
            "char_count": int(item.get("char_count") or len(item["content"])),
            "embedding": None,
        }
        for item in chunks
    ]
    session.execute(insert_chunks_stmt(), rows)
    session.execute(update(Document).where(Document.id == doc_id).values(chunk_count=len(rows)))
    return len(rows)


def insert_chunks_stmt():
    """Insert statement that ignores re-ingestion races (idempotent chunk writes)."""
    from sqlalchemy.dialects.postgresql import insert

    return insert(DocumentChunk).on_conflict_do_nothing(
        index_elements=[DocumentChunk.document_id, DocumentChunk.chunk_index]
    )


def update_chunk_embedding(
    session: Session,
    document_id: uuid.UUID | str,
    chunk_index: int,
    vector: Sequence[float],
) -> int:
    """Attach one embedding. Returns the number of rows touched (0 or 1)."""
    from sqlalchemy.dialects.postgresql import insert

    stmt = (
        insert(DocumentChunk)
        .values(
            document_id=_as_uuid(document_id),
            chunk_index=chunk_index,
            embedding=list(vector),
        )
        .on_conflict_do_update(
            index_elements=[DocumentChunk.document_id, DocumentChunk.chunk_index],
            set_={"embedding": list(vector)},
        )
    )
    session.execute(stmt)
    return 1


def set_embeddings(
    session: Session,
    document_id: uuid.UUID | str,
    vectors: Sequence[tuple[int, Sequence[float]]],
) -> int:
    """
    Attach vectors in one batched ``executemany``.

    Rows already exist (created during chunking so the UI can preview instantly);
    this is the single write that makes a chunk searchable. Vectors are bound as
    pgvector text literals and cast in SQL - never concatenated into the string.
    """
    if not vectors:
        return 0
    from sqlalchemy import text

    from app.services.embedding.service import vector_to_pgsql

    doc_id = _as_uuid(document_id)
    sql = text(
        "UPDATE document_chunks SET embedding = CAST(:vector AS vector) "
        "WHERE document_id = :document_id AND chunk_index = :chunk_index"
    )
    params = [
        {"document_id": doc_id, "chunk_index": index, "vector": vector_to_pgsql(vector)}
        for index, vector in vectors
        if vector
    ]
    if not params:
        return 0
    result = session.execute(sql, params)
    return int(result.rowcount or 0)


def mark_chunks_unembedded(session: Session, document_id: uuid.UUID | str, indices: Sequence[int]) -> int:
    """Explicitly NULL the vectors of chunks whose embedding failed."""
    if not indices:
        return 0
    doc_id = _as_uuid(document_id)
    result = session.execute(
        update(DocumentChunk)
        .where(DocumentChunk.document_id == doc_id, DocumentChunk.chunk_index.in_(list(indices)))
        .values(embedding=None)
    )
    return int(result.rowcount or 0)


def chunk_ids_for(session: Session, document_id: uuid.UUID | str) -> dict[int, str]:
    """``chunk_index -> id`` map, so the worker can update rows by index."""
    rows = session.execute(
        select(DocumentChunk.chunk_index, DocumentChunk.id).where(
            DocumentChunk.document_id == _as_uuid(document_id)
        )
    ).all()
    return {int(index): str(id_) for index, id_ in rows}


def list_chunks(
    session: Session, document_id: uuid.UUID | str, *, limit: int = 200, offset: int = 0
) -> tuple[list[DocumentChunk], int]:
    doc_id = _as_uuid(document_id)
    total = (
        session.scalar(select(func.count(DocumentChunk.id)).where(DocumentChunk.document_id == doc_id)) or 0
    )
    rows = session.scalars(
        select(DocumentChunk)
        .where(DocumentChunk.document_id == doc_id)
        .order_by(DocumentChunk.chunk_index)
        .limit(limit)
        .offset(offset)
    ).all()
    return list(rows), int(total)


def get_job(session: Session, job_id: uuid.UUID | str) -> IngestionJob | None:
    return session.scalar(select(IngestionJob).where(IngestionJob.id == _as_uuid(job_id)))


def latest_job_for_document(session: Session, document_id: uuid.UUID | str) -> IngestionJob | None:
    return session.scalar(
        select(IngestionJob)
        .where(IngestionJob.document_id == _as_uuid(document_id))
        .order_by(IngestionJob.created_at.desc())
        .limit(1)
    )


def update_job_progress(
    session: Session,
    job_id: uuid.UUID | str,
    *,
    embedded: int | None = None,
    failed: int | None = None,
    status: str | None = None,
    error: str | None = None,
    error_details: list[dict[str, Any]] | None = None,
) -> None:
    values: dict[str, Any] = {"updated_at": datetime.now(UTC)}
    if embedded is not None:
        values["embedded_chunks"] = embedded
    if failed is not None:
        values["failed_chunks"] = failed
    if status is not None:
        values["status"] = status
        if status in (
            JobStatus.COMPLETED.value,
            JobStatus.PARTIAL.value,
            JobStatus.FAILED.value,
            JobStatus.CANCELLED.value,
        ):
            finished = datetime.now(UTC)
            values["finished_at"] = finished
            job = session.get(IngestionJob, _as_uuid(job_id))
            if job and job.started_at:
                values["duration_ms"] = int((finished - job.started_at).total_seconds() * 1000)
    if error is not None:
        values["error_message"] = error[:4000]
    if error_details is not None:
        values["error_details"] = error_details[:50]  # cap: keep rows small
    session.execute(update(IngestionJob).where(IngestionJob.id == _as_uuid(job_id)).values(**values))


def _as_uuid(value: uuid.UUID | str) -> uuid.UUID:
    return value if isinstance(value, uuid.UUID) else uuid.UUID(str(value))
