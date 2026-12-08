"""
Chat model factory: one interface, three interchangeable chat arms.

* ``gemini``  - LangChain ``ChatGoogleGenerativeAI``. Hosted, best quality.
* ``ollama``  - LangChain ``ChatOllama`` against a local daemon. Nothing leaves the
  machine; the model, context window and warm-keep policy are configured by
  ``OLLAMA_*``.
* ``offline`` - :class:`OfflineExtractiveChatModel`, a *real* LangChain chat model
  (it subclasses ``BaseChatModel``) that answers by selecting and citing the
  highest-signal sentences from the retrieved context. No key, no daemon, fully
  deterministic.

All three satisfy the same ``BaseChatModel`` contract, which is the whole point:
every chain, prompt, streaming path, citation normaliser and retry policy in the
project is identical whichever arm is selected, so "runs with zero credentials"
and "runs on my GPU box" are the same code path being exercised. Switching the
chat arm never touches retrieval, and switching it is independent of the embedding
arm (see ``app/services/embedding/service.py``), so a deployment can pay for
Gemini embeddings while generating locally, or the other way round.
"""

from __future__ import annotations

import asyncio
import os
import re
from collections.abc import Iterator, Sequence
from typing import Any

from langchain_core.callbacks import (
    AsyncCallbackManagerForLLMRun,
    CallbackManagerForLLMRun,
)
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult

from app.core.config import settings
from app.core.exceptions import ConfigurationError
from app.core.logging import get_logger, log_data
from app.utils.text import normalize_whitespace, split_into_sentences

logger = get_logger(__name__)

_CONTEXT_HEADING = re.compile(r"^\s*(?:#+\s*)?(?:Retrieved context|Context)\s*:?\s*$", re.I | re.M)
_SOURCE_MARK = re.compile(r"^\[\d+\]")


class LLMUnavailable(ConfigurationError):
    """Raised when no provider is usable (no key, offline mode disabled)."""


def _api_key() -> str | None:
    """Key from settings or the environment (``GEMINI_API_KEY`` is accepted too)."""
    return (
        settings.google_api_key or os.getenv("GEMINI_API_KEY", "") or os.getenv("GOOGLE_API_KEY", "") or None
    )


def _content_to_text(content: Any) -> str:
    """
    Flatten a LangChain message ``content`` to plain text.

    Gemini can return a list of content blocks and Ollama a plain string, so both
    arms need this to be handled in one place - otherwise a health check or a title
    generation would see ``"[{'text': ...}]"`` and report nonsense.
    """
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict):
                parts.append(str(part.get("text", "") or ""))
            else:
                parts.append(str(part))
        return " ".join(p for p in parts if p)
    return str(content) if content is not None else ""


def resolve_provider() -> str:
    """
    Which chat provider will actually be used, after the auto rule is applied.

    ``gemini`` | ``ollama`` | ``offline``. The logic lives on the Settings object so
    the HTTP layer (``/api/config``, ``/api/providers``) and this factory cannot
    disagree about what the deployment is doing.
    """
    return settings.resolved_llm_provider()


#: Spelling variants the UI/env accept for each provider. Anything else (including
#: ``""`` and ``"auto"``) means "no explicit override" so the request follows the
#: configured arm - which is what a fresh clone and every older client expect.
_PROVIDER_ALIASES = {
    "gemini": "gemini",
    "google": "gemini",
    "nvidia": "nvidia",
    "nvidia-nim": "nvidia",
    "nim": "nvidia",
    "openai": "openai",
    "openai-compatible": "openai",
    "openai_compatible": "openai",
    "ollama": "ollama",
    "offline": "offline",
    "local": "offline",
    "mock": "offline",
    "echo": "offline",
    "off": "offline",
    "none": "offline",
}


