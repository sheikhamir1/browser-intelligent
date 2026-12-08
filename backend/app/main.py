"""
FastAPI application factory.

Startup order matters and is encoded in :func:`lifespan`:

1. logging first, so every later step is observable;
2. schema bootstrap (extension + tables + indexes) - idempotent, so ``docker
   compose up`` on a fresh volume needs no extra init step;
3. reconcile jobs interrupted by a restart (handled inside ``init_db``), so the UI
   never shows a permanently "processing" document;
4. embedding provider warm-up, so the first real request does not pay for client
   construction.

Shutdown drains in-flight embedding jobs briefly (10 s) rather than abandoning
them, then disposes the connection pool.

Run it: ``uvicorn app.main:app --reload --port 8001`` (or ``python -m app.main``).
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.cors import CORSMiddleware

from app.api.routers import (
    activity,
    audit,
    chat,
    conversations,
    documents,
    docs,
    health,
    ingest,
    organization,
    providers,
    sample,
    search,
    transcribe,
    webhooks,
)
from app.core.config import settings
from app.core.exceptions import register_exception_handlers
from app.core.logging import get_logger, log_data, setup_logging
from app.core.middleware import (
    AppLockMiddleware,
    HostOriginGuardMiddleware,
    RequestIdMiddleware,
    SecurityHeadersAndSizeMiddleware,
    cors_middleware_kwargs,
)
from app.db.database import dispose_engine, get_engine
from app.db.init_db import init_db

logger = get_logger(__name__)

OPENAPI_DESCRIPTION = """
Local-first retrieval over the web pages you save.

* **Ingest** - `POST /api/ingest` (inline HTML from the extension), `/api/ingest/url`, `/api/ingest/text`
* **Retrieve** - `POST /api/search` (hybrid pgvector + full-text, no LLM)
* **Answer** - `POST /api/chat` and `POST /api/chat/stream` (SSE)
* **Organise** - `/api/documents`, `/api/conversations`

