"""
Ingestion endpoints.

Contract with the Chrome extension (unchanged from the original spec):
``POST /api/ingest`` with inline ``html_content`` returns immediately with a
``job_id``; embeddings finish in the background and the client polls
``GET /api/ingest/status/{job_id}``.

Extra entry points, all feeding the same pipeline:

* ``POST /api/ingest/url``   - backend fetches the page (no extension needed)
* ``POST /api/ingest/text``  - paste a note / markdown, or a page whose HTML is
  unavailable (PDF viewer, canvas reader)
* ``POST /api/ingest/bulk``  - "save all tabs" from the extension

CPU work (BeautifulSoup + chunking on possibly 2 MB of markup) is dispatched with
``run_in_threadpool`` so a big save cannot stall the event loop and freeze other
users' streams.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from app.api.deps import SessionDep
from app.api.serializers import job_status_payload
from app.core.config import settings
from app.core.exceptions import NotFoundError, ValidationError
from app.core.logging import get_logger, log_data
from app.schemas.ingest import (
    BulkIngestItem,
    BulkIngestRequest,
    IngestRequest,
    IngestResponse,
    IngestStatusResponse,
    IngestTextRequest,
    IngestUrlRequest,
)
from app.services import documents as document_repo
from app.services.ingestion import pipeline
from app.utils.url import normalize_url

logger = get_logger(__name__)
router = APIRouter(prefix="/ingest", tags=["ingest"])


def _prepared_to_response(prepared: pipeline.PreparedDocument) -> IngestResponse:
    return IngestResponse(
        document_id=uuid.UUID(prepared.document_id),
        job_id=uuid.UUID(prepared.job_id) if prepared.job_id else None,
        status=prepared.status,  # type: ignore[arg-type]
        chunk_count=prepared.chunk_count,
        created=prepared.created,
        duplicate_of=prepared.duplicate_of,
        warnings=prepared.warnings,
        stats=prepared.stats,
        poll_url=f"/api/ingest/status/{prepared.job_id}" if prepared.job_id else None,
    )


@router.post(
    "",
    response_model=IngestResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Save a page from inline HTML (browser extension entry point)",
)
async def ingest_page(payload: IngestRequest) -> IngestResponse:
    """
    Clean + chunk + store, then embed in the background.

    Returns **202 Accepted**: the document exists and is being indexed, which is
    the honest status code for "queued, not done". Poll ``poll_url`` (or the
    document's ``status``) for progress.
    """
    url = (payload.url or "").strip()
    if not url:
        raise ValidationError("url is required")

    try:
        prepared = await run_in_threadpool(
            pipeline.prepare_document,
            url=url,
            title=payload.title,
            html=payload.html_content,
            text=payload.text,
            source=payload.source,
            tags=payload.tags,
            metadata=payload.metadata,
        )
    except ValidationError:
        raise
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("ingest preparation failed")
        raise HTTPException(
            status_code=500, detail=f"Ingestion failed while processing the page: {exc}"
        ) from exc

    if prepared.job_id:
        pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
    logger.info(
        "page ingested",
        extra=log_data(
            document_id=prepared.document_id,
            job_id=prepared.job_id,
            chunks=prepared.chunk_count,
            url=normalize_url(url)[:120],
        ),
    )
    return _prepared_to_response(prepared)


@router.post(
    "/url",
    response_model=IngestResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Fetch a URL server-side and index it",
)
async def ingest_url(payload: IngestUrlRequest) -> IngestResponse:
    """
    Give us a link, we fetch and index it.

    Static/markup pages work well; heavily client-rendered sites may return a thin
    shell - the response then carries a warning and you should use the extension.
    """
    # Reject "not a url at all" here, with the reason, instead of letting the
    # fetcher fail and reporting it as a gateway error: a bad input is a client
    # error (422) and the message should name the field.
    from app.utils.url import looks_like_url

    if not looks_like_url(payload.url):
        raise ValidationError(f"url does not look like a web address: {payload.url!r}")

    try:
        prepared = await pipeline.ingest_url(payload.url, tags=payload.tags)
    except ValidationError:
        raise
    except Exception as exc:
        logger.exception("url ingest failed")
        raise HTTPException(status_code=502, detail=f"Could not ingest {payload.url}: {exc}") from exc
    return _prepared_to_response(prepared)


@router.post(
    "/text",
    response_model=IngestResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Index pasted text or markdown",
)
async def ingest_text(payload: IngestTextRequest) -> IngestResponse:
    """
    Quick capture: notes, chat excerpts, PDF text copied from a reader.

    ``url`` is optional; a synthetic ``note://`` URL is used as the dedupe key so
    pasted notes still participate in the unique-URL contract.
    """
    url = (payload.url or "").strip() or f"note://{uuid.uuid4().hex[:12]}"
    prepared = await run_in_threadpool(
        pipeline.prepare_document,
        url=url,
        title=payload.title,
        text=payload.text,
        source="manual",
        tags=payload.tags,
    )
    if prepared.job_id:
        pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
    return _prepared_to_response(prepared)


@router.post(
    "/bulk",
    response_model=None,
    summary="Save many pages at once (extension: 'Save all tabs')",
)
async def ingest_bulk(payload: BulkIngestRequest) -> dict[str, Any]:
    """
    Each item is processed independently; per-item failures are reported in
    ``rejected`` instead of aborting the batch.
    """
    accepted: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []

    async def one(item: BulkIngestItem) -> None:
        data = item.model_dump()
        url = (data.get("url") or "").strip()
        try:
            if payload.fetch:
                prepared = await pipeline.ingest_url(url, tags=data.get("tags"))
            else:
                # Inline HTML (or visible text) scraped from the tab by the extension.
                html = data.get("html_content")
                text = data.get("text")
                if not html and not text:
                    raise ValidationError("fetch=false requires html_content or text on each item")
                prepared = await run_in_threadpool(
                    pipeline.prepare_document,
                    url=url,
                    title=data.get("title"),
                    html=html,
                    text=text,
                    source="extension",
                    tags=data.get("tags"),
                )
                if prepared.job_id:
                    pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
            accepted.append(prepared.as_dict())
        except Exception as exc:  # noqa: BLE001 - one bad tab must not kill the batch
            rejected.append({"url": url, "error": str(exc)[:300]})

    # Bound concurrency: 50 tabs at once would stampede the embedding quota.
    semaphore = asyncio.Semaphore(5)

    async def guarded(item: BulkIngestItem) -> None:
        async with semaphore:
            await one(item)

    await asyncio.gather(*(guarded(item) for item in payload.items))
    return {"accepted": accepted, "rejected": rejected, "count": len(accepted)}


@router.get(
    "/status/{job_id}",
    response_model=IngestStatusResponse,
    summary="Poll embedding progress for one ingestion job",
)
def job_status(job_id: uuid.UUID, session: SessionDep) -> IngestStatusResponse:
    job = document_repo.get_job(session, job_id)
    if job is None:
        raise NotFoundError(f"Ingestion job {job_id} not found (it may have been removed with its document)")
    return IngestStatusResponse(**job_status_payload(job))  # type: ignore[arg-type]


@router.get("/jobs", summary="Recent ingestion jobs (newest first)")
def recent_jobs(
    session: SessionDep,
    limit: int = Query(20, ge=1, le=100),
    status_filter: str | None = Query(
        None, alias="status", description="queued|processing|completed|partial|failed"
    ),
) -> dict[str, Any]:
    """Used by the dashboard's activity list."""
    from sqlalchemy import select
    from sqlalchemy.orm import joinedload

    from app.models import IngestionJob

    limit = max(1, min(limit, 100))
    # Eager-load the document: the feed shows a title and host per row, and
    # without the join every row falls back to the same placeholder text.
    stmt = (
        select(IngestionJob)
        .options(joinedload(IngestionJob.document))
        .order_by(IngestionJob.created_at.desc())
        .limit(limit)
    )
    if status_filter:
        stmt = stmt.where(IngestionJob.status == status_filter)
    jobs = list(session.scalars(stmt).all())
    from app.api.serializers import job_payload

    return {
        "items": [job_payload(job, document=job.document) for job in jobs],
        "count": len(jobs),
        "max_html_chars": settings.max_html_chars,
    }


def _jobs_snapshot(limit: int = 20) -> dict[str, Any]:
    """One snapshot in the ``GET /jobs`` shape, in its own committed session."""
    from sqlalchemy import select
    from sqlalchemy.orm import joinedload

    from app.api.serializers import job_payload
    from app.db.database import session_scope
    from app.models import IngestionJob

    stmt = (
        select(IngestionJob)
        .options(joinedload(IngestionJob.document))
        .order_by(IngestionJob.created_at.desc())
        .limit(max(1, min(limit, 100)))
    )
    with session_scope() as session:
        jobs = list(session.scalars(stmt).all())
        return {
            "items": [job_payload(job, document=job.document) for job in jobs],
            "count": len(jobs),
        }


@router.get("/jobs/stream", summary="Stream ingestion job progress as it changes (SSE)")
async def jobs_stream(request: Request, limit: int = Query(20, ge=1, le=100)) -> StreamingResponse:
    """
    Live progress feed (U-ING-04): emits the recent-jobs snapshot whenever it
    changes (polled server-side every second over short-lived sessions), so
    the UI watcher no longer round-trips per job per poll. Clients that
    cannot hold a stream fall back to ``GET /jobs`` / ``/status/{id}``
    polling, which OpenAPI keeps unchanged.
    """

    async def _generate():
        last = None
        while not await request.is_disconnected():
            try:
                snapshot = await asyncio.to_thread(_jobs_snapshot, limit)
                encoded = json.dumps(snapshot, default=str)
            except Exception:  # noqa: BLE001 - a snapshot failure must not kill the stream
                encoded = None
            if encoded is not None and encoded != last:
                yield f"data: {encoded}\n\n"
                last = encoded
            await asyncio.sleep(1)

    return StreamingResponse(
        _generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
