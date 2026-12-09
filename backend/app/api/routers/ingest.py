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
import hashlib
import json
import mimetypes
import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile, status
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
from app.services import bookmarks as bookmark_service
from app.services import documents as document_repo
from app.services import never_save as never_save_service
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
            collection_id=payload.collection_id,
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
        prepared = await pipeline.ingest_url(payload.url, tags=payload.tags, collection_id=payload.collection_id)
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
        collection_id=payload.collection_id,
    )
    if prepared.job_id:
        pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
    return _prepared_to_response(prepared)


# --------------------------------------------------------------------------- #
# drag-and-drop files (F-UX-05)
# --------------------------------------------------------------------------- #

#: Text-like uploads decoded as UTF-8 and chunked like a pasted note.
TEXT_UPLOAD_SUFFIXES = {".txt", ".md", ".markdown", ".csv", ".json", ".log", ".xml"}
HTML_UPLOAD_SUFFIXES = {".html", ".htm"}
#: Per-file cap for the dropzone; the central body cap (MAX_UPLOAD_MB) still applies.
MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024


def extract_pdf_text(data: bytes) -> str:
    """Best-effort PDF text via whichever PDF library is installed (pypdf/PyPDF2/fitz)."""
    try:
        from pypdf import PdfReader  # type: ignore[import-not-found]
    except ImportError:
        try:
            from PyPDF2 import PdfReader  # type: ignore[import-not-found,no-redef]
        except ImportError:
            PdfReader = None  # type: ignore[assignment]
    if PdfReader is not None:
        import io

        reader = PdfReader(io.BytesIO(data))
        return "\n\n".join((page.extract_text() or "") for page in reader.pages)
    try:
        import fitz  # type: ignore[import-not-found]
    except ImportError as exc:
        raise ValueError(
            "PDF text extraction is not installed on this backend - install it with "
            "`pip install pypdf` (then restart), or save the page by URL / paste its text instead."
        ) from exc
    doc = fitz.open(stream=data, filetype="pdf")  # pragma: no cover - optional dependency
    return "\n\n".join(page.get_text() for page in doc)  # pragma: no cover


def decode_upload(filename: str, data: bytes) -> tuple[str, str]:
    """
    ``(kind, text)`` for one dropped file, where kind is ``"html"`` or ``"text"``.

    Pure function (no DB, no pipeline) so the dropzone rules are unit-testable:
    same content under the same name always yields the same text, and anything
    unsupported raises ``ValueError`` with a reason the UI can show verbatim.
    """
    suffix = Path(filename or "").suffix.lower()
    if suffix in HTML_UPLOAD_SUFFIXES or (data[:512].lstrip().lower().startswith(b"<!doctype html") if data else False):
        return "html", data.decode("utf-8", errors="replace")
    if suffix == ".pdf" or data[:5] == b"%PDF-":
        return "text", extract_pdf_text(data)
    if suffix in TEXT_UPLOAD_SUFFIXES or suffix == "":
        return "text", data.decode("utf-8", errors="replace")
    guessed = mimetypes.guess_type(filename or "")[0] or ""
    if guessed.startswith("text/"):
        return "text", data.decode("utf-8", errors="replace")
    raise ValueError(
        f"Unsupported file type “{suffix or filename}”. Drop .txt, .md, .html, .csv, .json or .pdf files."
    )