Providers: Gemini for embeddings **and** chat (LangChain orchestration), PostgreSQL
+ pgvector for storage. Set `GOOGLE_API_KEY` in the repo `.env`; without a key the
backend runs in a documented offline mode.
"""


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[dict[str, Any]]:
    """Startup/shutdown hooks. State is exposed via ``app.state``."""
    started = time.perf_counter()
    setup_logging(settings.log_level, settings.log_json)

    # U-SEC-12: local-only expects loopback. If the operator widens BACKEND_HOST the
    # corpus becomes reachable from the network, so say so loudly at startup. A
    # containerised API may bind 0.0.0.0 behind a loopback-published proxy; that
    # stack sets LOCAL_ONLY_OVERRIDE=true and is not actually exposed.
    if not settings.local_only:
        logger.warning(
            "BACKEND_HOST is not loopback - the API and your corpus are reachable from "
            "the network; the local-only design expects 127.0.0.1",
            extra=log_data(backend_host=settings.backend_host),
        )

    # U-SEC-11: the shipped default Postgres password is public knowledge; warn
    # (without ever logging the value) until the operator sets a real one.
    if settings.postgres_password_is_weak:
        logger.warning(
            "POSTGRES_PASSWORD is unset, the well-known default, or shorter than 12 chars - "
            "set a random password in .env (rotate with ALTER USER on the live DB, then update .env; "
            "see .env.example)",
        )

    # U-SEC-03: the extension-origin wildcard is convenient but broad.
    if settings.cors_allow_chrome_extensions:
        logger.warning(
            "chrome-extension CORS wildcard enabled (CORS_ALLOW_CHROME_EXTENSIONS=true) - "
            "any installed extension may call this API; disable it if you do not use the extension"
        )

    # F-SAFE-05: secrets sanity at startup — same findings the Settings
    # "Local security check" card shows, so a risky .env is visible in logs too.
    for finding in settings.env_security_findings():
        logger.warning(
            "env check: %s — %s (fix: %s)",
            finding["title"],
            finding["detail"],
            finding["fix"],
            extra=log_data(finding=finding["id"], severity=finding["severity"]),
        )

    app.state.started_at = time.time()
    app.state.schema_summary = None
    app.state.embedding_provider = None

    if settings.auto_init_schema:
        try:
            # Sync engine work -> thread, so startup never blocks the loop.
            summary = await asyncio.to_thread(init_db)
            app.state.schema_summary = summary
        except Exception as exc:  # noqa: BLE001 - keep serving so /api/health can explain
            logger.error("schema init failed", extra=log_data(error=str(exc)[:400]))
            app.state.schema_summary = {"error": str(exc)[:400]}
    else:
        logger.info("schema auto-init disabled (AUTO_INIT_SCHEMA=false)")

    try:
        from app.services.embedding.service import get_embedding_provider

        app.state.embedding_provider = await get_embedding_provider()
        logger.info(
            "embedding provider ready",
            extra=log_data(provider=app.state.embedding_provider.name),
        )
    except Exception as exc:  # noqa: BLE001 - surfaced by /api/health and on first use
        logger.error("embedding provider unavailable", extra=log_data(error=str(exc)[:400]))

    # U-DATA-08: resume jobs a previous process left queued (reconcile requeues
    # interrupted ones with unembedded chunks; shutdown requeues its own).
    try:
        from app.db.init_db import find_resumable_jobs
        from app.services.ingestion import pipeline

        resumable = await asyncio.to_thread(find_resumable_jobs, get_engine())
        for job_id, document_id in resumable:
            pipeline.schedule_embedding_job(job_id, document_id)
        if resumable:
            logger.info("resumed interrupted jobs", extra=log_data(jobs=len(resumable)))
    except Exception as exc:  # noqa: BLE001 - resume is best-effort; jobs stay queued for retry
        logger.debug("queued-job resume skipped", extra=log_data(error=str(exc)[:160]))

    from app.services.providers.llm import active_model_name, resolve_provider

    logger.info(
        f"{settings.app_name} v{settings.app_version} ready in {(time.perf_counter() - started) * 1000:.0f}ms",
        extra=log_data(
            env=settings.environment,
            # Both arms are logged side by side because the interesting failure mode
            # of a cross-deployment (e.g. local chat + hosted vectors) is not noticing
            # which half is using which provider.
            llm=resolve_provider(),
            llm_model=active_model_name(),
            vector_space=app.state.embedding_provider.name
            if getattr(app.state, "embedding_provider", None)
            else settings.vector_space,
            database=settings.postgres_db,
            docs="/docs" if settings.enable_api_docs else "disabled",
            # U-ARCH-01: in-flight jobs and provider singletons live in process
            # memory, so exactly one worker may run (uvicorn --workers 1).
            workers=1,
        ),
    )
    try:
        yield {"startup_ms": round((time.perf_counter() - started) * 1000, 1)}
    finally:
        # Give running embedding jobs a chance to reach a terminal state instead of
        # being killed mid-batch (init_db would have to mark them failed otherwise).
        from app.services.ingestion import pipeline

        try:
            await asyncio.wait_for(pipeline.await_pending_jobs(timeout=10.0), timeout=12.0)
        except TimeoutError:
            logger.warning(
                "background ingestion jobs still running at shutdown; requeueing them for resume on next start"
            )
            try:
                from app.db.init_db import requeue_running_jobs

                requeued = await asyncio.to_thread(requeue_running_jobs, get_engine())
                logger.info("requeued interrupted jobs", extra=log_data(jobs=requeued))
            except Exception as exc:  # noqa: BLE001
                logger.debug("shutdown requeue skipped", extra=log_data(error=str(exc)[:160]))
        except Exception as exc:  # noqa: BLE001
            logger.debug("shutdown drain skipped", extra=log_data(error=str(exc)[:160]))
        dispose_engine()
        logger.info("shutdown complete")


def create_app() -> FastAPI:
    """Build the ASGI app (a factory so tests can construct isolated instances)."""
    setup_logging(settings.log_level, settings.log_json)

    app = FastAPI(
        title=settings.app_name,
        version=settings.app_version,
        description=OPENAPI_DESCRIPTION,
        docs_url="/docs" if settings.enable_api_docs else None,
        redoc_url="/redoc" if settings.enable_api_docs else None,
        openapi_url="/openapi.json" if settings.enable_api_docs else None,
        lifespan=lifespan,
        # Stable, tag-ordered docs make the API usable as end-user documentation.
        openapi_tags=[
            {"name": "health", "description": "Liveness, readiness, capabilities, statistics"},
            {"name": "ingest", "description": "Save pages: inline HTML, URL fetch, pasted text, bulk"},
            {"name": "documents", "description": "Browse, preview, re-tag, re-index and delete saved pages"},
            {"name": "search", "description": "Hybrid retrieval without generation"},
            {"name": "chat", "description": "Grounded question answering (one-shot and SSE streaming)"},
            {"name": "conversations", "description": "Threads, per-thread settings, history and export"},
            {"name": "docs", "description": "The repository's own Markdown spec, readable in the app"},
        ],
    )

    # Middlewares run bottom-up in Starlette, so they are added innermost-first:
    # HostOriginGuard rejects foreign hosts first (DNS-rebinding defense), then
    # CORS is checked before anything else (preflights never reach a handler),
    # then gzip for JSON list payloads, and RequestId is outermost so every log
    # line - including rejections - carries the id.
    # NOTE: GZipMiddleware streams SSE through un-buffered for
    # text/event-stream, so token streaming is unaffected.
    app.add_middleware(HostOriginGuardMiddleware)
    # App lock (U-SEC-13): no-op unless APP_LOCK_PASSPHRASE is set.
    app.add_middleware(AppLockMiddleware)
    # Just inside the host guard so its 413/403 and every API response both get the
    # hardening headers, and oversized uploads are refused before any work happens.
    app.add_middleware(SecurityHeadersAndSizeMiddleware)
    app.add_middleware(GZipMiddleware, minimum_size=1500)
    app.add_middleware(RequestIdMiddleware)
    app.add_middleware(CORSMiddleware, **cors_middleware_kwargs())

    register_exception_handlers(app)

    # Everything user-facing lives under /api so nginx can proxy /api only.
    api_prefix = "/api"
    app.include_router(health.router, prefix=api_prefix)
    app.include_router(audit.router, prefix=api_prefix)
    app.include_router(activity.router, prefix=api_prefix)
    app.include_router(sample.router, prefix=api_prefix)
    app.include_router(webhooks.router, prefix=api_prefix)
    app.include_router(providers.router, prefix=api_prefix)
    app.include_router(ingest.router, prefix=api_prefix)
    app.include_router(documents.router, prefix=api_prefix)
    app.include_router(organization.router, prefix=api_prefix)
    app.include_router(search.router, prefix=api_prefix)
    app.include_router(chat.router, prefix=api_prefix)
    app.include_router(transcribe.router, prefix=api_prefix)
    app.include_router(conversations.router, prefix=api_prefix)
    app.include_router(docs.router, prefix=api_prefix)

    @app.get("/", include_in_schema=False)
    async def root() -> JSONResponse:
        """Browser-friendly index of the API (so ``localhost:8001`` is not a 404)."""
        return JSONResponse(
            {
                "name": settings.app_name,
                "version": settings.app_version,
                "status": "ok",
                "docs": "/docs" if settings.enable_api_docs else None,
                "endpoints": {
                    "health": f"{api_prefix}/health",
                    "config": f"{api_prefix}/config",
                    "stats": f"{api_prefix}/stats",
                    "ingest": f"{api_prefix}/ingest",
                    "ingest_url": f"{api_prefix}/ingest/url",
                    "ingest_text": f"{api_prefix}/ingest/text",
                    "documents": f"{api_prefix}/documents",
                    "search": f"{api_prefix}/search",
                    "chat": f"{api_prefix}/chat",
                    "chat_stream": f"{api_prefix}/chat/stream",
                    "chat_transcribe": f"{api_prefix}/chat/transcribe",
                    "conversations": f"{api_prefix}/conversations",
                    "docs": f"{api_prefix}/docs",
                },
            }
        )

    @app.get("/health", include_in_schema=False, tags=["health"])
    async def root_health() -> dict[str, Any]:
        """Alias used by container health checks."""
        return {"status": "ok", "service": settings.app_name, "version": settings.app_version}

    return app


app = create_app()


def run() -> None:  # pragma: no cover - convenience entry point
    """``python -m app.main`` - starts uvicorn with the settings from .env."""
    import uvicorn

    uvicorn.run(
        "app.main:app",
        host=settings.backend_host,
        port=settings.backend_port,
        reload=settings.environment == "development",
        log_config=None,  # our logging config wins
        access_log=False,  # RequestIdMiddleware logs requests with durations
        proxy_headers=True,
        forwarded_allow_ips="*",
    )


if __name__ == "__main__":
    run()
