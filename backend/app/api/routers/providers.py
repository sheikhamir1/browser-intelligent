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

import asyncio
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
from app.services.retrieval.rerank import rerank_batch_size

logger = get_logger(__name__)
router = APIRouter(prefix="/providers", tags=["providers"])

#: Serializes runtime provider switches (U-ARCH-02): the handler validates,
#: probes, then mutates global settings + resets singletons as one sequence.
#: Two concurrent POSTs could otherwise interleave probe/apply/reset and
#: leave settings describing a provider that was never probed (or vice versa).
_switch_lock = asyncio.Lock()


def _chat_description() -> dict[str, Any]:
    """Static (no-network) description of the chat arm, for /api/config."""
    provider = resolve_provider()
    if provider == "ollama":
        return ollama_support.describe("chat")
    if provider == "offline":
        return {"provider": "offline", "model": "extractive", "api_key_configured": False}
    if provider == "nvidia":
        return {
            "provider": "nvidia",
            "model": settings.nvidia_model,
            "fast_model": settings.nvidia_model,
            "api_key_configured": bool(settings.nvidia_api_key),
        }
    if provider == "openai":
        return {
            "provider": "openai",
            "model": settings.openai_model,
            "fast_model": settings.openai_model,
            "api_key_configured": bool(settings.openai_api_key),
        }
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
    async with _switch_lock:
        return await _patch_providers_locked(payload, session, require_ready)


