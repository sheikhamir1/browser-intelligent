"""
Shared plumbing for the local (Ollama) provider arm.

Why a separate module: BOTH arms - chat and embeddings - can talk to Ollama, and
the two arms may point at *different* daemons (a laptop for generation, a GPU box
for embedding). Keeping reachability probing, model listing and dependency
reporting in one place means ``/api/health``, ``/api/providers`` and the two
provider classes all describe the same situation the same way.

Nothing here imports ``langchain_ollama`` at module scope. That integration is an
optional extra in practice - a Gemini-only deployment should not have to install it
- so imports happen inside the factories and a missing package becomes an
actionable :class:`ConfigurationError` instead of an import-time crash of the API.

Note on runtime switching: ``POST /api/providers`` changes the live
``settings`` object (see ``app/api/routers/providers.py``) rather than keeping a
shadow config here. One source of truth beats two that can disagree, and the cost
is the honest limitation that a restart re-reads ``.env``.
"""

from __future__ import annotations

import re
import time
from typing import Any

import httpx

from app.core.config import settings
from app.core.exceptions import ConfigurationError
from app.core.logging import get_logger, log_data

logger = get_logger(__name__)

#: Probes are reached from /api/health as well, so they must stay quick.
PROBE_TIMEOUT_SECONDS = 4.0

#: A daemon's model list changes only when someone pulls a model; caching for a few
#: seconds absorbs a health-check loop without going stale enough to mislead.
_PROBE_TTL_SECONDS = 10.0
_probe_cache: dict[str, tuple[float, dict]] = {}


def clear_probe_cache() -> None:
    """Used after a switch or a model pull so the next probe is fresh."""
    _probe_cache.clear()


def base_url(kind: str = "chat") -> str:
    """Which daemon this arm talks to (embeddings may run elsewhere)."""
    if kind == "embedding":
        return settings.ollama_embedding_url
    return settings.ollama_base_url


def chat_model(fast: bool = False) -> str:
    """Model name for the chat arm (``fast`` = cheap background chores)."""
    if fast:
        return settings.ollama_fast_model or settings.ollama_llm_model
    return settings.ollama_llm_model


def embedding_model() -> str:
    return settings.ollama_embedding_model


def keep_alive() -> str | None:
    return (settings.ollama_keep_alive or "").strip() or None


def timeout_seconds() -> float:
    return float(settings.ollama_timeout_seconds)


#: Units Ollama accepts in a keep_alive duration string.
_DURATION_UNITS = {
    "ns": 1,
    "us": 1_000,
    "ms": 1_000_000,
    "s": 1_000_000_000,
    "m": 60_000_000_000,
    "h": 3_600_000_000_000,
    "d": 86_400_000_000_000,
}


def keep_alive_ns() -> int | None:
    """
    ``keep_alive`` as nanoseconds, for the API surface that cannot take a string.

    ``ChatOllama`` types ``keep_alive`` as ``int | str`` but ``OllamaEmbeddings``
    takes only an ``int`` (nanoseconds) - a real asymmetry in the library that makes
    ``keep_alive="30m"`` fail validation on the embedding arm. Rather than dropping
    the setting there, convert it, so one ``OLLAMA_KEEP_ALIVE`` value means the same
    thing for both arms.

    Returns ``None`` for an unparsable value, which means "let the server use its own
    default" - a wrong number is worse than no number here.
    """
    raw = keep_alive()
    if raw is None:
        return None
    text = raw.strip().lower()
    if text in {"0", "none", "now"}:  # "unload immediately" is a legitimate policy
        return 0
    if text in {"-1", "forever"}:
        return -1
    match = re.fullmatch(r"(\d+)\s*([a-z]+)", text)
    if not match:
        logger.debug("ignoring unparseable OLLAMA_KEEP_ALIVE for embeddings", extra=log_data(keep_alive=raw))
        return None
    amount, unit = int(match.group(1)), match.group(2)
    return amount * _DURATION_UNITS.get(unit, 1_000_000_000)


