"""
``/api/providers`` - see and change which provider each arm of the pipeline uses.

The chat model and the embedding model are two INDEPENDENT choices, and this
endpoint is what makes switching them a UI action instead of an editing session:

``GET  /api/providers``  the active arms, whether each is reachable, which Ollama
                         models are installed, and how much of the corpus predates
                         the current embedding space
``POST /api/providers``  apply a change to this process (validated, then probed)

Two deliberate limits, both stated to the caller instead of being hidden:

* Changes live in memory and do not touch ``.env``. A running process must never
  rewrite the operator's config file, and a restart re-reads the file, which is the
  behaviour you want after you have confirmed a switch is good. The response says so.
* Embedding vectors written under a different model are NOT comparable with the new
  ones - same dimension, different geometry, and the retriever cannot tell. That is
  why the corpus label is recorded per ingest job and reported here, so the UI can
  offer a re-index rather than quietly returning bad retrieval scores.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query
from pydantic import ValidationError
from sqlalchemy import text

from app.api.deps import SessionDep
from app.core.config import Settings, settings
from app.core.exceptions import ConflictError
from app.core.exceptions import ValidationError as DomainValidationError
from app.core.logging import get_logger, log_data
from app.schemas.providers import ProviderPatchRequest
from app.services.embedding.service import (
    active_vector_space,
    create_embedding_provider,
    reset_embedding_provider,
)
from app.services.providers import ollama as ollama_support
from app.services.providers.llm import llm_healthcheck, resolve_provider

logger = get_logger(__name__)
router = APIRouter(prefix="/providers", tags=["providers"])


def _chat_description() -> dict[str, Any]:
    """Static (no-network) description of the chat arm, for /api/config."""
    provider = resolve_provider()
    if provider == "ollama":
        return ollama_support.describe("chat")
    if provider == "offline":
        return {"provider": "offline", "model": "extractive", "api_key_configured": False}
    return {
        "provider": "gemini",
        "model": settings.gemini_llm_model,
        "fast_model": settings.gemini_fast_model or settings.gemini_llm_model,
        "api_key_configured": bool(settings.google_api_key),
    }


def _embedding_description() -> dict[str, Any]:
    """Static description of the embedding arm, including the vector-space label."""
    provider = settings.resolved_embedding_provider()
    if provider == "ollama":
        return ollama_support.describe("embedding")
    if provider == "gemini":
        return {
            "provider": "gemini",
            "model": settings.embedding_model,
            "dimension": settings.embedding_dimension,
            "api_key_configured": bool(settings.embedding_api_key or settings.google_api_key),
        }
    return {"provider": "local", "model": "hashed-bag-of-words", "dimension": settings.embedding_dimension}


def corpus_vector_spaces(session) -> dict[str, Any]:
    """
    How the stored vectors split across embedding spaces.

    The label comes from the *latest job per document* rather than from a settings
    diff, which is what makes the answer survive a restart: it describes the data,
    not the config history. Documents whose jobs predate this feature are reported
    under ``unknown`` and deliberately do not count as stale - claiming they need
    re-embedding would be a guess, and a wrong guess here means a pointless
    full-corpus re-index.
    """
    active = active_vector_space()
    out: dict[str, Any] = {
        "active_space": active,
        "documents": 0,
        "current": 0,
        "stale": 0,
        "unknown": 0,
        "spaces": {},
    }
    try:
        rows = session.execute(
            text(
                """
                WITH latest_job AS (
                    SELECT DISTINCT ON (document_id) document_id, options ->> 'embedding' AS space
                    FROM ingestion_jobs
                    ORDER BY document_id, created_at DESC, id DESC
                )
                SELECT coalesce(latest_job.space, 'unknown') AS space, count(*) AS documents
                FROM latest_job
                GROUP BY 1
                """
            )
        ).all()
        by_space = {str(row[0]): int(row[1]) for row in rows}
        untracked = int(
            session.execute(
                text(
                    """
                    SELECT count(*) FROM documents d
                    WHERE NOT EXISTS (SELECT 1 FROM ingestion_jobs j WHERE j.document_id = d.id)
                    """
                )
            ).scalar_one()
        )
    except Exception as exc:  # noqa: BLE001 - diagnostics must not break the page
        logger.warning("corpus vector-space scan failed", extra=log_data(error=str(exc)[:200]))
        out["error"] = str(exc)[:200]
        return out

    by_space["no_job_record"] = untracked
    out["spaces"] = by_space
    out["documents"] = sum(by_space.values())
    out["current"] = by_space.get(active, 0)
    out["unknown"] = by_space.get("unknown", 0) + untracked
    out["stale"] = out["documents"] - out["current"] - out["unknown"]
    return out


@router.get("", summary="Active providers, availability and re-index state")
async def get_providers(
    session: SessionDep, probe: bool = Query(False, description="Run live probes too")
) -> dict:
    """
    Report both arms. Cheap by default, and only as expensive as you ask.

    ``probe=false`` (default) reads config, runs the Ollama ``/api/tags`` ping for any
    arm that uses Ollama (cached ~10s), and reuses the cached health probes when they
    already exist. ``probe=true`` additionally performs a real generation and a real
    embed - one billed call each - so use it from a button, not from a poll loop.
    """
    chat = _chat_description()
    embedding = _embedding_description()

    # Any Ollama-backed arm gets a daemon check; the cache dedupes the common case of
    # both arms sharing one daemon.
    for description in (chat, embedding):
        if description.get("provider") == "ollama":
            result = await ollama_support.probe(description.get("base_url"))
            description.update(
                {
                    "reachable": bool(result.get("reachable")),
                    "ollama_version": result.get("version"),
                    "model_installed": ollama_support.model_is_installed(
                        result, description.get("model") or ""
                    ),
                    "installed_models": result.get("models") or [],
                    "detail": result.get("detail") or result.get("error"),
                }
            )
        else:
            description["reachable"] = True

    corpus = corpus_vector_spaces(session)
    reindex_recommended = corpus.get("stale", 0) > 0 or corpus.get("unknown", 0) > 0

    if probe:
        chat["live"] = await llm_healthcheck()
        try:
            provider = create_embedding_provider()
            embedding["live"] = await provider.healthcheck()
        except Exception as exc:  # noqa: BLE001 - reported, never raised
            embedding["live"] = {"ok": False, "error": str(exc)[:400]}

    return {
        "chat": chat,
        "embedding": embedding,
        "corpus": corpus,
        "reindex_recommended": reindex_recommended,
        "switching": {
            "supported": True,
            "persistent": False,
            "note": (
                "POST /api/providers changes this process only and never edits .env; restart re-reads .env. "
                "Set LLM_PROVIDER / EMBEDDING_PROVIDER in .env for a permanent choice."
            ),
        },
    }


@router.post("", summary="Switch the chat and/or embedding provider at runtime")
async def patch_providers(
    payload: ProviderPatchRequest,
    session: SessionDep,
    require_ready: bool = Query(
        False,
        description="Reject the change (409) if the chosen Ollama arm is unreachable or missing its model",
    ),
) -> dict:
    """
    Validate, optionally probe, then apply.

    Validation reuses the real :class:`Settings` class rather than a copy of its
    rules: the patch is applied to a throwaway instance first, so the value the
    process ends up with is exactly the value a ``.env`` reload would have produced.

    The default is *apply even when the probe fails*, with warnings. That is on
    purpose: the normal flow is "select Ollama in the UI, then start ``ollama
    serve``", and refusing the click would block it. Pass ``?require_ready=true``
    (the Settings page "switch" button does) to make an unreachable arm a hard
    error instead.
    """
    patch = payload.to_settings_patch()
    if not patch:
        raise DomainValidationError("Nothing to change - provide at least one provider or Ollama setting.")

    # 1. Validate through the real settings machinery (unknown keys, ranges, aliases).
    try:
        candidate = Settings(**patch)
    except ValidationError as exc:
        # Same field-by-field shape the request-validation handler produces, so the
        # frontend has one error format to render for "your body was wrong".
        raise DomainValidationError(
            "The provider settings were rejected. See details for the field and reason.",
            details={
                "errors": [
                    {
                        "field": ".".join(str(part) for part in err.get("loc", [])[1:]) or "body",
                        "message": err.get("msg", ""),
                        "type": err.get("type", ""),
                    }
                    for err in exc.errors(include_url=False)
                ]
            },
        ) from exc
    except Exception as exc:  # a ValueError from a field validator, surfaced as 422
        raise DomainValidationError(str(exc)[:400]) from exc

    warnings: list[str] = []
    blocking: list[str] = []

    # 2. Probe the arms we are about to switch TO, before mutating anything.
    for arm, provider in (
        ("chat", candidate.resolved_llm_provider()),
        ("embedding", candidate.resolved_embedding_provider()),
    ):
        if provider != "ollama":
            continue
        model = candidate.ollama_llm_model if arm == "chat" else candidate.ollama_embedding_model
        url = candidate.ollama_base_url if arm == "chat" else candidate.ollama_embedding_url
        result = await ollama_support.probe(url, use_cache=False)
        if not result["reachable"]:
            message = f"{arm}: {result['detail']}"
            warnings.append(message + f". {ollama_support.connection_instructions(url, model)}")
            blocking.append(message)
            continue
        if ollama_support.model_is_installed(result, model) is False:
            message = f"{arm}: model {model!r} is not installed on {url} (installed: {', '.join(result['models']) or 'none'})"
            warnings.append(message + f". Pull it with: ollama pull {model}")
            blocking.append(message)
        if (
            arm == "embedding"
            and (candidate.ollama_embedding_dimensions or candidate.embedding_dimension)
            != candidate.embedding_dimension
        ):
            warnings.append(
                f"embedding: vectors will be {candidate.ollama_embedding_dimensions}d but the pgvector column is "
                f"{candidate.embedding_dimension}d - set EMBEDDING_DIMENSION={candidate.ollama_embedding_dimensions} "
                "in .env and re-create the index, or drop the truncation request."
            )
            blocking.append("embedding: requested dimension does not match the column dimension")

    if require_ready and blocking:
        raise ConflictError(
            "Refusing to switch: the selected provider is not ready.",
            details={
                "problems": blocking,
                "fix": "Start Ollama and pull the model (ollama pull <model>), then retry.",
            },
        )

    # 3. Apply, then drop every cache that could still describe the old arm.
    applied: dict[str, Any] = {}
    for key in patch:
        value = getattr(candidate, key)
        setattr(settings, key, value)
        applied[key] = value
    reset_embedding_provider()  # cached singleton -> rebuilt from the new settings
    ollama_support.clear_probe_cache()
    cached_probe_invalidate()

    logger.info("providers switched", extra=log_data(applied=sorted(applied), warnings=len(warnings)))

    body = await get_providers(session=session, probe=False)
    body["applied"] = applied
    body["warnings"] = warnings
    body["blocked"] = blocking
    body["switching"] = {
        **body["switching"],
        "applied_at_restart_boundary": True,
        "note": (
            f"Applied to this process ({len(applied)} setting(s)). Restarting the API re-reads .env, so write these "
            "into .env once the combination is the one you want."
        ),
    }
    if body["reindex_recommended"]:
        body["warnings"].append(
            f"{body['corpus']['stale']} document(s) were embedded with a different model and must be re-indexed "
            "(Library -> select all -> Re-index; the table selects one page at a time)."
        )
    return body


def cached_probe_invalidate() -> None:
    """
    Drop the ``/api/health`` probe cache.

    Deliberately a function rather than a direct import of a private name: the cache
    belongs to the health router, and after a provider switch its 20-second TTL would
    otherwise keep reporting the OLD provider as healthy (or a broken one as fine).
    """
    from app.api.routers import health as health_router

    health_router.clear_probe_cache()