def coerce_provider(value: object) -> str | None:
    """
    Normalise an *explicit* provider choice to ``gemini`` | ``ollama`` | ``offline``.

    Returns ``None`` for ``""``, ``"auto"``, ``None`` or any unknown value: there is
    no per-request provider in that case, so the request keeps following the
    configured arm. Returning ``None`` (rather than raising) is deliberate - a bad
    ``provider`` field from an old client or a hand-edited body must degrade to the
    documented default, not turn every chat request into a 500.
    """
    if value is None:
        return None
    return _PROVIDER_ALIASES.get(str(value).strip().lower())


def effective_provider(provider: str | None = None) -> str:
    """
    The provider a call should really use: the explicit request choice if there is
    a valid one, otherwise the configured (active) arm.

    This is the single seam that lets the chat model be answered by a *different*
    arm than the deployment default - "Gemini quota is out, use my local model for
    this question" - without mutating global settings or restarting anything.
    """
    explicit = coerce_provider(provider)
    if explicit:
        return explicit
    return resolve_provider()


def active_model_name(provider: str | None = None) -> str:
    """
    The model name the resolved chat arm will really use.

    Response payloads and logs report this instead of ``settings.gemini_llm_model``:
    a local (or offline) deployment that answers "gemini-2.5-flash" makes the user
    debug the wrong thing. Keep this as the single fallback so /api/chat, the SSE
    frames and the startup log cannot drift apart.

    When ``provider`` is passed the reported name is the model *that arm* is
    configured with, so a per-request Gemini override says "gemini-2.5-flash" and an
    Ollama one says "llama3.1:8b" - not whichever arm happens to be the default.
    """
    resolved = effective_provider(provider)
    if resolved == "ollama":
        from app.services.providers import ollama as ollama_support

        return ollama_support.chat_model()
    if resolved == "offline":
        return "extractive-offline"
    if resolved == "nvidia":
        return settings.nvidia_model
    if resolved == "openai":
        return settings.openai_model
    return settings.gemini_llm_model


def fast_model_name(provider: str | None = None) -> str:
    """
    The model the *cheap* background calls (query rewrite, titles, suggestions)
    will really use on this arm.

    Same contract as :func:`active_model_name` and the same reason it exists:
    the nvidia/openai arms have no separate fast entry point - ``get_chat_model``
    ignores ``fast`` for them and uses the arm's own model - so reporting
    ``settings.gemini_fast_model`` for an nvidia deployment made ``/api/config``
    name a model that was never called. Reported here once so ``/api/config``,
    ``/api/providers`` and any future surface cannot disagree.
    """
    resolved = effective_provider(provider)
    if resolved == "ollama":
        from app.services.providers import ollama as ollama_support

        return ollama_support.chat_model(fast=True)
    if resolved == "offline":
        return "extractive-offline"
    if resolved == "nvidia":
        return settings.nvidia_model
    if resolved == "openai":
        return settings.openai_model
    return settings.gemini_fast_model or settings.gemini_llm_model


def supports_extras(provider: str | None = None) -> bool:
    """
    Can the current chat arm be trusted with the optional quality steps?

    Those steps (follow-up suggestions, LLM reranking, auto titles) are extra calls
    that add latency and cost. They are skipped only for the offline extractive
    model, which cannot follow the instruction shapes. A local Ollama model is a
    real instruct model, so everything stays on - that distinction is why this is a
    named predicate instead of ``resolve_provider() == "offline"`` sprinkled around.

    ``provider`` lets a per-request override turn the extras off for an offline
    answer even when the deployment default would keep them on.
    """
    return effective_provider(provider) != "offline"


