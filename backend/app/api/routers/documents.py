"""
Document management endpoints (``/api/documents``).

Handlers are plain ``def`` (sync) unless they must wait on the event loop: the
permanent-delete handlers are ``async def`` so they can quiesce the embedding
job of the document being erased before the cascade runs (a job still writing
``ingestion_jobs`` rows deadlocks against that cascade - see
``pipeline.await_document_jobs``). FastAPI runs the sync ones on its threadpool,
which keeps the event loop free for active SSE streams and background jobs.
"""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Response, status
from sqlalchemy import delete, func, select

from app.api.deps import SessionDep
from app.api.serializers import chunk_payload, document_payload
from app.core.exceptions import ConflictError, NotFoundError, ValidationError
from app.core.logging import get_logger, log_data
from app.db.database import session_scope
from app.models import Conversation, Document, DocumentChunk, IngestionStatus, Message
from app.services.ingestion import pipeline
from app.schemas.document import (
    BulkReindexRequest,
    CorpusExportResponse,
    CorpusImportRequest,
    CorpusImportResponse,
    DeleteAllRequest,
    DeleteAllResponse,
    EncryptedExportRequest,
    EncryptedImportRequest,
    DocumentBulkMoveRequest,
    DocumentBulkMoveResponse,
    DocumentCollectionRequest,
    DocumentDeleteResponse,
    DocumentExportChunk,
    DocumentExportItem,
    DocumentListResponse,
    DocumentPreviewResponse,
    DocumentRestoreResponse,
    DocumentUpdateRequest,
)
from app.schemas.ingest import IngestResponse
from app.services import corpus_crypto
from app.services import documents as document_repo
from app.services.ingestion import pipeline

router = APIRouter(prefix="/documents", tags=["documents"])

logger = get_logger(__name__)


@router.get("", response_model=DocumentListResponse, summary="List saved documents")
def list_documents(
    session: SessionDep,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    q: str | None = Query(None, max_length=200, description="Search title/URL/site/tags"),
    status_filter: str | None = Query(
        None, alias="status", description="queued|processing|completed|partial|failed"
    ),
    sort: str = Query("newest", pattern="^(newest|oldest|title|chunks|words|starred)$"),
    tags: list[str] | None = Query(
        None, description="Filter by tag; repeatable, and commas are accepted too (?tags=a,b)"
    ),
    deleted: bool = Query(False, description="List Trash (soft-deleted) documents instead of live ones"),
    starred: bool | None = Query(None, description="Only starred (true) or unstarred (false) documents (F-UX-10)"),
    collection_id: uuid.UUID | None = Query(None, description="Only documents in this collection (F-UX-03)"),
    unfiled: bool = Query(False, description="Only documents with no collection"),
) -> DocumentListResponse:
    page = document_repo.list_documents(
        session,
        limit=limit,
        offset=offset,
        query=q,
        status=status_filter,
        sort=sort,
        tags=[t.strip() for raw in (tags or []) for t in raw.split(",") if t.strip()],
        deleted=deleted,
        starred=starred,
        collection_id=collection_id,
        unfiled=unfiled,
    )
    memberships = document_repo.collection_ids_for(session, [d.id for d in page.items])
    items = [
        document_payload(
            document,
            job=document_repo.latest_job_for_document(session, document.id),
            collection_ids=memberships.get(str(document.id), []),
        )
        for document in page.items
    ]
    return DocumentListResponse(
        items=items,  # type: ignore[arg-type]
        total=page.total,
        limit=limit,
        offset=offset,
        counts=document_repo.status_counts(session),
    )


