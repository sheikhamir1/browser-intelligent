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
LLMChoice = Literal["auto", "gemini", "ollama", "offline", ""]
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

    def to_settings_patch(self) -> dict[str, object]:
        """Flatten onto settings keys; the router validates the result as real settings."""
        patch: dict[str, object] = {}
        if self.llm_provider is not None:
            patch["llm_provider"] = self.llm_provider
        if self.embedding_provider is not None:
            patch["embedding_provider"] = self.embedding_provider
        for name, value in (self.ollama.model_dump(exclude_none=True) if self.ollama else {}).items():
            patch[f"ollama_{name}"] = value
        return patch