@router.post(
    "/file",
    response_model=None,
    summary="Index dropped files (.txt/.md/.html/.csv/.json/.pdf) - the Library dropzone",
)
async def ingest_files(
    files: list[UploadFile] = File(...),
    tags: str | None = Form(default=None, description="Comma-separated tags applied to every file"),
    collection_id: str | None = Form(default=None, description="File every accepted file into this collection"),
) -> dict[str, Any]:
    """Each file is ingested independently; failures land in ``rejected`` (F-UX-05)."""
    parsed_tags = [t.strip().lower() for t in (tags or "").split(",") if t.strip()][:12] or None
    accepted: list[dict[str, Any]] = []
    rejected: list[dict[str, Any]] = []
    for upload in files[:50]:
        filename = Path(upload.filename or "dropped-file").name
        try:
            data = await upload.read()
            if len(data) > MAX_UPLOAD_FILE_BYTES:
                raise ValueError(f"“{filename}” is {len(data) // (1024 * 1024)} MB - the dropzone accepts at most 10 MB per file")
            if not data.strip():
                raise ValueError(f"“{filename}” is empty")
            kind, text = await run_in_threadpool(decode_upload, filename, data)
            if len(text.strip()) < 20:
                raise ValueError(f"“{filename}” has too little readable text to index")
            # Content-addressed URL: re-dropping the same file refreshes the same
            # document instead of creating a duplicate row.
            digest = hashlib.sha256(data).hexdigest()[:16]
            prepared = await run_in_threadpool(
                pipeline.prepare_document,
                url=f"upload://{digest}/{filename}",
                title=Path(filename).stem or filename,
                html=text if kind == "html" else None,
                text=text if kind == "text" else None,
                source="upload",
                tags=parsed_tags,
                collection_id=collection_id,
            )
            if prepared.job_id:
                pipeline.schedule_embedding_job(prepared.job_id, prepared.document_id)
            accepted.append({**prepared.as_dict(), "filename": filename})
        except Exception as exc:  # noqa: BLE001 - one bad file must not sink the drop
            rejected.append({"filename": filename, "error": str(exc)[:300]})
            logger.warning("dropped file rejected", extra=log_data(filename=filename, error=str(exc)[:200]))
    return {"accepted": accepted, "rejected": rejected, "count": len(accepted)}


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
                prepared = await pipeline.ingest_url(url, tags=data.get("tags"), collection_id=payload.collection_id)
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
                    collection_id=payload.collection_id,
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


@router.post(
    "/bookmarks",
    response_model=None,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Import a browser bookmark export (.html) — folders become tags (F-USR-05)",
)
async def ingest_bookmarks(
    file: UploadFile = File(...),
    collection_id: str | None = Form(default=None, description="File every imported bookmark into this collection"),
) -> dict[str, Any]:
    """
    Parse a Netscape bookmark export and save every unique page in the
    background (bounded concurrency), so a 500-bookmark file answers at once.
    Do-not-save hosts are filtered synchronously and reported back.
    """
    data = await file.read()
    items = await run_in_threadpool(bookmark_service.parse_bookmarks, data)
    if not items:
        raise ValidationError(
            "No bookmarks found in that file. Export your bookmarks as an HTML file "
            "(Chrome: chrome://bookmarks → ⋮ → Export; Firefox: Library → Import and Backup → Export Bookmarks to HTML)."
        )

    from app.db.database import session_scope

    with session_scope() as session:
        patterns = never_save_service.load_patterns(session)
    blocked: list[str] = []
    allowed: list[dict[str, Any]] = []
    for item in items:
        if never_save_service.matching_pattern(item["url"], patterns):
            blocked.append(item["url"])
        else:
            allowed.append(item)

    # Bounded concurrency: 300 bookmarks at once would stampede CPU cleaning
    # and the local embedding daemon (which serializes anyway) — 2 polite
    # fetches at a time keeps health probes and the UI responsive throughout.
    semaphore = asyncio.Semaphore(2)

    async def save_one(entry: dict[str, Any]) -> None:
        async with semaphore:
            try:
                await pipeline.ingest_url(entry["url"], tags=entry["tags"] or None, collection_id=collection_id)
            except Exception as exc:  # noqa: BLE001 - one dead link must not kill the batch
                logger.warning(
                    "bookmark import failed for one URL",
                    extra=log_data(url=entry["url"], error=str(exc)[:200]),
                )

    for entry in allowed:
        task = asyncio.create_task(save_one(entry))
        _BACKGROUND_BOOKMARK_TASKS.add(task)
        task.add_done_callback(_BACKGROUND_BOOKMARK_TASKS.discard)

    logger.info(
        "bookmark import queued",
        extra=log_data(queued=len(allowed), blocked=len(blocked)),
    )
    return {
        "queued": len(allowed),
        "blocked": blocked,
        "blocked_count": len(blocked),
        "total": len(items),
        "folders": len({folder for item in items for folder in item["folders"]}),
    }


_BACKGROUND_BOOKMARK_TASKS: set[asyncio.Task[Any]] = set()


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