@router.post(
    "/{document_id}/reindex",
    response_model=IngestResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Re-run cleaning, chunking and embedding for a document",
)
async def reindex_document(document_id: uuid.UUID, session: SessionDep) -> IngestResponse:
    """
    Re-index from the *stored* chunk text (no re-fetch, so it works offline too).

    Use after changing CHUNK_SIZE_WORDS, the embedding model, or the cleaner: the
    old chunks are deleted first, so the index never holds two versions of a page.

    Why this handler is ``async def`` and does its own transaction scoping: an
    earlier version deleted the chunks with the request's ``get_db`` session and
    handed the embedding job to ``BackgroundTasks``. Starlette runs background
    tasks before that session is committed, so the job's first ``UPDATE documents``
    waited on the row lock held by the request that spawned it - a guaranteed
    self-deadlock (the request sat until statement_timeout, then 500). Now the
    delete is committed by its own scope, and the job is started with
    :func:`pipeline.schedule_embedding_job` on the event loop, which is also what
    shutdown drains.
    """
    from starlette.concurrency import run_in_threadpool

    try:
        prepared = await run_in_threadpool(_reindex_prepare, document_id)
    except (NotFoundError, HTTPException):
        raise
    except Exception as exc:
        logger.exception("reindex failed", extra=log_data(document_id=str(document_id), error=str(exc)[:200]))
        raise HTTPException(status_code=500, detail=f"Re-index failed: {exc}") from exc

    if prepared is None:
        # Nothing to rebuild from: the document exists but its chunks are empty
        # (e.g. ingestion failed before any chunk was written). 409 because the
        # *state* of the resource is the problem, not the request itself.
        raise ConflictError("No stored text to re-index - re-save the page instead")
    if prepared.job_id:
        pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
    document_repo.record_audit(session, "document.reindex", "document", document_id, {"scope": "single"})
    session.commit()
    return IngestResponse(
        document_id=uuid.UUID(prepared.document_id),
        job_id=uuid.UUID(prepared.job_id) if prepared.job_id else None,
        status=prepared.status,  # type: ignore[arg-type]
        chunk_count=prepared.chunk_count,
        created=False,
        warnings=prepared.warnings,
        stats=prepared.stats,
        poll_url=f"/api/ingest/status/{prepared.job_id}" if prepared.job_id else None,
    )


def _reindex_prepare(document_id: uuid.UUID) -> pipeline.PreparedDocument | None:
    """
    Stage 1 of a re-index, in one committed transaction.

    Reads the stored chunk text, drops the old rows and marks the document
    ``processing``. Returns ``None`` when there is nothing to rebuild from. The
    re-chunking itself happens afterwards (in :func:`pipeline.reingest_text`, which
    opens its own session) - deliberately *outside* this block, so two transactions
    never write the same document at once.
    """
    with session_scope() as session:
        document = document_repo.get(session, document_id)
        if document is None:
            raise NotFoundError(f"Document {document_id} not found")
        stored_text = "\n\n".join(
            text
            for text in session.scalars(
                select(DocumentChunk.content)
                .where(DocumentChunk.document_id == document.id)
                .order_by(DocumentChunk.chunk_index)
            ).all()
        )
        if not stored_text.strip():
            return None
        url, title = document.url, document.title
        session.execute(delete(DocumentChunk).where(DocumentChunk.document_id == document.id))
        document.ingestion_status = IngestionStatus.PROCESSING.value
        document.chunk_count = 0
        session.flush()

    return pipeline.reingest_text(document_id=str(document_id), url=url, title=title, text=stored_text)


@router.get("/stats/summary", summary="Corpus counters grouped by status")
def summary(session: SessionDep) -> dict[str, Any]:
    stats = document_repo.stats(session)
    return {
        key: (value.isoformat() if hasattr(value, "isoformat") else value) for key, value in stats.items()
    }


@router.get("/export", summary="Export the whole live corpus as JSON (chunks included)")
def export_corpus(session: SessionDep) -> CorpusExportResponse:
    """
    Portable backup (U-DATA-04): every live document with its chunk text.
    Embeddings are deliberately excluded — import re-embeds under the current
    model, so an export survives provider/dimension changes.
    """
    return _build_corpus_export(session)