async def _patch_providers_locked(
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


#: Model catalog
# --------------------------------------------------------------------------- #

#: Substrings that mark a NIM model as NOT a chat model (embeddings, guards,
#: safety classifiers, vision detectors, translation, …) — filtered out of the
#: chat dropdown by ``nvidia_chat_model_ids``.
_NVIDIA_MODELS_TTL = 300.0
_nvidia_models_cache: tuple[float, list[str]] = (0.0, [])


def nvidia_chat_model_ids(payload: dict) -> list[str]:
    """Chat-capable ids from a NIM ``GET /models`` payload (order preserved).

    NIM's catalog mixes embeddings, safety guards, vision detectors and
    translation models in with chat models; offering those in a chat dropdown
    would just produce 404s at answer time, so they are filtered out here.
    """
    excluded = (
        "embed",
        "rerank",
        "retriev",
        "safety",
        "guard",
        "pii",
        "detector",
        "video",
        "clip",
        "translate",
        "calibration",
        "decider",
    )
    ids: list[str] = []
    for entry in payload.get("data") or []:
        model_id = str(entry.get("id") or "")
        if not model_id:
            continue
        lowered = model_id.lower()
        if any(token in lowered for token in excluded):
            continue
        ids.append(model_id)
    return ids


async def _fetch_nvidia_chat_models() -> list[str]:
    """Live NIM chat-model list (cached 5 min); settings list when unavailable."""
    global _nvidia_models_cache
    import time

    import httpx

    fallback = list(dict.fromkeys([settings.nvidia_model, *(settings.nvidia_chat_models or [])]))
    if not settings.nvidia_api_key:
        return fallback
    cached_at, cached = _nvidia_models_cache
    if cached and time.monotonic() - cached_at < _NVIDIA_MODELS_TTL:
        return cached
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            response = await client.get(
                f"{settings.nvidia_base_url.rstrip('/')}/models",
                headers={"Authorization": f"Bearer {settings.nvidia_api_key}"},
            )
        if response.status_code != 200:
            return fallback
        ids = nvidia_chat_model_ids(response.json())
    except Exception:  # noqa: BLE001 - catalog must never fail because NIM is down
        return fallback
    if ids:
        _nvidia_models_cache = (time.monotonic(), ids)
        return ids
    return fallback

#: Native output widths of the embedding models the README documents. The *effective*
#: column width is settings.embedding_dimension, which the operator sets to match the
#: model they picked - so this table is the "what will this model cost me" reference
#: the UI shows next to each option, not the source of truth for the live dimension.
KNOWN_EMBEDDING_WIDTHS = {
    "bge-m3": 1024,
    "nomic-embed-text": 768,
    "snowflake-arctic-embed-m-v2.0": 768,
    "mxbai-embed-large": 1024,
    "all-minilm": 384,
    "gemini-embedding-001": 768,
    "text-embedding-004": 768,
}


@router.get("/models", summary="Which models the UI may offer, and which is current")
async def get_model_catalog(probe: bool = Query(False, description="Ping the Ollama daemon for installed models")) -> dict:
    """
    The model picker's options, straight from configuration - nothing hardcoded in
    the frontend.

    Each arm reports its `current` choice (from settings), the `options` list (from
    the environment, so adding a model is a `.env` edit and not a code change) and,
    where it applies, a constraint the user must see before switching:

    * **embedding** - choosing a model whose native width differs from the one the
      vector column was created with makes existing vectors unreadable. The option
      carries its width and the response carries the column width, so the UI can
      demand a re-index instead of silently degrading retrieval.
    * **reranker** - an empty entry means "no reranker"; paths are repo-relative.

    ``probe=true`` asks the daemon which Ollama models are actually installed, so the
    UI can mark uninstalled options instead of failing on first use.
    """
    chat_provider = resolve_provider()
    # Live NVIDIA catalog (cached): what the configured key can actually call,
    # so the dropdown never offers a model NIM doesn't serve for this account.
    nvidia_live_models = await _fetch_nvidia_chat_models()
    if chat_provider == "ollama":
        chat_current = settings.ollama_llm_model
        chat_options = list(dict.fromkeys(settings.ollama_llm_models or [chat_current]))
    elif chat_provider == "gemini":
        chat_current = settings.gemini_llm_model
        chat_options = list(dict.fromkeys(settings.gemini_llm_models or [chat_current]))
    elif chat_provider == "nvidia":
        chat_current = settings.nvidia_model
        chat_options = list(dict.fromkeys([chat_current, *nvidia_live_models]))
    elif chat_provider == "openai":
        chat_current = settings.openai_model
        chat_options = list(dict.fromkeys([chat_current, *(settings.openai_chat_models or [])]))
    else:
        chat_current = "extractive-offline"
        chat_options = [chat_current]
    # Always offer the configured/current model even when it is missing from the
    # offer list, so the picker never hides the engine's active model.
    chat_options = list(dict.fromkeys([chat_current, *chat_options]))

    embedding_provider = settings.resolved_embedding_provider()
    if embedding_provider == "ollama":
        embedding_current = settings.ollama_embedding_model
        embedding_options = list(dict.fromkeys(settings.ollama_embedding_models or [embedding_current]))
    elif embedding_provider == "gemini":
        embedding_current = settings.embedding_model
        embedding_options = list(dict.fromkeys(settings.gemini_embedding_models or [embedding_current]))
    else:
        embedding_current = settings.embedding_model
        embedding_options = [embedding_current]

    # The chat picker must offer BOTH engines and show which are usable right now -
    # a key for Gemini, a reachable daemon with pulled models for Ollama - so the
    # catalog probes the Ollama chat daemon unconditionally. That probe is a cheap
    # version + model-list ping (cached ~10s, no model load, no generation), so it
    # costs nothing like the ``probe=true`` live generation does.
    ollama_probe = await ollama_support.probe(settings.ollama_base_url)
    installed: list[str] = list(ollama_probe.get("models") or [])
    ollama_reachable = bool(ollama_probe.get("reachable"))

    def _installed(name: str) -> bool | None:
        # None when the daemon is unreachable: we genuinely cannot claim either way,
        # so the UI shows no badge rather than a lie in either direction.
        if not ollama_reachable:
            return None
        return ollama_support.model_is_installed(ollama_probe, name)

    def with_install(options: list[str], provider: str) -> list[dict]:
        # "Installed" is an Ollama-daemon concept. Hosted/local-ext jargon applied
        # to Gemini options stamped every cloud model "(not installed)" in the
        # picker — meaningless and alarming. Hosted arms: installed=None (n/a).
        if provider != "ollama":
            return [{"id": name, "installed": None} for name in options if name]
        return [
            {"id": name, "installed": (True if not installed else name in installed)}
            for name in options
            if name
        ]

    gemini_armed = bool(settings.google_api_key)  # the CHAT arm uses the Google key specifically
    gemini_models = list(dict.fromkeys([settings.gemini_llm_model, *(settings.gemini_llm_models or [])]))
    ollama_models = list(dict.fromkeys([settings.ollama_llm_model, *(settings.ollama_llm_models or [])]))

    #: Every chat engine this backend can answer with, independent of which one is
    #: configured. This is what lets the UI say "answer THIS question with Gemini /
    #: Ollama / offline" instead of only "pick a model within the current engine".
    arms = [
        {
            "provider": "gemini",
            "label": "Gemini (cloud)",
            "hint": "Hosted. Needs a GOOGLE_API_KEY on the backend.",
            "active": chat_provider == "gemini",
            "per_request": True,
            "current": settings.gemini_llm_model,
            "options": [{"id": name} for name in gemini_models if name],
            "available": gemini_armed,
            "unavailable_reason": None if gemini_armed else "No GOOGLE_API_KEY is configured on the backend.",
        },
        {
            "provider": "nvidia",
            "label": "NVIDIA (cloud)",
            "hint": "NVIDIA NIM models over an OpenAI-compatible endpoint. Needs a NVIDIA_API_KEY (build.nvidia.com).",
            "active": chat_provider == "nvidia",
            "per_request": True,
            "current": settings.nvidia_model,
            "options": [{"id": name} for name in nvidia_live_models if name],
            "available": bool(settings.nvidia_api_key),
            "unavailable_reason": None if settings.nvidia_api_key else "No NVIDIA_API_KEY is configured on the backend.",
        },
        {
            "provider": "openai",
            "label": "OpenAI-compatible (cloud)",
            "hint": "Any OpenAI-compatible endpoint (OpenAI, Groq, OpenRouter, LM Studio…). Needs an API key.",
            "active": chat_provider == "openai",
            "per_request": True,
            "current": settings.openai_model,
            "options": [
                {"id": name}
                for name in dict.fromkeys([settings.openai_model, *(settings.openai_chat_models or [])])
                if name
            ],
            "available": bool(settings.openai_api_key),
            "unavailable_reason": None if settings.openai_api_key else "No OPENAI_API_KEY is configured on the backend.",
        },
        {
            "provider": "ollama",
            "label": "Ollama (local)",
            "hint": f"Your machine on {settings.ollama_base_url}. Nothing leaves the box.",
            "active": chat_provider == "ollama",
            "per_request": True,
            "current": settings.ollama_llm_model,
            "options": [{"id": name, "installed": _installed(name)} for name in ollama_models if name],
            "installed_models": installed,
            "available": ollama_reachable,
            "unavailable_reason": (
                None
                if ollama_reachable
                else (ollama_probe.get("detail") or ollama_probe.get("error") or "Ollama daemon is unreachable.")
            ),
        },
        {
            "provider": "offline",
            "label": "Offline extractive",
            "hint": "No model: answers are assembled from the retrieved passages.",
            "active": chat_provider == "offline",
            "per_request": True,
            "current": "extractive-offline",
            "options": [],
            "available": True,
            "unavailable_reason": None,
        },
    ]

    catalog = {
        "chat": {
            "provider": chat_provider,
            "current": chat_current,
            "options": with_install(chat_options, chat_provider),
            # The picker sends this per request, so switching never restarts the API.
            "selectable_per_request": chat_provider in {"ollama", "gemini"},
            # The full, engine-independent catalog the chat picker renders.
            "arms": arms,
        },
        "embedding": {
            "provider": embedding_provider,
            "current": embedding_current,
            # The width the vector column was actually created with.
            "column_width": settings.embedding_dimension,
            "options": [
                {"id": name, "width": KNOWN_EMBEDDING_WIDTHS.get(name)}
                for name in embedding_options
                if name
            ],
            "note": (
                "Switching to a model whose width differs from the live column requires re-indexing: "
                "existing vectors are not comparable. Library -> select all -> Re-index afterwards."
            ),
        },
        "reranker": {
            "enabled": bool(settings.reranker_model_path),
            "current": settings.reranker_model_path,
            "options": [{"id": name or "", "label": "(none)" if not name else name} for name in (settings.reranker_models or [])],
        },
    }
    # The batch sizes actually in force, per the models we are using: embedding
    # embeds in `batch_size` chunks (clamped to the model), the reranker scores
    # `batch_size` pairs per call. Exposed so they are observable, not hidden.
    try:
        _embedder = create_embedding_provider()
        embedding_batch = int(getattr(_embedder, "batch_size", settings.embedding_batch_size))
    except Exception:  # noqa: BLE001 - a misconfig must not break the catalog
        embedding_batch = int(settings.embedding_batch_size)
    reranker_on = bool(settings.enable_reranking and settings.reranker_model_path)
    catalog["batching"] = {
        "embedding": {
            "provider": embedding_provider,
            "model": embedding_current,
            "dimension": settings.embedding_dimension,
            "batch_size": embedding_batch,
        },
        "reranker": {
            "enabled": reranker_on,
            "model": settings.reranker_model_path or None,
            "batch_size": rerank_batch_size() if reranker_on else 0,
        },
    }
    if installed:
        catalog["chat"]["installed_models"] = installed
        catalog["embedding"]["installed_models"] = installed
    return catalog
