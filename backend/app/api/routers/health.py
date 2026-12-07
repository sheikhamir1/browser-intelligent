"""
Health, readiness, capabilities and corpus statistics.

Three endpoints with three different meanings, because "is the process up?" and
"can it answer questions?" are not the same question:

``GET /api/health``        - always 200 if the process is alive; components inline
``GET /api/health/ready``  - 503 when a *dependency* is broken (proxy/k8s/CI)
``GET /api/config``        - what the frontend needs to know about this backend
``GET /api/stats``         - corpus counters for the dashboard

Providers are probed with short timeouts and cached for a few seconds so a
monitor doing 1 request/second cannot burn your Gemini quota.
"""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime

from fastapi import APIRouter, Query, Response, status
from sqlalchemy import text

from app.api.deps import SessionDep
from app.core.config import settings
from app.core.logging import get_logger, log_data
from app.services import documents as document_repo
from app.services.embedding.service import active_vector_space, get_embedding_provider
from app.services.providers.llm import active_model_name, fast_model_name, llm_healthcheck, resolve_provider

logger = get_logger(__name__)
router = APIRouter(tags=["health"])

#: Probe cache: /health is scraped, and a live Gemini call costs money.
_PROBE_TTL_SECONDS = 20.0
_probe_cache: dict[str, tuple[float, dict]] = {}
_probe_locks: dict[str, tuple[asyncio.AbstractEventLoop, asyncio.Lock]] = {}
_PROCESS_STARTED = time.monotonic()


def _probe_lock(key: str) -> asyncio.Lock:
    """Single-flight lock per probe key (recreated if the loop changed, e.g. tests)."""
    loop = asyncio.get_running_loop()
    hit = _probe_locks.get(key)
    if hit is None or hit[0] is not loop:
        hit = (loop, asyncio.Lock())
        _probe_locks[key] = hit
    return hit[1]


async def cached_probe(key: str, factory, *, ttl: float = _PROBE_TTL_SECONDS) -> dict:
    """
    Run ``factory()`` at most once per TTL window.

    Exposed (not just used here) because ``/api/providers`` reports the same
    components and must not pay for a second generation/embed just to render a page
    that is 20 seconds old.

    Single-flight: concurrent callers on an expired entry share one probe
    instead of stampeding the provider — under load that stampede is what
    turned healthy badges into "retry / backend down" flicker.
    """
    async with _probe_lock(key):
        now = time.monotonic()
        hit = _probe_cache.get(key)
        if hit and now - hit[0] < ttl:
            return {**hit[1], "cached": True}
        value = await factory()
        _probe_cache[key] = (time.monotonic(), value)
        return value


#: Back-compatible alias for the previous private name.
_cached = cached_probe


def clear_probe_cache() -> None:
    """
    Forget all cached component probes.

    Called when the provider configuration changes at runtime: a probe of the OLD
    provider that is 5 seconds old would otherwise be served as the status of the
    NEW one, which is worse than no cache at all.
    """
    _probe_cache.clear()


def _database_check(session) -> dict:
    try:
        row = (
            session.execute(
                text(
                    """
                SELECT (SELECT extversion FROM pg_extension WHERE extname='vector') AS pgvector,
                       (SELECT count(*) FROM documents) AS documents,
                       (SELECT count(*) FROM document_chunks) AS chunks,
                       (SELECT count(*) FROM document_chunks WHERE embedding IS NOT NULL) AS embedded
                """
                )
            )
            .mappings()
            .first()
        )
        return {
            "ok": True,
            "pgvector": (row or {}).get("pgvector"),
            "documents": (row or {}).get("documents"),
            "chunks": (row or {}).get("chunks"),
            "embedded_chunks": (row or {}).get("embedded"),
        }
    except Exception as exc:  # noqa: BLE001 - a health check never raises
        logger.warning("database health check failed", extra=log_data(error=str(exc)[:200]))
        return {"ok": False, "error": str(exc)[:200]}


async def _embedding_check() -> dict:
    try:
        provider = await get_embedding_provider()
        info = await asyncio.wait_for(provider.healthcheck(), timeout=6)
        return {"ok": True, **info}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": str(exc)[:240]}


async def _llm_check() -> dict:
    """LLM probe with a hard budget: a live generation (with SDK retries) once
    took 24s under import load, stalling every /health poll behind it."""
    try:
        return await asyncio.wait_for(llm_healthcheck(), timeout=6)
    except TimeoutError:
        return {"ok": False, "error": "probe timed out", "provider": resolve_provider()}
    except Exception as exc:  # noqa: BLE001 - a health check never raises
        return {"ok": False, "error": str(exc)[:240]}