def _build_corpus_export(session: Any) -> CorpusExportResponse:
    from datetime import UTC, datetime

    documents = session.scalars(
        select(Document)
        .where(Document.deleted_at.is_(None))
        .order_by(Document.created_at.asc())
    ).all()
    items: list[DocumentExportItem] = []
    for document in documents:
        chunks = session.scalars(
            select(DocumentChunk)
            .where(DocumentChunk.document_id == document.id)
            .order_by(DocumentChunk.chunk_index.asc())
        ).all()
        items.append(
            DocumentExportItem(
                url=document.url,
                title=document.title,
                description=document.description,
                site_name=document.site_name,
                author=document.author,
                language=document.language,
                source=document.source,
                tags=[str(t) for t in ((document.extra_metadata or {}).get("tags") or [])],
                chunks=[
                    DocumentExportChunk(
                        chunk_index=chunk.chunk_index,
                        heading_path=chunk.heading_path,
                        block_type=chunk.block_type,
                        content=chunk.content,
                        token_estimate=chunk.token_estimate or 0,
                    )
                    for chunk in chunks
                ],
            )
        )
    return CorpusExportResponse(exported_at=datetime.now(UTC), documents=items)


@router.post("/export/encrypted", summary="Export the corpus encrypted with a passphrase (F-SAFE-04)")
def export_corpus_encrypted(payload: EncryptedExportRequest, session: SessionDep) -> dict[str, Any]:
    """Same corpus as GET /export, wrapped in an AES-256-GCM envelope (PBKDF2 key)."""
    import json

    exported = _build_corpus_export(session)
    plaintext = json.dumps(exported.model_dump(mode="json"), ensure_ascii=False).encode("utf-8")
    try:
        envelope = corpus_crypto.encrypt_export(
            payload.passphrase, plaintext, document_count=len(exported.documents)
        )
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc
    logger.info(
        "encrypted corpus export created",
        extra=log_data(documents=len(exported.documents)),
    )
    return envelope



@router.get("/{document_id}", response_model=dict, summary="One document (with its latest job)")
def get_document(
    document_id: uuid.UUID,
    session: SessionDep,
    deleted: bool = Query(False, description="Also return soft-deleted (trashed) documents"),
) -> dict:
    document = document_repo.get(session, document_id, include_deleted=deleted)
    if document is None:
        raise NotFoundError(f"Document {document_id} not found")
    memberships = document_repo.collection_ids_for(session, [document.id])
    return document_payload(
        document,
        job=document_repo.latest_job_for_document(session, document_id),
        include_stats=True,
        collection_ids=memberships.get(str(document.id), []),
    )


@router.get(
    "/{document_id}/preview",
    response_model=DocumentPreviewResponse,
    summary="Chunked text of a document (reader drawer)",
)
def preview_document(
    document_id: uuid.UUID,
    session: SessionDep,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
) -> DocumentPreviewResponse:
    document = document_repo.get(session, document_id)
    if document is None:
        raise NotFoundError(f"Document {document_id} not found")
    chunks, total = document_repo.list_chunks(session, document_id, limit=limit, offset=offset)
    memberships = document_repo.collection_ids_for(session, [document.id])
    return DocumentPreviewResponse(
        document=document_payload(
            document, include_stats=True, collection_ids=memberships.get(str(document.id), [])
        ),  # type: ignore[arg-type]
        chunks=[chunk_payload(chunk) for chunk in chunks],  # type: ignore[arg-type]
        total_chunks=total,
        limit=limit,
        offset=offset,
        extraction_stats=document.extraction_stats or {},
    )