def sanitize_model_for_provider(model: str | None, provider: str | None = None) -> str | None:
    """
    Drop an explicit model name that does not belong to the target provider.

    A conversation (or the Settings picker) can carry a model saved under a
    different chat arm - e.g. a thread created while ``LLM_PROVIDER=ollama``
    storing ``llama3.2:1b``, then the answer is routed to Gemini. Sending that to
    the Gemini API is a hard 404 (``models/llama3.2:1b is not found``), so the
    stale value is discarded and the provider's own configured model is used.

    The discriminator is the Ollama ``name:tag`` form (contains ``:``); Gemini
    model names never do, and are dropped for the Ollama arm because a Gemini
    name is not a locally-installed model. ``provider`` selects which arm to test
    against (default = the active one); passing it is what makes a per-request
    "use Ollama / llama3.2:1b" keep its name instead of being silently dropped.
    """
    resolved = effective_provider(provider)
    if not model:
        return None
    if resolved == "offline":
        return None
    if resolved == "gemini" and ":" in model:
        return None
    if resolved in {"nvidia", "openai"} and (":" in model or model.lower().startswith("gemini")):
        return None
    if resolved == "ollama" and ("/" in model or "gemini" in model.lower()):
        return None
    return model


def get_chat_model(
    *,
    provider: str | None = None,
    model: str | None = None,
    temperature: float | None = None,
    max_tokens: int | None = None,
    top_p: float | None = None,
    streaming: bool = False,
    fast: bool = False,
) -> BaseChatModel:
    """
    Build a chat model for one request.

    ``fast=True`` selects ``GEMINI_FAST_MODEL`` / ``OLLAMA_FAST_MODEL`` for cheap
    background work (query condensation, routing, follow-up suggestions) so the
    user-visible answer keeps the better model.

    ``provider`` overrides the *configured* arm for this single call - it is how a
    question is answered by Ollama when the deployment default is Gemini (or the
    reverse). Omitted/blank/unknown = the configured arm, so every existing caller
    is unaffected. ``model`` is sanitised against that same provider (never a
    cross-provider name reaches the client).
    """
    provider = effective_provider(provider)
    # Never hand a cross-provider model name to the client (see above).
    model = sanitize_model_for_provider(model, provider)

    if provider == "offline":
        logger.debug("using offline extractive chat model")
        return OfflineExtractiveChatModel()

    if provider == "ollama":
        return _build_ollama_model(
            model=model,
            temperature=temperature,
            max_tokens=max_tokens,
            top_p=top_p,
            streaming=streaming,
            fast=fast,
        )

    if provider in {"nvidia", "openai"}:
        return _build_openai_compatible_model(
            provider=provider,
            model=model,
            temperature=temperature,
            max_tokens=max_tokens,
            top_p=top_p,
            streaming=streaming,
        )

    if provider not in {"gemini"}:
        # Settings validates the value on load, so this only fires for a value
        # assigned at runtime by an unvalidated caller.
        raise ConfigurationError(
            f"Unknown LLM_PROVIDER={provider!r} (expected 'gemini', 'nvidia', 'openai', 'ollama' or 'offline')"
        )

    api_key = _api_key()
    if not api_key:
        raise LLMUnavailable(
            "GOOGLE_API_KEY is not set, so the Gemini chat model cannot be created. "
            "Add it to .env (https://aistudio.google.com/apikey) or set LLM_PROVIDER=offline "
            "for a keyless, extractive preview."
        )

    try:
        from langchain_google_genai import ChatGoogleGenerativeAI
    except ImportError as exc:  # pragma: no cover
        raise ConfigurationError(
            "langchain-google-genai is not installed. Run: pip install -r backend/requirements.txt"
        ) from exc

    chosen_model = model or (
        settings.gemini_fast_model if fast and settings.gemini_fast_model else settings.gemini_llm_model
    )
    kwargs: dict[str, Any] = {
        "model": chosen_model,
        "google_api_key": api_key,
        "temperature": settings.llm_temperature if temperature is None else temperature,
        "max_output_tokens": settings.llm_max_tokens if max_tokens is None else max_tokens,
        "top_p": settings.llm_top_p if top_p is None else top_p,
        "streaming": streaming,
        # Transient 429/5xx are handled by our own retry policy around the chain,
        # so keep the SDK's internal retries small to bound worst-case latency.
        "max_retries": min(settings.llm_max_retries, 2),
        "timeout": settings.llm_timeout_seconds,
        "additional_headers": {"x-goog-api-client": "browser-intelligence-rag/2.0"},
    }
    # Gemini 2.5+ models "think" before answering. That is great for the visible
    # answer and wasteful for background chores (query rewrite, titles), where we
    # would rather pay 200ms than 5s. Some models reject thinking_config outright,
    # so a construction failure retries without it instead of breaking requests.
    # Only send thinking_config when it is explicitly configured: models disagree
    # on which shape they accept (2.5 rejects ``thinking_level``, flash-lite
    # rejects ``thinking_budget: 0``), so the safe default is "say nothing".
    budget = settings.fast_thinking_budget if fast else settings.llm_thinking_budget
    if budget is not None:
        kwargs["thinking_config"] = {"thinking_budget": int(budget)}
        kwargs["include_thoughts"] = False
        try:
            return ChatGoogleGenerativeAI(**kwargs)
        except Exception as exc:  # noqa: BLE001 - retry without the optional knob
            logger.warning(
                "thinking_config rejected by provider; falling back to model default",
                extra=log_data(error=str(exc)[:200], model=chosen_model),
            )
            kwargs.pop("thinking_config", None)
            kwargs.pop("include_thoughts", None)

    logger.debug(
        "chat model created",
        extra=log_data(
            model=chosen_model, temperature=kwargs["temperature"], max_tokens=kwargs["max_output_tokens"]
        ),
    )
    return ChatGoogleGenerativeAI(**kwargs)