@router.get("/health", summary="Liveness + component status")
async def health(
    session: SessionDep,
    fresh: bool = Query(
        False,
        description="Bypass the probe caches and re-check live (used by the badge's manual refresh)",
    ),
) -> dict:
    db = _database_check(session)
    if fresh:
        # Manual refresh: drop both the 20s health-probe cache and the 10s Ollama
        # daemon-probe cache, then probe live and re-seed the cache. Without this a
        # just-started Ollama keeps showing the stale error until the TTL expires,
        # which is why the refresh button used to appear to do nothing.
        from app.services.providers import ollama as ollama_support

        ollama_support.clear_probe_cache()
        embedding, llm = await asyncio.gather(_embedding_check(), _llm_check())
        now = time.monotonic()
        _probe_cache["embedding"] = (now, embedding)
        _probe_cache["llm"] = (now, llm)
    else:
        embedding, llm = await asyncio.gather(
            cached_probe("embedding", _embedding_check),
            cached_probe("llm", _llm_check, ttl=60.0),
        )
    return {
        "status": "ok" if db["ok"] else "degraded",
        "version": settings.app_version,
        "environment": settings.environment,
        "time": datetime.now(UTC).isoformat(),
        "checks": {
            "database": db,
            "embeddings": embedding,
            "llm": llm,
        },
    }


@router.get("/health/ready", summary="Readiness probe (503 when dependencies are down)")
async def ready(session: SessionDep, response: Response) -> dict:
    db = _database_check(session)
    embedding = await cached_probe("embedding", _embedding_check)
    if not db["ok"] or not embedding.get("ok"):
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {
        "ready": bool(db["ok"] and embedding.get("ok")),
        "database": db["ok"],
        "embeddings": embedding.get("ok"),
        "detail": None if db["ok"] else db.get("error"),
    }


@router.get("/health/live", summary="Liveness probe only (never touches dependencies)")
async def live() -> dict:
    return {"alive": True, "time": datetime.now(UTC).isoformat()}


@router.get("/config", summary="Backend capabilities for the frontend")
def config() -> dict:
    """
    Everything the UI must know to behave correctly, with secrets removed.

    The frontend reads this at boot: model names, limits (so inputs can validate
    locally) and which quality features are enabled.
    """
    from app.api.routers.providers import _chat_description, _embedding_description

    return {
        "app_name": settings.app_name,
        "version": settings.app_version,
        "environment": settings.environment,
        # The provider matrix, for the Settings page. Additive: "llm" and
        # "embeddings" below keep their exact historical shape so older clients
        # (and the extension's version probe) are unaffected. Availability is NOT
        # part of this response - /api/config is called on every page load and must
        # stay free of network probes; /api/providers is the one that knows whether
        # the daemon is up.
        "providers": {
            "chat": _chat_description(),
            "embedding": _embedding_description(),
            "vector_space": active_vector_space(),
            "ollama": {
                "base_url": settings.ollama_base_url,
                "embedding_base_url": settings.ollama_embedding_url,
                "llm_model": settings.ollama_llm_model,
                "fast_model": settings.ollama_fast_model or settings.ollama_llm_model,
                "embedding_model": settings.ollama_embedding_model,
                "num_ctx": settings.ollama_num_ctx,
                "keep_alive": settings.ollama_keep_alive,
                "timeout_seconds": settings.ollama_timeout_seconds,
                "embedding_prefixes": settings.ollama_embedding_prefixes,
                "embedding_dimensions": settings.ollama_embedding_dimensions,
            },
        },
        "llm": {
            "provider": resolve_provider(),
            # Model name of the ARM IN USE: an Ollama deployment reporting
            # "gemini-2.5-flash" here would make the UI lie to the user. The same
            # applies to the fast model: the nvidia/openai arms have no separate
            # fast entry point, so naming a Gemini model for them reported a
            # model that was never called (fast_model_name is the one source).
            "model": active_model_name(),
            "fast_model": fast_model_name(),
            "temperature": settings.llm_temperature,
            "max_tokens": settings.llm_max_tokens,
            "top_p": settings.llm_top_p,
            "api_key_configured": bool(settings.google_api_key),
        },
        "embeddings": {
            # Resolved through the same helper /api/providers uses: reporting
            # `settings.embedding_model` here said "gemini-embedding-001" even when
            # the deployment was actually hashing locally (keyless mode), and the
            # dashboard rendered the contradictory "gemini-embedding-001 via local".
            **_embedding_description(),
            "api_key_configured": bool(settings.embedding_api_key or settings.google_api_key),
        },
        "chunking": {
            "chunk_size_words": settings.chunk_size_words,
            "chunk_overlap_words": settings.chunk_overlap_words,
            "chunk_max_chars": settings.chunk_max_chars,
        },
        "retrieval": {
            "top_k": settings.top_k_results,
            "candidate_k": settings.retrieval_candidate_k,
            "hybrid_enabled": settings.enable_hybrid_search,
            "rerank_enabled": settings.enable_reranking,
            "query_rewrite_enabled": settings.enable_query_rewrite,
            "query_expansion_enabled": settings.query_expansion_enabled,
            "min_similarity": settings.min_similarity,
            "max_chunks_per_document": settings.max_chunks_per_document,
            "context_token_budget": settings.context_token_budget,
        },
        "limits": {
            "max_html_chars": settings.max_html_chars,
            "max_message_chars": 8000,
            "max_tags": 12,
        },
        "features": {
            "ingest_url": True,
            "ingest_text": True,
            "bulk_ingest": True,
            "streaming": True,
            "conversation_export": True,
            "document_search": True,
            # Soft-delete (Trash/restore) needs the deleted_at-aware backend.
            # Older processes serving the same frontend lack it and DELETE
            # hard-erases instead - the Library checks this flag and falls
            # back to permanent-delete wording so Trash is never promised
            # by a backend that cannot keep it.
            "soft_delete": True,
            # App-lock gate (U-SEC-13): frontend shows the lock screen only
            # when the operator set APP_LOCK_PASSPHRASE.
            "app_lock": bool(settings.app_lock_passphrase),
        },
        # Local-only posture (F-SAFE-01): the header badge reads this. The
        # backend is loopback-only unless BACKEND_HOST says otherwise.
        "security": {
            "backend_host": settings.backend_host,
            "local_only": settings.local_only,
            "env_findings": len(settings.env_security_findings()),
        },
    }