@router.patch("/{document_id}", response_model=dict, summary="Update tags, star, or collections")
def update_document(document_id: uuid.UUID, payload: DocumentUpdateRequest, session: SessionDep) -> dict:
    from app.models import Collection

    document = document_repo.get(session, document_id)
    if document is None:
        raise NotFoundError(f"Document {document_id} not found")
    changed = False
    if payload.tags is not None:
        document_repo.replace_tags(session, document_id, payload.tags)
        changed = True
    # model_fields_set distinguishes "set starred/collection" from "omitted":
    # an explicit collection_id=null means *clear* the collection (F-UX-03).
    if "starred" in payload.model_fields_set and payload.starred is not None:
        document.starred = payload.starred
        changed = True
    # Memberships (move/copy): collection_ids wins over the legacy single
    # collection_id when both are sent; either replaces the full set.
    if "collection_ids" in payload.model_fields_set and payload.collection_ids is not None:
        for cid in payload.collection_ids:
            if session.get(Collection, cid) is None:
                raise NotFoundError(f"Collection {cid} not found")
        document_repo.set_document_collections(session, document, payload.collection_ids)
        changed = True
    elif "collection_id" in payload.model_fields_set:
        if payload.collection_id is not None and session.get(Collection, payload.collection_id) is None:
            raise NotFoundError(f"Collection {payload.collection_id} not found")
        document_repo.set_document_collections(
            session, document, [payload.collection_id] if payload.collection_id else []
        )
        changed = True
    if changed:
        session.commit()
        document = document_repo.get(session, document_id)
    memberships = document_repo.collection_ids_for(session, [document.id])
    return document_payload(
        document, include_stats=True, collection_ids=memberships.get(str(document.id), [])
    )  # type: ignore[arg-type]


def _get_document_or_404(session: Any, document_id: uuid.UUID) -> Any:
    document = document_repo.get(session, document_id)
    if document is None:
        raise NotFoundError(f"Document {document_id} not found")
    return document


def _get_collection_or_404(session: Any, collection_id: uuid.UUID) -> Any:
    from app.models import Collection

    collection = session.get(Collection, collection_id)
    if collection is None:
        raise NotFoundError(f"Collection {collection_id} not found")
    return collection


@router.post(
    "/{document_id}/collections/{collection_id}",
    response_model=dict,
    summary="Copy a document into a collection (keeps its other collections)",
)
def copy_document_to_collection(
    document_id: uuid.UUID, collection_id: uuid.UUID, session: SessionDep
) -> dict:
    document = _get_document_or_404(session, document_id)
    _get_collection_or_404(session, collection_id)
    memberships = document_repo.add_document_collection(session, document, collection_id)
    session.commit()
    document = document_repo.get(session, document_id)
    return document_payload(document, include_stats=True, collection_ids=memberships)  # type: ignore[arg-type]


@router.delete(
    "/{document_id}/collections/{collection_id}",
    response_model=dict,
    summary="Remove a document from one collection (keeps its other collections)",
)
def remove_document_from_collection(
    document_id: uuid.UUID, collection_id: uuid.UUID, session: SessionDep
) -> dict:
    document = _get_document_or_404(session, document_id)
    memberships = document_repo.remove_document_collection(session, document, collection_id)
    session.commit()
    document = document_repo.get(session, document_id)
    return document_payload(document, include_stats=True, collection_ids=memberships)  # type: ignore[arg-type]


@router.post(
    "/{document_id}/move-collection",
    response_model=dict,
    summary="Move a document into a collection (it leaves every other collection)",
)
def move_document_to_collection(
    document_id: uuid.UUID, payload: DocumentCollectionRequest, session: SessionDep
) -> dict:
    document = _get_document_or_404(session, document_id)
    _get_collection_or_404(session, payload.collection_id)
    memberships = document_repo.set_document_collections(session, document, [payload.collection_id])
    session.commit()
    document = document_repo.get(session, document_id)
    return document_payload(document, include_stats=True, collection_ids=memberships)  # type: ignore[arg-type]