def _build_openai_compatible_model(
    *,
    provider: str,
    model: str | None,
    temperature: float | None,
    max_tokens: int | None,
    top_p: float | None,
    streaming: bool,
) -> BaseChatModel:
    """
    NVIDIA NIM / generic OpenAI-compatible chat model via ``ChatOpenAI``.

    Both arms speak the OpenAI wire format; they differ only in key env var,
    base URL, and default model — so one builder serves both (and any other
    compatible endpoint via ``OPENAI_BASE_URL``). SDK-internal retries are
    disabled (``max_retries=0``): our chains layer retries with classification
    and backoff, and stacked retry loops multiply latency badly on 429s.
    """
    if provider == "nvidia":
        api_key = settings.nvidia_api_key
        base_url = settings.nvidia_base_url
        chosen = model or settings.nvidia_model
        key_name = "NVIDIA_API_KEY"
    else:
        api_key = settings.openai_api_key
        base_url = settings.openai_base_url
        chosen = model or settings.openai_model
        key_name = "OPENAI_API_KEY"
    if not api_key:
        raise LLMUnavailable(
            f"{key_name} is not set, so the {provider} chat model cannot be created. "
            f"Add it to .env or set LLM_PROVIDER=offline for a keyless, extractive preview."
        )
    try:
        from langchain_openai import ChatOpenAI
    except ImportError as exc:  # pragma: no cover
        raise ConfigurationError(
            "langchain-openai is not installed. Run: pip install -r backend/requirements.txt"
        ) from exc
    kwargs: dict[str, Any] = {
        "model": chosen,
        "api_key": api_key,
        "base_url": (base_url or "").rstrip("/"),
        "temperature": settings.llm_temperature if temperature is None else temperature,
        "max_tokens": settings.llm_max_tokens if max_tokens is None else max_tokens,
        "streaming": streaming,
        "max_retries": 0,
        "request_timeout": settings.llm_timeout_seconds,
    }
    if top_p is not None:
        kwargs["top_p"] = top_p
    logger.debug(
        "chat model created (openai-compatible)",
        extra=log_data(provider=provider, model=chosen, base_url=kwargs["base_url"]),
    )
    return ChatOpenAI(**kwargs)


async def _openai_models_probe(base_url: str, api_key: str) -> tuple[bool, str]:
    """Quota-free readiness for OpenAI-compatible arms: GET {base}/models."""
    import httpx

    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(
                f"{(base_url or '').rstrip('/')}/models",
                headers={"Authorization": f"Bearer {api_key}"},
            )
    except Exception as exc:  # noqa: BLE001 - reported, never raised
        return False, str(exc)[:200]
    if response.status_code == 200:
        return True, "models endpoint reachable (quota-free probe)"
    return False, f"HTTP {response.status_code}: {response.text[:160]}"


