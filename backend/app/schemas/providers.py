"""
Request bodies for the provider-switching endpoint.

Why the response is a plain dict instead of a response model: the payload mirrors
``/api/health`` and ``/api/config`` (component probes whose keys grow with the
provider), and pinning it with a model here would only make the health page and this
one drift apart. The *request* is where strictness pays: every field is validated
here and then again by the real ``Settings`` class (see the router), so a typo can
never half-apply to a live process.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

#: ``auto`` (and the empty string, which is what ``.env`` uses for "unset") restores
#: the documented rule: gemini when a key exists, otherwise the keyless arm.
LLMChoice = Literal["auto", "gemini", "nvidia", "openai", "ollama", "offline", ""]
EmbeddingChoice = Literal["auto", "gemini", "ollama", "local", ""]


class OllamaPatch(BaseModel):
    """
    Local-model settings that are safe to change on a running process.

    Field names match the ``OLLAMA_*`` environment variables (minus the prefix) so
    the UI, this API and ``.env`` all speak one vocabulary. Anything not listed is
    rejected - ``extra="forbid"`` exists so a misspelled key is a 422 instead of a
    silently ignored wish.
    """

    model_config = ConfigDict(extra="forbid")

    base_url: str | None = Field(
        default=None, description="Daemon for the chat arm, e.g. http://127.0.0.1:11434"
    )
    embedding_base_url: str | None = Field(
        default=None, description="Separate daemon for embeddings (optional)"
    )
    llm_model: str | None = Field(default=None, description="Chat model as listed by `ollama list`")
    fast_model: str | None = Field(default=None, description="Cheaper model for titles/rerank/suggestions")
    embedding_model: str | None = Field(default=None, description="Embedding model, e.g. nomic-embed-text")
    num_ctx: int | None = Field(default=None, ge=1024, le=1_000_000)
    keep_alive: str | None = Field(default=None, description="How long Ollama keeps a model loaded, e.g. 30m")
    timeout_seconds: int | None = Field(default=None, ge=5, le=3600)
    embedding_prefixes: Literal["auto", "none"] | None = None
    embedding_dimensions: int | None = Field(
        default=None,
        ge=2,
        le=8192,
        description="Matryoshka truncation size; omit to use the model's native output",
    )

    @field_validator("base_url", "embedding_base_url")
    @classmethod
    def _no_trailing_slash(cls, v: str | None) -> str | None:
        # The ollama client rejects "http://host:11434/" - normalise it here so the
        # UI cannot create an unreachable configuration by accident.
        return v.rstrip("/") if isinstance(v, str) else v

    @field_validator("llm_model", "fast_model", "embedding_model", "keep_alive")
    @classmethod
    def _trimmed(cls, v: str | None) -> str | None:
        return v.strip() if isinstance(v, str) else v


class ProviderPatchRequest(BaseModel):
    """What to change. Every field is optional; omitted fields keep their value."""

    model_config = ConfigDict(extra="forbid")

    llm_provider: LLMChoice | None = None
    embedding_provider: EmbeddingChoice | None = None
    ollama: OllamaPatch | None = None
    #: Hosted-arm chat model (e.g. "gemini-3.5-flash-lite"). Without this field
    #: the switch could change provider but never WHICH Gemini model answers,
    #: so plain API calls (no per-request model) kept using the .env default
    #: even after the user "switched" in Settings.
    gemini_llm_model: str | None = Field(default=None, max_length=200)
    #: Background-step model (routing, titles, rewrites). "" means reuse the chat model.
    gemini_fast_model: str | None = Field(default=None, max_length=200)
    #: Hosted-arm chat models for the nvidia / openai arms (same rationale as
    #: gemini_llm_model: without these the switch could change provider but
    #: never which model answers on that arm).
    nvidia_model: str | None = Field(default=None, max_length=300)
    openai_model: str | None = Field(default=None, max_length=300)

    @field_validator("gemini_llm_model", "gemini_fast_model", "nvidia_model", "openai_model")
    @classmethod
    def _trim_gemini_models(cls, v: str | None) -> str | None:
        return v.strip() if isinstance(v, str) else v

    def to_settings_patch(self) -> dict[str, object]:
        """Flatten onto settings keys; the router validates the result as real settings."""
        patch: dict[str, object] = {}
        if self.llm_provider is not None:
            patch["llm_provider"] = self.llm_provider
        if self.embedding_provider is not None:
            patch["embedding_provider"] = self.embedding_provider
        if self.gemini_llm_model:
            patch["gemini_llm_model"] = self.gemini_llm_model
        if self.gemini_fast_model is not None:
            patch["gemini_fast_model"] = self.gemini_fast_model
        if self.nvidia_model:
            patch["nvidia_model"] = self.nvidia_model
        if self.openai_model:
            patch["openai_model"] = self.openai_model
        for name, value in (self.ollama.model_dump(exclude_none=True) if self.ollama else {}).items():
            patch[f"ollama_{name}"] = value
        return patch