@router.post(
    "/move-collection",
    response_model=DocumentBulkMoveResponse,
    summary="Move a selection (or the whole corpus) into one collection",
)
def move_many_to_collection(payload: DocumentBulkMoveRequest, session: SessionDep) -> DocumentBulkMoveResponse:
    """
    Bulk counterpart of the per-document move: each document LEAVES every other
    collection and lands in ``collection_id``.

    ``ids`` covers a checkbox selection; ``all=true`` covers "move everything
    I can see" without paging through the library first (live documents only -
    documents in Trash are not moved, because a trash view is not a filing
    decision). Unknown ids are reported in ``skipped`` rather than failing the
    batch, so one stale checkbox cannot stop the other 200.
    """
    collection = _get_collection_or_404(session, payload.collection_id)
    if payload.all:
        targets = list(session.scalars(select(Document.id).where(Document.deleted_at.is_(None))).all())
        skipped = []
    else:
        wanted: list[uuid.UUID] = []
        for value in payload.ids or []:
            try:
                wanted.append(uuid.UUID(str(value)))
            except (ValueError, TypeError):
                raise ValidationError(f"ids must be UUIDs (got {value!r})") from None
        if not wanted:
            raise ValidationError("send ids (a selection) or all=true (the whole corpus)")
        found = set(session.scalars(select(Document.id).where(Document.id.in_(wanted))).all())
        skipped = [str(uid) for uid in wanted if uid not in found]
        targets = list(found)

    moved = 0
    for document_id in targets:
        document = session.get(Document, document_id)
        if document is None:
            continue
        document_repo.set_document_collections(session, document, [collection.id])
        moved += 1
    session.commit()
    document_repo.record_audit(
        session,
        "documents.move_many_collection",
        "collection",
        str(collection.id),
        {"moved": moved, "requested": len(payload.ids or []) or "all", "name": collection.name},
    )
    session.commit()
    logger.info(
        "bulk collection move", extra=log_data(collection=collection.name, moved=moved, all=payload.all)
    )
    return DocumentBulkMoveResponse(moved=moved, collection_id=collection.id, name=collection.name, skipped=skipped)


@router.post(
    "/copy-collection",
    response_model=DocumentBulkMoveResponse,
    summary="Copy a selection (or the whole corpus) into one collection (keeps other memberships)",
)
def copy_many_to_collection(payload: DocumentBulkMoveRequest, session: SessionDep) -> DocumentBulkMoveResponse:
    """
    Bulk copy: each document GAINS the destination collection without leaving
    the ones it already belongs to. ``ids`` covers a checkbox selection;
    ``all=true`` covers the whole corpus.
    """
    collection = _get_collection_or_404(session, payload.collection_id)
    if payload.all:
        targets = list(session.scalars(select(Document.id).where(Document.deleted_at.is_(None))).all())
        skipped = []
    else:
        wanted: list[uuid.UUID] = []
        for value in payload.ids or []:
            try:
                wanted.append(uuid.UUID(str(value)))
            except (ValueError, TypeError):
                raise ValidationError(f"ids must be UUIDs (got {value!r})") from None
        if not wanted:
            raise ValidationError("send ids (a selection) or all=true (the whole corpus)")
        found = set(session.scalars(select(Document.id).where(Document.id.in_(wanted))).all())
        skipped = [str(uid) for uid in wanted if uid not in found]
        targets = list(found)

    copied = 0
    for document_id in targets:
        document = session.get(Document, document_id)
        if document is None:
            continue
        document_repo.add_document_collection(session, document, collection.id)
        copied += 1
    session.commit()
    document_repo.record_audit(
        session,
        "documents.copy_many_collection",
        "collection",
        str(collection.id),
        {"copied": copied, "requested": len(payload.ids or []) or "all", "name": collection.name},
    )
    session.commit()
    logger.info(
        "bulk collection copy", extra=log_data(collection=collection.name, copied=copied, all=payload.all)
    )
    return DocumentBulkMoveResponse(moved=copied, collection_id=collection.id, name=collection.name, skipped=skipped)