async def _gemini_models_probe(api_key: str) -> tuple[bool, str]:
    """Quota-free Gemini readiness: GET /v1beta/models (key + reachability)."""
    import httpx

    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(
                "https://generativelanguage.googleapis.com/v1beta/models",
                params={"key": api_key},
            )
    except Exception as exc:  # noqa: BLE001 - reported, never raised
        return False, str(exc)[:200]
    if response.status_code == 200:
        return True, "models endpoint reachable (quota-free probe)"
    return False, f"HTTP {response.status_code}: {response.text[:160]}"


async def llm_healthcheck() -> dict[str, object]:
    """
    Tiny round-trip for ``/api/health`` (never raises; reports the failure).

    Each arm is checked in the cheapest way that actually proves it works: the
    offline model only has to construct, Ollama is first probed for the model being
    installed (so "you forgot to pull it" is said out loud instead of surfacing as a
    500 later), and Gemini gets a one-word generation because that is what validates
    a key and a quota.
    """
    provider = resolve_provider()
    if provider == "offline":
        return {"provider": "offline", "model": "extractive", "ok": True, "detail": "no API key configured"}

    if provider == "ollama":
        from app.services.providers import ollama as ollama_support

        probe = await ollama_support.probe()
        base = {
            "provider": "ollama",
            "model": ollama_support.chat_model(),
            "base_url": probe["base_url"],
        }
        if not probe["reachable"]:
            return {**base, "ok": False, "detail": probe["detail"]}
        installed = ollama_support.model_is_installed(probe, ollama_support.chat_model())
        if installed is False:
            return {
                **base,
                "ok": False,
                "installed_models": probe["models"],
                "detail": (
                    f"Ollama {probe['version'] or ''} is up at {probe['base_url']} but has no "
                    f"model named {ollama_support.chat_model()!r}. Pull it: "
                    f"ollama pull {ollama_support.chat_model()}"
                ),
            }
        loaded = ollama_support.model_is_loaded(probe, ollama_support.chat_model())
        if loaded is not True:
            # Do NOT cold-load a model inside a health poll. Loading an LLM can
            # exceed the /health budget (6s) and the probe then reports "timed
            # out" for a daemon that is perfectly healthy - exactly the false
            # "degraded" (that self-heals minutes later once the model warms).
            # "Daemon reachable + model installed" is the same readiness rule the
            # embedding probe uses; the live generation runs only when the model
            # is already resident, so it validates generation cheaply.
            return {
                **base,
                "ok": True,
                "model_loaded": bool(loaded),
                "detail": f"{probe['detail']}; model installed, idle (loads on first question)",
            }
        try:
            # The model is already resident, so this 3-token generation is cheap
            # and proves the arm works without paying a cold-load cost.
            model = get_chat_model(model=ollama_support.chat_model(), max_tokens=8, fast=False)
            result = await asyncio.wait_for(
                model.ainvoke("Reply with exactly: OK"), timeout=ollama_support.timeout_seconds()
            )
            text = _content_to_text(getattr(result, "content", ""))
            return {
                **base,
                "ok": bool(text.strip()),
                "detail": f"{probe['detail']}; reply={normalize_whitespace(text)[:40] or 'empty'}",
            }
        except Exception as exc:  # noqa: BLE001 - health checks must never 500
            logger.warning("ollama chat healthcheck failed", extra=log_data(error=str(exc)[:200]))
            return {**base, "ok": False, "detail": f"generation failed: {str(exc)[:200]}"}

    if provider in {"nvidia", "openai"}:
        # OpenAI-compatible arms: quota-free models-list probe (same rationale
        # as the Gemini arm below — never spend a generation on health).
        if provider == "nvidia":
            api_key, base_url, model_name = settings.nvidia_api_key, settings.nvidia_base_url, settings.nvidia_model
            key_name = "NVIDIA_API_KEY"
        else:
            api_key, base_url, model_name = settings.openai_api_key, settings.openai_base_url, settings.openai_model
            key_name = "OPENAI_API_KEY"
        if not api_key:
            return {"provider": provider, "model": model_name, "ok": False, "detail": f"no {key_name} configured"}
        ok, detail = await _openai_models_probe(base_url, api_key)
        return {"provider": provider, "model": model_name, "ok": ok, "detail": detail}

    # Gemini arm: probe the models endpoint instead of generating. A one-word
    # generation every health cycle (60s cache) burns ~1,440 requests/day of
    # the free-tier RPD quota by itself — observed exhausting the key while
    # real chat calls then failed 429. Listing models validates key + reach
    # without consuming generation quota.
    api_key = _api_key()
    if not api_key:
        return {
            "provider": provider,
            "model": settings.gemini_llm_model,
            "ok": False,
            "detail": "no API key configured",
        }
    ok, detail = await _gemini_models_probe(api_key)
    return {"provider": provider, "model": settings.gemini_llm_model, "ok": ok, "detail": detail}