def embedding_num_ctx() -> int:
    """
    Context window for the *embedding* call.

    Ollama truncates any input longer than ``num_ctx`` silently and still returns a
    perfectly valid-looking vector, so with the daemon's small default window a
    12k-character chunk is embedded from its first half only. Nothing errors;
    retrieval just permanently misses the second half of every long page - the kind of
    quality loss that gets blamed on the model. Matching the chat window is the safe
    answer, because a chunk never exceeds ``CHUNK_MAX_CHARS``.
    """
    return int(settings.ollama_num_ctx)


def client_kwargs() -> dict[str, Any]:
    """
    Kwargs forwarded to the underlying ``ollama`` HTTP clients.

    The client's own default timeout is 5 seconds, which kills any real
    generation (and any cold model load) - so it is always set explicitly, for both
    the sync and the async client ``langchain_ollama`` builds internally.
    """
    return {"timeout": timeout_seconds()}


def load_langchain_ollama() -> tuple[Any, Any]:
    """Import ``ChatOllama``/``OllamaEmbeddings`` lazily, with a useful error."""
    try:
        from langchain_ollama import ChatOllama, OllamaEmbeddings
    except ImportError as exc:
        raise ConfigurationError(
            "The Ollama provider needs the 'langchain-ollama' package. Install it with: "
            "pip install langchain-ollama   (or: pip install -r backend/requirements.txt)"
        ) from exc
    return ChatOllama, OllamaEmbeddings


async def probe(
    url: str | None = None, *, use_cache: bool = True, timeout: float = PROBE_TIMEOUT_SECONDS
) -> dict:
    """
    One cheap round trip to an Ollama daemon: version + installed model names.

    ``GET /api/version`` and ``GET /api/tags`` neither load a model nor generate a
    token, so this is safe to call from a health endpoint (hence the TTL cache). The
    dict shape never varies, so the UI can render it without branching:

        {reachable, base_url, version, models, error, detail}
    """
    target = (url or base_url()).rstrip("/")
    now = time.monotonic()
    if use_cache:
        hit = _probe_cache.get(target)
        if hit and now - hit[0] < _PROBE_TTL_SECONDS:
            return {**hit[1], "cached": True}

    result: dict[str, Any] = {
        "reachable": False,
        "base_url": target,
        "version": None,
        "models": [],
        #: Models currently resident in memory (``/api/ps``). ``None`` = could not
        #: tell (old daemon); ``[]`` = daemon answered and nothing is loaded.
        "running": None,
        "error": None,
    }
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            version = await client.get(f"{target}/api/version")
            version.raise_for_status()
            result["version"] = (version.json() or {}).get("version")
            tags = await client.get(f"{target}/api/tags")
            tags.raise_for_status()
            payload = tags.json() or {}
            result["models"] = sorted({m["name"] for m in payload.get("models", []) if m.get("name")})
            # /api/ps is a second cheap GET (no generation, no model load) that
            # tells us whether the chat model is already in memory. Health uses
            # this to avoid cold-starting a model inside a probe. Failure is not
            # fatal: fall back to "unknown" and keep the daemon reachable.
            try:
                ps = await client.get(f"{target}/api/ps")
                ps.raise_for_status()
                ps_payload = ps.json() or {}
                result["running"] = sorted(
                    {m["name"] for m in ps_payload.get("models", []) if m.get("name")}
                )
            except Exception:  # noqa: BLE001 - optional endpoint, never fail the probe
                result["running"] = None
            result["reachable"] = True
    except httpx.HTTPStatusError as exc:
        result["error"] = f"Ollama answered HTTP {exc.response.status_code} from {target}"
    except (httpx.HTTPError, OSError) as exc:
        # The common case: Ollama is not running, or listens on another host/port.
        result["error"] = f"Cannot reach Ollama at {target}: {type(exc).__name__}: {str(exc)[:160]}"
    except Exception as exc:  # noqa: BLE001 - a probe must never raise into a request
        logger.warning("ollama probe failed", extra=log_data(url=target, error=str(exc)[:200]))
        result["error"] = str(exc)[:200]

    result["detail"] = (
        f"{result['version'] or '?'}, {len(result['models'])} model(s) installed"
        if result["reachable"]
        else (result.get("error") or "unreachable")
    )
    if use_cache:
        _probe_cache[target] = (now, result)
    return result


