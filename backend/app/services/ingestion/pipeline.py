"""
Ingestion pipeline: HTML/text in, searchable chunks out.

Shape of the pipeline (LangChain where it pays, hand-written where it does not):

    raw HTML
      -> HTMLCleaner         (noise/hidden/boilerplate removal, BeautifulSoup+lxml)
      -> TextExtractor       (typed blocks + heading breadcrumbs)
      -> BlockChunker        (a langchain_text_splitters.TextSplitter subclass)
      -> chunk rows           (visible to the UI immediately, embedding NULL)
      -> EmbeddingService    (LangChain Gemini embeddings, batched + throttled)
      -> vectors + status     (completed | partial | failed, derived from reality)

Design points that matter for reliability:

* **The HTTP request only does the cheap work.** Cleaning + chunking is
  milliseconds and stays inline, so ``POST /api/ingest`` always returns a job id
  fast; embedding (the slow, quota-bound part) runs as a task.
* **Progress is in the database**, not in files, so the UI can poll, a restart can
  reconcile, and Docker needs no extra volume.
* **Per-batch failure isolation**: one bad chunk marks that chunk failed, the rest
  still index. ``PARTIAL`` is an honest state, and better than failing a 300-chunk
  page because chunk 47 timed out.
* **Dedupe by content hash** as well as URL: saving the same article from two links
  must not double the corpus.
"""

from __future__ import annotations

import asyncio
import re
import shutil
import subprocess
import time
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from sqlalchemy import func, select

from app.core.config import settings
from app.core.exceptions import NotFoundError, ValidationError
from app.core.logging import get_logger, log_data
from app.core.sanitize import sanitize_text
from app.db.database import db_call, session_scope
from app.models import Collection, Document, DocumentChunk, IngestionJob, IngestionStatus, JobStatus
from app.services import documents as document_repo
from app.services.cleaning.html_cleaner import HTMLCleaner
from app.services.cleaning.text_extractor import TextExtractor
from app.services.embedding.service import active_vector_space, get_embedding_provider
from app.services.ingestion import fetcher

if TYPE_CHECKING:  # annotation-only; the runtime import is deferred to _components()
    from app.services.chunking.splitter import BlockChunker

logger = get_logger(__name__)

_cleaner: HTMLCleaner | None = None
_extractor: TextExtractor | None = None
_chunker: BlockChunker | None = None


def _components() -> tuple[HTMLCleaner, TextExtractor, BlockChunker]:
    """
    Module-level singletons: parser setup has a real cost and these are stateless.

    Built into locals and published only after *all three* succeed, so a bad
    configuration (e.g. a chunker that raises at construction) can never leave a
    half-populated cache where later calls receive ``None`` components.

    The chunker import is deliberately *inside* this function. `BlockChunker`
    subclasses ``langchain_text_splitters.TextSplitter``, and importing that
    package eagerly pulls in sentence-transformers -> torch + transformers +
    scikit-learn (~7.5 s of imports) even though only the pure-Python splitter
    part is used. Deferring it keeps that cost out of the app's import path, so
    booting the API is fast; the first ingestion in a fresh process pays it once,
    inside a worker thread, and every later save is unaffected. Nothing else in
    the boot path needs the splitter - only chunking does.
    """
    global _cleaner, _extractor, _chunker
    if _cleaner is None or _extractor is None or _chunker is None:
        from app.services.chunking.splitter import BlockChunker

        cleaner, extractor, chunker = HTMLCleaner(), TextExtractor(), BlockChunker()
        _cleaner, _extractor, _chunker = cleaner, extractor, chunker
    return _cleaner, _extractor, _chunker


@dataclass
class PreparedDocument:
    """Result of the synchronous half of ingestion."""

    document_id: str
    job_id: str | None
    status: str
    chunk_count: int
    created: bool = False
    duplicate_of: str | None = None
    warnings: list[str] = field(default_factory=list)
    stats: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {
            "document_id": self.document_id,
            "job_id": self.job_id,
            "status": self.status,
            "chunk_count": self.chunk_count,
            "created": self.created,
            "duplicate_of": self.duplicate_of,
            "warnings": self.warnings,
            "stats": self.stats,
        }