def _build_ollama_model(
    *,
    model: str | None,
    temperature: float | None,
    max_tokens: int | None,
    top_p: float | None,
    streaming: bool,
    fast: bool,
) -> BaseChatModel:
    """
    ``ChatOllama`` configured for retrieval work, not for a chat REPL.

    Three things here are load-bearing, and each one prevents a failure mode that
    looks like a quality bug rather than a configuration bug:

    * ``num_ctx`` - the server's default window is small (2048 documented, 4096 in
      recent builds) and it truncates by dropping the OLDEST prompt tokens, silently:
      the model answers from half the sources and the citations look wrong. Sending the
      window per request is also the only override that beats the daemon's
      ``OLLAMA_CONTEXT_LENGTH`` and a Modelfile ``PARAMETER num_ctx``, so behaviour
      cannot change underneath us. Default 16384 = ``CONTEXT_TOKEN_BUDGET`` + answer.
    * ``num_predict`` - Ollama's name for max output tokens. Without it, thinking
      models happily spend the whole budget on reasoning and return no answer.
    * ``keep_alive`` - cold-loading an 8B model costs 10-30s, so the first token of
      a session would look like a hang. The default keeps the model resident for
      30 minutes.

    ``streaming`` maps onto this client's (awkward) real knobs - see the comment in
    the kwargs below. Both directions are asserted against the wire in
    tests/test_providers_matrix.py, because guessing here is invisible in logs.
    """
    from app.services.providers import ollama as ollama_support

    ChatOllama, _ = ollama_support.load_langchain_ollama()
    chosen = model or ollama_support.chat_model(fast=fast)
    kwargs: dict[str, Any] = {
        "model": chosen,
        "base_url": ollama_support.base_url("chat"),
        "temperature": settings.llm_temperature if temperature is None else temperature,
        "top_p": settings.llm_top_p if top_p is None else top_p,
        "num_predict": settings.llm_max_tokens if max_tokens is None else max_tokens,
        "num_ctx": settings.ollama_num_ctx,
        # Verified against langchain-ollama 1.1.0 rather than assumed: ChatOllama has
        # no `streaming` constructor field (one is silently dropped) and its
        # `_generate` deliberately consumes a stream and aggregates it, so an
        # ainvoke ends up as `stream: true` on the wire unless `stream=False` is
        # passed at call time. Two knobs are therefore set: `disable_streaming` stops
        # the base class from choosing the streaming branch because a streaming
        # callback is attached, and the `bind` below puts the explicit
        # `"stream": false` into the request for our non-streaming calls (titles,
        # rerank scoring, query condensation) - fewer chunked-transfer edge cases
        # through a proxy, and a provider error arrives as one clean HTTP response
        # instead of a half-open stream.
        "disable_streaming": not streaming,
        "client_kwargs": ollama_support.client_kwargs(),
        "async_client_kwargs": ollama_support.client_kwargs(),
    }
    keep_alive = ollama_support.keep_alive()
    if keep_alive:
        kwargs["keep_alive"] = keep_alive

    logger.debug(
        "ollama chat model created",
        extra=log_data(
            model=chosen,
            base_url=kwargs["base_url"],
            num_ctx=kwargs["num_ctx"],
            num_predict=kwargs["num_predict"],
            keep_alive=keep_alive,
            fast=fast,
        ),
    )
    model = ChatOllama(**kwargs)
    return model if streaming else model.bind(stream=False)