@router.post("/auth/unlock", summary="Unlock the app lock with the configured passphrase")
def unlock(payload: dict) -> dict:
    """Exchange the passphrase for the stateless ``X-App-Lock`` token."""
    import hmac

    from fastapi import HTTPException

    from app.core.middleware import app_lock_token

    supplied = str(payload.get("passphrase") or "")
    if not settings.app_lock_passphrase:
        return {"unlocked": True, "token": ""}
    if not hmac.compare_digest(supplied, settings.app_lock_passphrase):
        raise HTTPException(status_code=401, detail="Incorrect passphrase")
    return {"unlocked": True, "token": app_lock_token(supplied)}


@router.get("/version", summary="Application and API version (F-DEV-01)")
def version_info() -> dict:
    """Deployment identity for scripts/clients: what is running and where its docs live."""
    return {
        "name": settings.app_name,
        "version": settings.app_version,
        "environment": settings.environment,
        "api_prefix": "/api",
        "docs_enabled": settings.enable_api_docs,
        "docs_url": "/docs" if settings.enable_api_docs else None,
    }


@router.get("/security/env-check", summary="Secrets sanity findings for the .env in use (F-SAFE-05)")
def env_security_check() -> dict:
    findings = settings.env_security_findings()
    return {
        "findings": findings,
        "summary": {
            "error": sum(1 for f in findings if f["severity"] == "error"),
            "warn": sum(1 for f in findings if f["severity"] == "warn"),
            "total": len(findings),
        },
        "local_only": settings.local_only,
        "backend_host": settings.backend_host,
    }


@router.get("/stats", summary="Corpus + job statistics")
def stats(session: SessionDep) -> dict:
    from app.api.routers.providers import _embedding_description

    data = document_repo.stats(session)
    return {
        **{k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in data.items()},
        # Resolved (arm-in-use) names, not the Gemini settings defaults: a keyless
        # deployment showing "gemini-embedding-001 / gemini-2.5-flash" here made the
        # dashboard describe providers it was not using.
        "embedding_model": _embedding_description().get("model"),
        "embedding_dimension": settings.embedding_dimension,
        "llm_model": active_model_name(),
        "unembedded_chunks": int(data.get("chunks", 0) - data.get("chunks_embedded", 0)),
    }


@router.get("/metrics", summary="Prometheus-style counters (text)")
def metrics(session: SessionDep):
    """Plain-text Prometheus exposition of corpus counters (U-OPS-03)."""
    from fastapi.responses import PlainTextResponse

    data = document_repo.stats(session)
    gauges = [
        ("browser_intelligence_documents_total", "Live documents in the corpus.", data.get("documents", 0)),
        ("browser_intelligence_documents_trashed", "Soft-deleted documents in Trash.", data.get("trashed", 0)),
        ("browser_intelligence_chunks_total", "Indexed chunks (live documents).", data.get("chunks", 0)),
        (
            "browser_intelligence_chunks_embedded",
            "Chunks with embeddings.",
            data.get("chunks_embedded", 0),
        ),
        ("browser_intelligence_jobs_total", "Ingestion jobs ever recorded (retention-pruned).", data.get("jobs_total", 0)),
        ("browser_intelligence_jobs_failed", "Ingestion jobs that failed.", data.get("jobs_failed", 0)),
        ("browser_intelligence_words_total", "Extracted words in live documents.", data.get("words_total", 0)),
    ]
    lines: list[str] = []
    for name, help_text, value in gauges:
        lines.append(f"# HELP {name} {help_text}")
        lines.append(f"# TYPE {name} gauge")
        lines.append(f"{name} {int(value or 0)}")
    lines.append("# HELP browser_intelligence_uptime_seconds Seconds since this process module loaded.")
    lines.append("# TYPE browser_intelligence_uptime_seconds gauge")
    lines.append(f"browser_intelligence_uptime_seconds {int(time.monotonic() - _PROCESS_STARTED)}")
    return PlainTextResponse("\n".join(lines) + "\n", media_type="text/plain; version=0.0.4")