# --------------------------------------------------------------------------- #
# stage 1: prepare (sync CPU work, runs inside the request)
# --------------------------------------------------------------------------- #


def _never_save_reason(url: str) -> str | None:
    """F-SAFE-02: the refusal reason when ``url``'s host is do-not-save, else None."""
    from app.services import never_save as never_save_service

    with session_scope() as session:
        return never_save_service.blocked_reason(url, never_save_service.load_patterns(session))


def _assert_html_within_limits(html: str) -> None:
    """
    Size guard that measures *readable text*, not raw markup.

    A normal article carries several times its text length in markup (a Wikipedia
    page is ~150k chars of text inside ~2.3M chars of HTML), so a raw-char cap
    rejected pages the user could actually use (reported 2026-12-08). We cap the
    text we will embed, and keep a separate hard ceiling so a pathological
    document cannot exhaust memory.
    """
    raw_len = len(html)
    readable = fetcher.visible_text_estimate(html) if raw_len > settings.max_html_chars else raw_len
    if readable > settings.max_html_chars:
        raise ValidationError(
            f"page has {readable} chars of readable text, above MAX_HTML_CHARS={settings.max_html_chars}"
        )
    hard_cap = max(settings.max_html_chars * 8, settings.url_fetch_max_bytes)
    if raw_len > hard_cap:
        raise ValidationError(
            f"html_content is {raw_len} chars, above the hard cap of {hard_cap} "
            "(markup this large is refused even when the readable text is small)"
        )