@router.delete(
    "/{document_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a document (soft by default; ?permanent=true erases it)",
)
async def delete_document(
    document_id: uuid.UUID,
    session: SessionDep,
    response: Response,
    permanent: bool = Query(False, description="Erase permanently instead of moving to Trash"),
) -> None:
    from starlette.concurrency import run_in_threadpool

    if permanent:
        # Wait for THIS document's embedding job before erasing it: the delete
        # cascades into ingestion_jobs, and a job still writing those rows is the
        # other half of the deadlock. Soft-delete touches no job rows, so it
        # needs no wait.
        await pipeline.await_document_jobs([str(document_id)])
        deleted = await run_in_threadpool(document_repo.delete_document, session, document_id)
    else:
        deleted = await run_in_threadpool(document_repo.soft_delete_document, session, document_id)
    if not deleted:
        raise NotFoundError(f"Document {document_id} not found")
    document_repo.record_audit(
        session,
        "document.delete_permanent" if permanent else "document.soft_delete",
        "document",
        document_id,
        {"permanent": permanent},
    )
    # Commit now, not in get_db teardown: teardown runs after the response is
    # sent, so an immediate follow-up read (the UI refetch after Undo/delete)
    # would race the commit and briefly see the pre-delete state.
    session.commit()
    from app.services import webhooks as webhook_service

    webhook_service.fire_event(
        "document.deleted",
        {"document_id": str(document_id), "permanent": permanent},
    )
    response.status_code = status.HTTP_204_NO_CONTENT


def _parse_id_list(payload: dict[str, Any]) -> tuple[list[uuid.UUID], list[dict[str, Any]]]:
    """Shared ``{ids: [...]}`` parsing for the bulk delete/restore routes."""
    from app.core.exceptions import ValidationError

    raw = payload.get("ids") or []
    if not isinstance(raw, list) or not raw:
        raise ValidationError("'ids' must be a non-empty array of document UUIDs")
    ids: list[uuid.UUID] = []
    failed: list[dict[str, Any]] = []
    for value in raw[:500]:
        try:
            ids.append(uuid.UUID(str(value)))
        except (ValueError, TypeError):
            failed.append({"id": str(value), "error": "not a UUID"})
    return ids, failed


@router.post("/delete", response_model=DocumentDeleteResponse, summary="Delete many documents (soft by default)")
async def delete_many(payload: dict[str, Any], session: SessionDep) -> DocumentDeleteResponse:
    """
    Body: ``{"ids": [...], "permanent": false}``.

    Default is soft-delete (Trash, restorable — U-DATA-03); ``permanent: true``
    erases rows and chunks for good. ``deleted`` lists exactly the ids affected.
    """
    from starlette.concurrency import run_in_threadpool

    ids, failed = _parse_id_list(payload)
    if payload.get("permanent") is True:
        # Same quiesce-then-erase rule as the single permanent delete: these ids'
        # embedding jobs must finish before their cascade runs.
        await pipeline.await_document_jobs([str(i) for i in ids])
        affected = await run_in_threadpool(document_repo.delete_many, session, ids)
    else:
        affected = await run_in_threadpool(document_repo.soft_delete_many, session, ids)
    for affected_id in affected:
        document_repo.record_audit(
            session,
            "document.delete_permanent" if payload.get("permanent") is True else "document.soft_delete",
            "document",
            affected_id,
            {"permanent": payload.get("permanent") is True},
        )
    session.commit()  # see delete_document: visibility must not race teardown
    return DocumentDeleteResponse(deleted=affected, count=len(affected), failed=failed)  # type: ignore[arg-type]


@router.post("/restore", response_model=DocumentRestoreResponse, summary="Restore trashed documents")
def restore_many(payload: dict[str, Any], session: SessionDep) -> DocumentRestoreResponse:
    """Body: ``{"ids": [...]}``. Brings soft-deleted documents back to live."""
    ids, failed = _parse_id_list(payload)
    restored = document_repo.restore_many(session, ids)
    for restored_id in restored:
        document_repo.record_audit(session, "document.restore", "document", restored_id, {})
    session.commit()  # see delete_document: visibility must not race teardown
    return DocumentRestoreResponse(restored=restored, count=len(restored), failed=failed)  # type: ignore[arg-type]


@router.post("/import", summary="Import a corpus export (re-chunk + re-embed in background)")
async def import_corpus(payload: CorpusImportRequest) -> CorpusImportResponse:
    """Restore an export from GET /export; duplicate URLs refresh in place."""
    if payload.version != 1:
        raise ValidationError(f"Unsupported export version {payload.version} (expected 1)")
    return await _run_corpus_import(payload.documents, collection_id=payload.collection_id)