# --------------------------------------------------------------------------- #
# Offline model
# --------------------------------------------------------------------------- #


class OfflineExtractiveChatModel(BaseChatModel):
    """
    A keyless, deterministic stand-in that still produces a *grounded* answer.

    Strategy: locate the retrieved-context section of the prompt, score each
    numbered block's sentences against the question (term overlap + positional
    bonus), and emit the best sentences as bullet points with their original
    ``[n]`` citations kept. That is real extractive QA: it can only say what the
    corpus says, which makes it safe for demos and useful for debugging retrieval.
    """

    #: Marks the output as machine-extracted so nobody mistakes it for Gemini.
    banner: str = "**Offline preview** - no Gemini API key is configured, so this answer is an extractive summary of the retrieved passages (no generative reasoning). Set `GOOGLE_API_KEY` for full answers."

    @property
    def _llm_type(self) -> str:  # LangChain contract
        return "offline-extractive"

    # ------------------------------------------------------------------ core
    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: CallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        text = self._answer(messages)
        message = AIMessage(content=text, response_metadata={"provider": "offline", "model": self._llm_type})
        return ChatResult(generations=[ChatGeneration(message=message)])

    async def _agenerate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: AsyncCallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> ChatResult:
        return self._generate(messages, stop, run_manager=None, **kwargs)  # type: ignore[arg-type]

    def _stream(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: CallbackManagerForLLMRun | None = None,
        **kwargs: Any,
    ) -> Iterator[ChatGenerationChunk]:
        """Stream word-by-word so the SSE path behaves like a real model."""
        text = self._answer(messages)
        buffer: list[str] = []
        for token in re.split(r"(\s+)", text):
            buffer.append(token)
            if sum(len(t) for t in buffer) >= 24:
                chunk = "".join(buffer)
                buffer = []
                yield ChatGenerationChunk(message=AIMessageChunk(content=chunk))
        if buffer:
            yield ChatGenerationChunk(message=AIMessageChunk(content="".join(buffer)))

    # --------------------------------------------------------------- extraction
    def _answer(self, messages: Sequence[BaseMessage]) -> str:
        prompt = "\n\n".join(_message_text(m) for m in messages)
        question = _extract_question(prompt)
        blocks = _extract_context_blocks(prompt)

        if not blocks:
            return (
                f"{self.banner}\n\n"
                "I could not find any relevant material in your saved pages for this question. "
                "Save a page with the browser extension (or add one by URL in the Library) and ask again."
            )

        query_terms = set(re.findall(r"[a-z0-9]{3,}", question.lower()))
        scored: list[tuple[float, str]] = []
        for source_index, sentence in blocks:
            terms = re.findall(r"[a-z0-9]{3,}", sentence.lower())
            if not terms:
                continue
            overlap = len(query_terms & set(terms)) / (len(query_terms) or 1)
            coverage = len(set(terms) & query_terms)
            # A sentence with no term overlap at all is not "a weaker answer", it is
            # a different subject. Emitting it anyway (previous behaviour) padded the
            # reply with off-topic quotes whenever the candidate set was small, which
            # makes the offline preview look broken even when retrieval was fine.
            if coverage == 0:
                continue
            length_penalty = 1.0 if 8 <= len(terms) <= 80 else 0.55
            score = overlap * 2.0 + coverage * 0.35 + length_penalty
            # Keep the citation marker attached: the answer can only cite a real passage.
            scored.append((score, f"{sentence} [{source_index}]"))

        if not scored:
            first = blocks[0]
            return f"{self.banner}\n\n{first[1]}\n\n[Source: passage {first[0]}]"

        scored.sort(key=lambda item: item[0], reverse=True)
        picked: list[str] = []
        seen: set[str] = set()
        for _, line in scored:
            key = line[:90].lower()
            if key in seen:
                continue
            seen.add(key)
            picked.append(line)
            if len(picked) >= 4:
                break

        bullets = "\n".join(f"- {line}" for line in picked)
        answer = f"{self.banner}\n\n**What your saved pages say about “{normalize_whitespace(question)[:120] or 'this'}”:**\n\n{bullets}"
        if len(picked) == 1:
            answer += "\n\n_Single strongest passage found; add more related pages for a broader answer._"
        return answer