def prepare_document(
    *,
    url: str,
    title: str | None = None,
    html: str | None = None,
    text: str | None = None,
    source: str = "extension",
    tags: Sequence[str] | None = None,
    metadata: dict[str, Any] | None = None,
    enforce_never_save: bool = True,
    collection_id: str | uuid.UUID | None = None,
) -> PreparedDocument:
    """
    Clean, extract, chunk and persist a document (embeddings still pending).

    Provide either ``html`` (a page) or ``text`` (a note/markdown paste).
    ``enforce_never_save=False`` is for corpus import/restore, which must be
    able to bring back pages the user saved before adding them to the list.

    ``collection_id`` files the document into that collection in the SAME
    transaction as the document itself - a drag-drop, a save, an import or a
    bookmark batch all land in the collection the user had selected, never
    unfiled. It also refreshes the membership of a re-saved duplicate, so the
    rule holds on the second save too.
    """
    if not (html or text):
        raise ValidationError("Either html_content or text is required")
    if enforce_never_save:
        reason = _never_save_reason(url)
        if reason:
            raise ValidationError(reason)
    if html:
        _assert_html_within_limits(html)

    cleaner, extractor, chunker = _components()
    started = time.perf_counter()
    warnings: list[str] = []

    if html:
        cleaned = cleaner.clean(html)
        extracted = extractor.extract_html(cleaned.html)
        blocks, body = extracted.blocks, extracted.markdown
        derived_title = sanitize_text(title) or sanitize_text(cleaned.title) or None
        meta = {
            "description": cleaned.description,
            "site_name": cleaned.site_name,
            "author": cleaned.author,
            "language": cleaned.language,
            "published_at": cleaned.published_at,
        }
        stats: dict[str, Any] = {"cleaning": cleaned.stats, "extraction": extracted.stats}
    else:
        # Pasted note / markdown: no HTML to clean, so synthesise paragraph blocks.
        body = (text or "").strip()
        blocks, extracted = _blocks_from_text(body), None
        derived_title = sanitize_text(title, limit=300) or sanitize_text(body.splitlines()[0][:120]) or "Untitled note"
        meta, stats = {}, {}
        warnings.append("plain-text ingestion: no HTML structure to preserve")

    if not body or len(body.strip()) < 40:
        # Nothing worth indexing - fail with an actionable message instead of
        # storing an empty document the user can neither search nor understand.
        raise ValidationError(
            "No readable content could be extracted from this page. It is probably "
            "JavaScript-rendered or login-only: scroll to the bottom, wait for it to "
            "finish loading, then save again - or paste the text directly."
        )

    # Resolve the target collection before any expensive work: a typo or a
    # deleted collection must fail here, not after the chunking is done.
    target_collection_id: uuid.UUID | None = None
    if collection_id is not None:
        try:
            target_collection_id = uuid.UUID(str(collection_id))
        except (ValueError, AttributeError, TypeError) as exc:
            raise ValidationError(f"collection_id must be a UUID (got {collection_id!r})") from exc
        with session_scope() as session:
            if session.get(Collection, target_collection_id) is None:
                raise ValidationError(f"Collection {target_collection_id} not found")

    chunks = chunker.chunk_blocks(blocks, document_title=derived_title, document_url=url)
    if not chunks:
        raise ValidationError("Content was extracted but produced no indexable chunks")

    content_hash = document_repo.hash_content(body)

    with session_scope() as session:
        # Cross-URL duplicate: same text, different link. Report it, keep the first.
        existing_same_content = session.scalar(select(Document).where(Document.content_hash == content_hash))
        document, created = document_repo.upsert_from_page(
            session,
            url=url,
            title=derived_title or "Untitled",
            html=html or "",
            source=source,
            text=body,
            extraction_stats={**stats, "prepared_ms": round((time.perf_counter() - started) * 1000, 1)},
            tags=tags,
            **{k: v for k, v in meta.items() if v is not None},
        )
        if existing_same_content is not None and str(existing_same_content.id) != str(document.id):
            warnings.append(
                f"identical content already saved as document {existing_same_content.id}; re-saved under this URL"
            )
        if metadata:
            merged = dict(document.extra_metadata or {})
            merged.update(metadata)
            document.extra_metadata = merged

        document_repo.insert_chunks(
            session,
            document.id,
            [
                {
                    "chunk_index": chunk.chunk_index,
                    "content": chunk.content,
                    "heading_path": chunk.heading_path,
                    "block_type": chunk.block_type,
                    "token_estimate": chunk.token_estimate,
                    "char_count": chunk.char_count,
                }
                for chunk in chunks
            ],
        )
        job = document_repo.create_job(
            session,
            document,
            total_chunks=len(chunks),
            options={
                "chunker": "BlockChunker",
                "blocks": len(blocks),
                "source_kind": "html" if html else "text",
                # Which embedding space these vectors belong to. Recorded at prepare
                # time (the label is derived from settings, no network needed) so the
                # stale-corpus check in /api/providers can tell "re-index me" from
                # "already current" after a provider/model/dimension change. Old jobs
                # simply have no label, which the check reports as unknown rather than
                # nagging about a corpus it cannot classify.
                "embedding": active_vector_space(),
            },
        )
        document_id, job_id = str(document.id), str(job.id)
        # Honest at-rest state until a worker picks the job up: queued (the
        # worker gate flips job+document to running/processing when it starts).
        document_repo.set_status(session, document.id, IngestionStatus.QUEUED.value)
        # Same transaction, so the document is never visible unfiled: whatever
        # the user added while a collection was selected lands in it.
        if target_collection_id is not None:
            document_repo.add_document_collection(session, document, target_collection_id)
    logger.info(
        "document prepared",
        extra=log_data(
            document_id=document_id,
            job_id=job_id,
            chunks=len(chunks),
            words=sum(c.token_estimate for c in chunks) // 2,
            ms=round((time.perf_counter() - started) * 1000, 1),
        ),
    )
    # F-DEV-07: notify subscribers (daemon threads inside fire_event — never
    # blocks the save; titles/urls/counts only, no body content).
    from app.services import webhooks as webhook_service

    webhook_service.fire_event(
        "document.saved",
        {
            "document_id": document_id,
            "job_id": job_id,
            "title": derived_title,
            "url": url,
            "source": source,
            "chunks": len(chunks),
        },
    )
    return PreparedDocument(
        document_id=document_id,
        job_id=job_id,
        status=IngestionStatus.PROCESSING.value,
        chunk_count=len(chunks),
        created=created,
        warnings=warnings,
        stats=stats,
    )