@router.post("/import/encrypted", summary="Import a passphrase-encrypted corpus export (F-SAFE-04)")
async def import_corpus_encrypted(payload: EncryptedImportRequest) -> CorpusImportResponse:
    """Decrypt an /export/encrypted envelope, then run the normal import."""
    import json

    try:
        plaintext = corpus_crypto.decrypt_export(payload.passphrase, payload.envelope)
    except corpus_crypto.DecryptError as exc:
        raise ValidationError(str(exc)) from exc
    try:
        data = json.loads(plaintext.decode("utf-8"))
        parsed = CorpusImportRequest.model_validate(data)
    except Exception as exc:  # noqa: BLE001 - corrupted/unexpected plaintext
        raise ValidationError("Decrypted file is not a valid corpus export") from exc
    if parsed.version != 1:
        raise ValidationError(f"Unsupported export version ({parsed.version}) (expected 1)")
    # The destination is chosen at import time (the request), not inside the
    # encrypted envelope - so the request's collection wins if it carries one.
    return await _run_corpus_import(parsed.documents, collection_id=payload.collection_id or parsed.collection_id)


async def _run_corpus_import(
    items: list[DocumentExportItem], collection_id: uuid.UUID | None = None
) -> CorpusImportResponse:
    from starlette.concurrency import run_in_threadpool

    job_ids: list[uuid.UUID] = []
    skipped: list[dict[str, Any]] = []
    imported = 0
    for item in items:
        text = "\n\n".join(
            chunk.content
            for chunk in sorted(item.chunks, key=lambda c: c.chunk_index)
            if chunk.content.strip()
        )
        if not text.strip():
            skipped.append({"url": item.url, "error": "no chunk text"})
            continue
        try:
            prepared = await run_in_threadpool(
                pipeline.prepare_document,
                url=item.url,
                title=item.title,
                text=text,
                source="import",
                tags=item.tags or None,
                # Restoring your own backup must not be refused by the
                # do-not-save list (F-SAFE-02) — those pages were saved on purpose.
                enforce_never_save=False,
                collection_id=collection_id,
            )
        except Exception as exc:  # noqa: BLE001 - one bad item must not sink the import
            logger.exception("corpus import item failed", extra=log_data(url=item.url, error=str(exc)[:200]))
            skipped.append({"url": item.url, "error": str(exc)[:200]})
            continue
        imported += 1
        with session_scope() as audit_session:
            document_repo.record_audit(
                audit_session, "document.import", "document", prepared.document_id, {"url": item.url}
            )
        if prepared.job_id:
            pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
            job_ids.append(uuid.UUID(prepared.job_id))
    logger.info("corpus import finished", extra=log_data(imported=imported, skipped=len(skipped)))
    return CorpusImportResponse(imported=imported, job_ids=job_ids, skipped=skipped)


@router.post("/delete-all", response_model=DeleteAllResponse, summary="Delete every document (guarded; soft by default)")
async def delete_all(payload: DeleteAllRequest, session: SessionDep) -> DeleteAllResponse:
    """
    “Delete all my data” (U-DATA-07): requires ``{"confirm": true}``. Soft by
    default (everything lands in Trash, restorable); ``permanent: true`` erases
    the corpus **and the chat history**. Chat threads are user content too, so
    "erase everything" must not leave conversations behind while their cited
    documents are gone.
    """
    if payload.confirm is not True:
        raise ValidationError('Pass {"confirm": true} to delete all documents')
    from starlette.concurrency import run_in_threadpool

    conversations = 0
    messages = 0
    if payload.permanent:
        all_ids = list(session.scalars(select(Document.id)).all())
        # Erasing the whole corpus while a 600-page import is still embedding is
        # exactly when the cascade/job deadlock bites, so quiesce first.
        await pipeline.await_document_jobs([str(i) for i in all_ids])
        affected = await run_in_threadpool(document_repo.delete_many, session, all_ids)
        # Messages disappear with their conversation (ON DELETE CASCADE).
        conversations = int(session.scalar(select(func.count(Conversation.id))) or 0)
        messages = int(session.scalar(select(func.count(Message.id))) or 0)
        if conversations:
            session.execute(delete(Conversation))
    else:
        live_ids = list(
            session.scalars(select(Document.id).where(Document.deleted_at.is_(None))).all()
        )
        affected = document_repo.soft_delete_many(session, live_ids)
    document_repo.record_audit(
        session,
        "documents.delete_all",
        "corpus",
        "corpus",
        {
            "affected": len(affected),
            "permanent": payload.permanent,
            "conversations": conversations,
            "messages": messages,
        },
    )
    session.commit()
    logger.warning(
        "delete-all executed",
        extra=log_data(
            affected=len(affected),
            permanent=payload.permanent,
            conversations=conversations,
            messages=messages,
        ),
    )
    return DeleteAllResponse(
        affected=len(affected),
        permanent=payload.permanent,
        conversations=conversations,
        messages=messages,
    )