# --------------------------------------------------------------------------- #
# prompt parsing helpers (offline model only)
# --------------------------------------------------------------------------- #


def _message_text(message: BaseMessage) -> str:
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict):
                parts.append(str(part.get("text") or ""))
        return "\n".join(p for p in parts if p)
    return str(content)


def _extract_question(prompt: str) -> str:
    """
    Pull the user question out of the assembled RAG prompt.

    The production template puts the question under ``## Question`` and ends with
    ``Constraints:``, which the first pattern handles. A *scoring* function should
    still work when the prompt shape changes, so there are two fallbacks (line
    after ``Question:`` up to a blank line, then the last long line), and a final
    guard that strips a leaked context block: swallowing the retrieved passages
    would make every sentence "match" the question and turn the extractive answer
    into an off-topic paste.
    """
    patterns = (
        r"(?:^|\n)\s*(?:##\s*)?Question\s*:?\s*(.+?)(?:\n\s*(?:##|Constraints|Instructions)\b|\Z)",
        r"Question\s*:?\s*(.+?)(?:\n\s*\n|\Z)",
    )
    text = ""
    for pattern in patterns:
        match = re.search(pattern, prompt, re.I | re.S)
        if match:
            text = match.group(1).strip()
            break
    if not text:
        # Fallback: last non-empty user-ish line.
        for line in reversed([ln for ln in prompt.splitlines() if ln.strip()]):
            if len(line) > 12:
                text = line.strip()
                break
    # A "[1] Title" header means the retrieved context leaked into the question.
    text = re.split(r"\n\s*\n?\s*\[1\]\s", text)[0]
    return normalize_whitespace(text)[:1000]


def _extract_context_blocks(prompt: str) -> list[tuple[int, str]]:
    """
    Return ``[(source_index, sentence), ...]`` from the numbered context section.

    ``[3]`` markers are produced by the context builder, so citations in the
    offline answer always point at a real passage.
    """
    start = _CONTEXT_HEADING.search(prompt)
    section = prompt[start.end() :] if start else prompt
    if start:
        # Stop at the next section: without this the *instructions* after the
        # context are parsed as passages, so an empty retrieval still "finds"
        # something and the model quotes the prompt back with a fake [1] citation.
        stop = re.search(r"\n\s*(?:##\s|Question\s*:)", section)
        if stop:
            section = section[: stop.start()]
    current = 0
    out: list[tuple[int, str]] = []
    for raw_line in section.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        marker = re.match(r"^\[?(\d+)\]$", line)
        if marker:
            current = int(marker.group(1))
            continue
        numbered = _SOURCE_MARK.match(line)
        if numbered:
            index = int(numbered.group(0).strip("[]"))
            current = index
            line = line[numbered.end() :].strip()
        if current == 0:
            continue
        for sentence in split_into_sentences(line):
            sentence = sentence.strip()
            if len(sentence.split()) >= 5:
                out.append((current, sentence))
    # Deliberately no "unnumbered context" fallback: our context builder always
    # writes ``[n] Title``, and guessing at unnumbered text once produced citations
    # for the prompt's own instructions (the model then quoted the template back at
    # the user). An empty list here means "nothing citable", which the caller turns
    # into the honest refusal - the correct outcome.
    return out[:120]