def _blocks_from_text(text: str) -> list[Any]:
    """
    Plain text / markdown -> extractor-compatible blocks.

    Split on blank lines; fenced code blocks and headings are typed so the
    chunker treats them correctly (code is never sentence-split).
    """
    from app.services.cleaning.text_extractor import ContentBlock

    blocks: list[ContentBlock] = []
    for para in [p.strip() for p in re.split(r"\n[ \t]*\n", text or "") if p.strip()]:
        if para.startswith("```"):
            body = para.strip("`").strip()
            blocks.append(ContentBlock(text=body, block_type="code", index=len(blocks)))
            continue
        heading = re.match(r"^(#{1,6})\s+(.*)$", para.splitlines()[0])
        if heading and len(para.splitlines()) <= 2:
            blocks.append(
                ContentBlock(
                    text=heading.group(2).strip(),
                    block_type="heading",
                    heading_level=len(heading.group(1)),
                    index=len(blocks),
                )
            )
            continue
        blocks.append(ContentBlock(text=para, block_type="paragraph", index=len(blocks)))
    return blocks


# --------------------------------------------------------------------------- #
# stage 2: embed (async, runs as a background task)
# --------------------------------------------------------------------------- #


def _system_gpu_name() -> str:
    """First GPU's name + total VRAM from ``nvidia-smi`` ("" when unavailable)."""
    smi = shutil.which("nvidia-smi")
    if not smi:
        return ""
    try:
        out = subprocess.run(
            [smi, "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if out.returncode == 0 and out.stdout.strip():
            return out.stdout.strip().splitlines()[0].strip()
    except Exception:  # noqa: BLE001 - detection must never break a job
        return ""
    return ""


async def _log_gpu_status(job_id: str, provider: Any) -> None:
    """
    Log whether a GPU was found before an embedding job runs (ingest + re-index).

    Three independent signals, logged together so "GPU not found" is diagnosable
    instead of a vibe:
      * ``torch_cuda`` - the backend process's own torch build (the pinned wheel
        is CPU-only, so this is False even on a GPU machine; it governs the
        cross-encoder reranker, not Ollama embeddings);
      * ``gpu_name`` - the system GPU from ``nvidia-smi``;
      * ``ollama_embedding_vram_bytes`` - VRAM Ollama reports for the loaded
        embedding model via ``/api/ps`` (== its full size means 100% GPU
        placement; 0/absent means not loaded yet or CPU placement).
    Never raises: detection is observability, not a gate.
    """
    try:
        torch_cuda = False
        torch_device = ""
        try:
            import torch

            torch_cuda = bool(torch.cuda.is_available())
            if torch_cuda:
                torch_device = torch.cuda.get_device_name(0)
        except Exception:  # noqa: BLE001
            pass

        gpu_name = await asyncio.to_thread(_system_gpu_name)

        ollama_loaded = False
        ollama_vram: int | None = None
        model_name = str(getattr(provider, "model", "") or "")
        if model_name and str(getattr(provider, "name", "")).startswith("ollama"):
            try:
                import httpx

                async with httpx.AsyncClient(timeout=2.0) as client:
                    resp = await client.get(f"{settings.ollama_embedding_url}/api/ps")
                    resp.raise_for_status()
                    for entry in resp.json().get("models", []):
                        if str(entry.get("name", "")).startswith(model_name):
                            ollama_loaded = True
                            ollama_vram = int(entry.get("size_vram") or 0)
                            break
            except Exception:  # noqa: BLE001 - daemon may be momentarily busy
                pass

        logger.info(
            "gpu check for embedding job",
            extra=log_data(
                job_id=job_id,
                gpu_found=bool(torch_cuda or gpu_name or (ollama_vram or 0) > 0),
                gpu_name=gpu_name or torch_device or "none-detected",
                torch_cuda=torch_cuda,
                ollama_embedding_model=model_name or None,
                ollama_embedding_loaded=ollama_loaded,
                ollama_embedding_vram_bytes=ollama_vram,
            ),
        )
    except Exception:  # noqa: BLE001 - logging must never fail the job
        logger.debug("gpu check failed", extra=log_data(job_id=job_id))


async def run_embedding_job(job_id: str, document_id: str) -> dict[str, Any]:
    """
    Embed every chunk of a document and store the vectors.

    Safe to run as a fire-and-forget ``asyncio.create_task``: nothing it does can
    raise into the request path, and it always leaves a terminal job status.
    """
    provider = await get_embedding_provider()
    await _log_gpu_status(job_id, provider)
    started = time.perf_counter()
    embedded = 0
    failed: list[dict[str, Any]] = []

    with session_scope() as session:
        job = session.get(IngestionJob, _uuid(job_id))
        if job is None:
            raise NotFoundError(f"Job {job_id} not found")
        pending = session.execute(
            select(DocumentChunk.chunk_index, DocumentChunk.content)
            .where(DocumentChunk.document_id == _uuid(document_id))
            .order_by(DocumentChunk.chunk_index)
        ).all()

    if not pending:
        await db_call(_finish, job_id, document_id, 0, 0, JobStatus.FAILED.value, "no chunks to embed")
        return {"status": "failed", "reason": "no chunks"}

    texts = [row[1] for row in pending]
    indices = [int(row[0]) for row in pending]

    # Title/heading hints must match how chunks were built, so recompute the same
    # prefix the chunker used rather than trusting a copy.
    with session_scope() as session:
        document = document_repo.get(session, document_id)
        title = document.title if document else None
        headings = dict(
            session.execute(
                select(DocumentChunk.chunk_index, DocumentChunk.heading_path).where(
                    DocumentChunk.document_id == _uuid(document_id)
                )
            ).all()
        )

    embed_inputs = [
        _with_heading(title, headings.get(index), text) for index, text in zip(indices, texts, strict=True)
    ]
    # The batch is the *provider's* size for the model in use (Gemini caps near
    # its API limit, Ollama caps small on purpose), not the raw config number - so
    # progress, per-batch persistence and the embed calls all agree.
    batch = max(1, getattr(provider, "batch_size", settings.embedding_batch_size))
    batches = [
        (indices[i : i + batch], embed_inputs[i : i + batch]) for i in range(0, len(embed_inputs), batch)
    ]

    logger.info(
        "embedding job started",
        extra=log_data(
            job_id=job_id, document_id=document_id, chunks=len(embed_inputs), batches=len(batches)
        ),
    )

    for position, (batch_indices, batch_texts) in enumerate(batches, start=1):
        try:
            # ``titles`` is passed for providers that accept a per-document title hint,
            # but it is not load-bearing here: every input already carries the
            # title/heading prefix (see _with_heading), and gemini-embedding-001
            # ignores the separate hint. Kept because it is free and it documents
            # intent for other providers.
            vectors = await provider.embed_documents(batch_texts, titles=[title or ""] * len(batch_texts))
        except Exception as exc:  # noqa: BLE001 - one bad batch must not kill the job
            logger.error(
                "embedding batch failed",
                extra=log_data(job_id=job_id, batch=position, error=str(exc)[:300]),
            )
            failed.extend({"index": i, "error": str(exc)[:300]} for i in batch_indices)
            continue

        pairs = list(zip(batch_indices, vectors, strict=True))
        await db_call(_store_batch, document_id, pairs)
        embedded += len(pairs)
        await db_call(_progress, job_id, embedded, len(failed))
        logger.debug(
            "embedding batch stored",
            extra=log_data(job_id=job_id, batch=position, of=len(batches), stored=len(pairs)),
        )

    status = await db_call(_finish, job_id, document_id, embedded, len(failed), None, None, failed)
    duration = round((time.perf_counter() - started) * 1000, 1)
    logger.info(
        "embedding job finished",
        extra=log_data(job_id=job_id, status=status, embedded=embedded, failed=len(failed), ms=duration),
    )
    # F-DEV-07: notify subscribers (fire-and-forget threads inside).
    from app.services import webhooks as webhook_service

    webhook_service.fire_event(
        "embedding.completed" if status in ("completed", "partial") else "embedding.failed",
        {
            "document_id": document_id,
            "job_id": job_id,
            "status": status,
            "embedded": embedded,
            "failed": len(failed),
            "duration_ms": duration,
        },
    )
    return {"status": status, "embedded": embedded, "failed": len(failed), "duration_ms": duration}


def _with_heading(title: str | None, heading_path: str | None, content: str) -> str:
    """Rebuild the chunker's embedding prefix (title + section breadcrumb)."""
    prefix = "\n".join(bit for bit in (title, heading_path) if bit)
    return f"{prefix}\n\n{content}" if prefix else content


def _store_batch(session: Any, document_id: str, pairs: list[tuple[int, Sequence[float]]]) -> int:
    return document_repo.set_embeddings(session, document_id, pairs)


def _progress(session: Any, job_id: str, embedded: int, failed: int) -> None:
    document_repo.update_job_progress(session, job_id, embedded=embedded, failed=failed)


def _finish(
    session: Any,
    job_id: str,
    document_id: str,
    embedded: int,
    failed_count: int,
    forced_status: str | None,
    forced_error: str | None,
    error_details: list[dict[str, Any]] | None = None,
) -> str:
    """Close the job, then derive the *document* status from what is really stored."""
    if forced_status:
        document_repo.update_job_progress(
            session, job_id, status=forced_status, error=forced_error, embedded=embedded, failed=failed_count
        )
        document_repo.set_status(session, document_id, IngestionStatus.FAILED.value, forced_error)
        return forced_status

    total = embedded + failed_count
    ratio = embedded / total if total else 0.0
    if ratio >= 1.0:
        status = JobStatus.COMPLETED.value
    elif ratio >= settings.min_embedded_ratio:
        status = JobStatus.PARTIAL.value
    else:
        status = JobStatus.FAILED.value
    document_repo.update_job_progress(
        session,
        job_id,
        status=status,
        embedded=embedded,
        failed=failed_count,
        error=forced_error
        or (f"{failed_count}/{total} chunks could not be embedded" if failed_count else None),
        error_details=error_details or [],
    )
    return document_repo.finalize(session, document_id)


# --------------------------------------------------------------------------- #
# task scheduling
# --------------------------------------------------------------------------- #

_BACKGROUND_TASKS: set[asyncio.Task[Any]] = set()

#: The same tasks, indexed by document id. Permanent deletes need this view: a
#: delete cascades into ``ingestion_jobs`` (FK ON DELETE CASCADE), and a job that
#: is still writing those rows makes the cascade and the writer lock the rows in
#: opposite orders - PostgreSQL then aborts one with ``DeadlockDetected`` (that
#: exact failure is why this index exists). ``await_document_jobs`` waits for
#: just the documents being deleted, so an unrelated long import never blocks it.
_DOCUMENT_TASKS: dict[str, set[asyncio.Task[Any]]] = {}


def _register_document_task(document_id: str, task: asyncio.Task[Any]) -> None:
    _DOCUMENT_TASKS.setdefault(str(document_id), set()).add(task)


def _discard_document_task(document_id: str, task: asyncio.Task[Any]) -> None:
    remaining = _DOCUMENT_TASKS.get(str(document_id))
    if remaining is None:
        return
    remaining.discard(task)
    if not remaining:
        _DOCUMENT_TASKS.pop(str(document_id), None)


def _prune_finished_document_tasks() -> None:
    """
    Drop every finished task from the index, whatever registered it.

    :func:`schedule_embedding_job` attaches a done-callback, so in normal
    operation the index is already clean; this makes the waiter self-healing too,
    so a path that registers a task without the callback (or a callback lost to
    a loop change) cannot leave a finished task making ``await_document_jobs``
    report a document as still embedding.
    """
    for document_id, group in list(_DOCUMENT_TASKS.items()):
        for task in list(group):
            if task.done():
                group.discard(task)
        if not group:
            _DOCUMENT_TASKS.pop(document_id, None)

#: At most this many embedding jobs run at once. Ollama serializes inference
#: anyway, so 300 simultaneous tasks only produced 300 "running at 0%"
#: zombies and starved health probes; with a gate, waiting jobs honestly sit
#: in pending/queued and the active ones make visible progress.
_EMBED_CONCURRENCY = 2
_embed_gate: asyncio.Semaphore | None = None
_embed_gate_loop: asyncio.AbstractEventLoop | None = None


def _get_embed_gate() -> asyncio.Semaphore:
    global _embed_gate, _embed_gate_loop
    loop = asyncio.get_running_loop()
    if _embed_gate is None or _embed_gate_loop is not loop:
        _embed_gate = asyncio.Semaphore(_EMBED_CONCURRENCY)
        _embed_gate_loop = loop
    return _embed_gate


def schedule_embedding_job(job_id: str, document_id: str) -> asyncio.Task[Any]:
    """
    Fire the embedding job on the running loop and keep a strong reference.

    ``asyncio.create_task`` alone is not enough: without a stored reference the
    task can be garbage-collected mid-flight (the docs warn about exactly this),
    so tasks are parked in a module-level set and discarded when done.
    """

    async def _guarded() -> None:
        try:
            async with _get_embed_gate():
                # Picked up by a worker: now — and only now — running/processing.
                with session_scope() as session:
                    document_repo.update_job_progress(
                        session, job_id, status=JobStatus.RUNNING.value
                    )
                    document_repo.set_status(
                        session, document_id, IngestionStatus.PROCESSING.value
                    )
                await run_embedding_job(job_id, document_id)
        except Exception:
            logger.exception("background embedding job crashed")
            with session_scope() as session:
                try:
                    document_repo.set_status(
                        session, document_id, IngestionStatus.FAILED.value, "embedding task crashed"
                    )
                    document_repo.update_job_progress(
                        session, job_id, status=JobStatus.FAILED.value, error="embedding task crashed"
                    )
                except Exception:  # pragma: no cover
                    logger.exception("could not record ingestion failure")

    task = asyncio.get_running_loop().create_task(_guarded(), name=f"embed-{job_id[:8]}")
    _BACKGROUND_TASKS.add(task)
    _register_document_task(document_id, task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)
    task.add_done_callback(lambda finished: _discard_document_task(document_id, finished))
    return task


async def await_pending_jobs(timeout: float = 30.0) -> None:
    """Used by tests and graceful shutdown to let jobs finish."""
    if not _BACKGROUND_TASKS:
        return
    await asyncio.wait_for(asyncio.gather(*list(_BACKGROUND_TASKS), return_exceptions=True), timeout=timeout)


async def await_document_jobs(document_ids: Sequence[str], timeout: float = 30.0) -> list[str]:
    """
    Wait for the embedding jobs of THESE documents, bounded by ``timeout``.

    The delete paths call this before they cascade: a running job updates
    ``ingestion_jobs`` rows in batches, and the delete's FK cascade wants those
    same rows, which is precisely the cycle PostgreSQL reports as a deadlock.
    Waiting for the writer (instead of racing it, and instead of cancelling a
    job that is 90% done) makes the two paths serial rather than concurrent.

    Returns the ids that are STILL running after the wait, so the caller can log
    it; never raises, and never waits for another document's work.
    """
    wanted = {str(d) for d in document_ids}
    if not wanted:
        return []
    tasks = [task for doc_id, group in _DOCUMENT_TASKS.items() if doc_id in wanted for task in group]
    if tasks:
        await asyncio.wait(tasks, timeout=timeout)
    _prune_finished_document_tasks()
    return [doc_id for doc_id, group in _DOCUMENT_TASKS.items() if doc_id in wanted and group]


def schedule_reindex_corpus(document_ids: Sequence[str]) -> asyncio.Task:
    """
    Re-embed every document of the corpus in the configured model's batches.

    Reusing :func:`run_embedding_job` keeps one embedding implementation: each
    document gets a fresh ``IngestionJob`` (which records the embedding
    model/dimension actually used), its chunks are re-embedded in
    ``provider.batch_size`` batches, and the document status is recomputed from
    what landed. Run as a fire-and-forget task exactly like a normal ingest, so
    progress is observable via ``GET /api/ingest/jobs`` and a restart can reconcile.
    """
    ids = list(document_ids)

    async def _run() -> None:
        await get_embedding_provider()  # warm provider + bind it to this loop
        for doc_id in ids:
            try:
                with session_scope() as session:
                    doc = document_repo.get(session, doc_id)
                    if doc is None:
                        continue
                    total = (
                        session.scalar(
                            select(func.count(DocumentChunk.id)).where(
                                DocumentChunk.document_id == _uuid(doc_id)
                            )
                        )
                        or 0
                    )
                    job = document_repo.create_job(session, doc, total_chunks=int(total))
                    job_id = str(job.id)
                await schedule_embedding_job(job_id, doc_id)
            except Exception:  # noqa: BLE001 - one bad document must not stop the rest
                logger.exception("reindex failed for document", extra=log_data(document_id=str(doc_id)))

    task = asyncio.get_running_loop().create_task(_run(), name="reindex-corpus")
    _BACKGROUND_TASKS.add(task)
    task.add_done_callback(_BACKGROUND_TASKS.discard)
    return task


async def ingest_url(
    url: str, *, tags: Sequence[str] | None = None, collection_id: str | uuid.UUID | None = None
) -> PreparedDocument:
    """Server-side fetch + prepare (``POST /api/ingest/url``)."""
    # Refuse before fetching: a blocked host should cost no network trip and
    # must fail with the never-save reason, not a DNS/fetch error.
    reason = _never_save_reason(url)
    if reason:
        raise ValidationError(reason)
    html, fetched_title = await fetcher.fetch_html(url)
    prepared = prepare_document(
        url=url, title=fetched_title, html=html, source="url_fetch", tags=tags, collection_id=collection_id
    )
    if prepared.job_id:
        schedule_embedding_job(prepared.job_id, prepared.document_id)
    return prepared


async def ingest_html(payload: dict[str, Any]) -> PreparedDocument:
    """Extension entry point: prepare inline, then embed in the background."""
    url = (payload.get("url") or "").strip()
    if not url:
        raise ValidationError("url is required")
    prepared = prepare_document(
        url=url,
        title=payload.get("title"),
        html=payload.get("html_content"),
        text=payload.get("text"),
        source=payload.get("source") or "extension",
        tags=payload.get("tags"),
        metadata=payload.get("metadata"),
    )
    if prepared.job_id:
        schedule_embedding_job(prepared.job_id, prepared.document_id)  # type: ignore[arg-type]
    return prepared


def reingest_text(*, document_id: str, url: str, title: str | None, text: str) -> PreparedDocument:
    """
    Re-chunk a document's stored text (used by ``POST /api/documents/{id}/reindex``).

    Runs synchronously inside the caller's request so the row state and the job
    record are committed before the response; only embedding is deferred.
    """
    return prepare_document(url=url, title=title, text=text, source="reindex")


def _uuid(value: str) -> uuid.UUID:
    return value if isinstance(value, uuid.UUID) else uuid.UUID(str(value))