@router.post("/reindex", summary="Re-index selected documents, or the whole corpus with no ids")
async def reindex_corpus(session: SessionDep, payload: BulkReindexRequest | None = None) -> dict[str, Any]:
    """
    Re-index documents now, in the background; each document gets its own job
    (watch progress with ``GET /api/ingest/jobs`` or the Library activity list).

    Two scopes, one route:

    - **No body / ``ids=None`` — whole corpus, re-embed only.** The fast path
      used after an embedding-model switch: stored chunks are re-embedded in
      the active model's batches (:func:`pipeline.schedule_reindex_corpus`).
    - **``ids=[...]`` — exactly those documents, re-chunk + re-embed.** The
      selection path (Library bulk bar): each document goes through the same
      prepare/schedule steps as ``POST /{id}/reindex``, so a chunk-size or
      cleaner change is honoured too. Unknown ids and documents with no stored
      text are reported in ``failed`` instead of failing the whole request.
    """
    if payload is not None and payload.ids is not None:
        from starlette.concurrency import run_in_threadpool

        scheduled: list[str] = []
        failed: list[dict[str, Any]] = []
        for document_id in payload.ids:
            try:
                prepared = await run_in_threadpool(_reindex_prepare, document_id)
            except NotFoundError:
                failed.append({"document_id": str(document_id), "error": "not found"})
                continue
            except Exception as exc:  # noqa: BLE001 - one bad id must not sink the batch
                logger.exception(
                    "bulk reindex prepare failed",
                    extra=log_data(document_id=str(document_id), error=str(exc)[:200]),
                )
                failed.append({"document_id": str(document_id), "error": str(exc)[:200]})
                continue
            if prepared is None:
                failed.append({"document_id": str(document_id), "error": "no stored text to re-index"})
                continue
            if prepared.job_id:
                pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
            scheduled.append(str(document_id))
            document_repo.record_audit(
                session, "document.reindex", "document", document_id, {"scope": "selected"}
            )
        logger.info(
            "bulk reindex scheduled",
            extra=log_data(documents=len(scheduled), failed=len(failed)),
        )
        session.commit()
        return {
            "scheduled": len(scheduled),
            "documents": scheduled,
            "failed": failed,
            "poll": "/api/ingest/jobs",
            "note": "Re-indexing started in the background; follow progress in the jobs list.",
        }

    doc_ids = [str(row[0]) for row in session.execute(select(Document.id)).all()]
    if not doc_ids:
        return {"scheduled": 0, "documents": [], "failed": []}
    pipeline.schedule_reindex_corpus(doc_ids)
    document_repo.record_audit(
        session,
        "corpus.reindex",
        "corpus",
        "corpus",
        {"documents": len(doc_ids), "scope": "all"},
    )
    session.commit()
    logger.info("reindex scheduled", extra=log_data(documents=len(doc_ids)))
    return {
        "scheduled": len(doc_ids),
        "documents": doc_ids,
        "failed": [],
        "poll": "/api/ingest/jobs",
        "note": "Re-embedding started in the background using the configured embedding model's batch size.",
    }