def _model_matches(names: list[str], model: str) -> bool | None:
    """Prefix-aware match: ``llama3.1`` also matches ``llama3.1:latest``."""
    wanted = (model or "").strip()
    if not wanted:
        return None
    if wanted in names:
        return True
    base = wanted.split(":")[0]
    return any(name == f"{base}:latest" or name.split(":")[0] == base for name in names)


def model_is_installed(probe_result: dict, model: str) -> bool | None:
    """
    ``True``/``False`` when the daemon answered, ``None`` when we cannot tell.

    Matching is prefix-aware because Ollama lists tags (``llama3.1:8b``) while people
    often configure a family (``llama3.1`` resolves to its ``latest`` tag).
    """
    if not probe_result.get("reachable"):
        return None
    return _model_matches(probe_result.get("models") or [], model)


def model_is_loaded(probe_result: dict, model: str) -> bool | None:
    """
    Is ``model`` already resident in memory (``/api/ps``)?

    ``None`` when the daemon cannot tell us (old Ollama without ``/api/ps``).
    """
    running = probe_result.get("running")
    if running is None:
        return None
    return _model_matches(running, model)


def describe(kind: str, probe_result: dict | None = None) -> dict:
    """
    A compact, secret-free description of one arm, for ``/api/config`` and the UI.

    Deliberately includes what a human needs to *fix* a bad state (URL, model,
    whether that model is pulled) rather than only echoing config values: that is
    what turns "answers look wrong" into "the model you typed has not been pulled".
    """
    url = base_url(kind)
    model = chat_model() if kind == "chat" else embedding_model()
    out: dict[str, Any] = {
        "provider": "ollama",
        "kind": kind,
        "base_url": url,
        "model": model,
        "timeout_seconds": timeout_seconds(),
    }
    if kind == "chat":
        out["fast_model"] = chat_model(fast=True)
        out["num_ctx"] = settings.ollama_num_ctx
        out["keep_alive"] = keep_alive()
    else:
        out["dimensions"] = settings.ollama_embedding_dimensions or settings.embedding_dimension
        out["requested_dimensions"] = settings.ollama_embedding_dimensions
        out["prefixes"] = bool(settings.ollama_embedding_prefixes_for(model))
    if probe_result is not None:
        out["reachable"] = bool(probe_result.get("reachable"))
        out["ollama_version"] = probe_result.get("version")
        out["model_installed"] = model_is_installed(probe_result, model)
        out["installed_models"] = probe_result.get("models") or []
        out["detail"] = probe_result.get("detail") or probe_result.get("error")
    return out


def connection_instructions(url: str, model: str) -> str:
    """
    The exact two commands to fix the most common failure, generated from the
    configured values. Surfaced in error messages because "connection refused"
    alone tells you nothing about which of the three causes you have.
    """
    host = url.removeprefix("http://").removeprefix("https://")
    local = host.startswith(("127.0.0.1", "localhost", "[::1]"))
    if local:
        return (
            f"Start Ollama (ollama serve) and pull the model: ollama pull {model}. "
            f"If it listens elsewhere, set OLLAMA_BASE_URL (currently {url})."
        )
    return (
        f"Ollama is configured on a remote host ({host}). Check it is running and reachable "
        f"(curl {url}/api/version), that OLLAMA_HOST=0.0.0.0 there, and that the model is pulled: "
        f"ollama pull {model}."
    )
