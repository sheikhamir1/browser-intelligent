"""
Application settings.

Single source of truth for every tunable in the backend. Values come from (in
priority order):

1. real environment variables            (docker compose, CI, shell exports)
2. the repo-root ``.env`` file            (local development)
3. the defaults declared on this class    (safe for a fresh clone)

Everything is validated at import time, so a typo in ``.env`` fails fast with a
readable message instead of blowing up inside a request.
"""

from __future__ import annotations

import functools
from pathlib import Path
from typing import Annotated, Literal

from pydantic import computed_field, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

# backend/app/core/config.py -> parents[0]=core [1]=app [2]=backend [3]=repo root
REPO_ROOT = Path(__file__).resolve().parents[3]
ENV_FILE = REPO_ROOT / ".env"

LogLevel = Literal["CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"]
Environment = Literal["development", "test", "production"]


class Settings(BaseSettings):
    """Validated, immutable application settings."""

    model_config = SettingsConfigDict(
        env_file=str(ENV_FILE),
        env_file_encoding="utf-8",
        case_sensitive=False,
        # Unknown env vars (PATH, HOSTNAME, ...) must not break startup.
        extra="ignore",
    )

    # ------------------------------------------------------------------ app ---
    app_name: str = "Browser Intelligence RAG"
    app_version: str = "1.0.0"
    environment: Environment = "development"
    log_level: LogLevel = "INFO"
    #: Emit one JSON object per log line (good for docker logs / log shippers).
    log_json: bool = True
    #: Append JSON-lines application logs to this file. Empty disables file logging.
    log_file: str = "logs/app.log"
    # Include ``GET /docs`` + OpenAPI schema. Turn off in exposed deployments.
    enable_api_docs: bool = True
    #: Directory served by the Docs dock (``GET /api/docs``). Empty = the repo root
    #: (where README/STARTUP/tracker/future/SECURITY live). Override with an
    #: absolute path inside the container image, e.g. ``/app/docs``.
    docs_dir: str = ""
    #: Adaptive RAG: let the model decide per question whether to retrieve from the
    #: saved pages, answer directly from its own knowledge, or ask for
    #: clarification. Off = always retrieve (the old behaviour).
    enable_adaptive_routing: bool = True

    # ------------------------------------------------------------- database ---
    postgres_user: str = "postgres"
    postgres_password: str = "postgres"
    postgres_host: str = "localhost"
    postgres_port: int = 5436
    postgres_db: str = "browser_intelligence"
    #: Full SQLAlchemy URL. Wins over the POSTGRES_* parts when set.
    database_url: str | None = None
    db_pool_size: int = 5
    db_max_overflow: int = 10
    db_pool_recycle_seconds: int = 1800
    #: Create extension/tables/indexes on startup (idempotent). Disable only if
    #: you manage schema with an external migration tool.
    auto_init_schema: bool = True

    # ------------------------------------------------------------- providers ---
    #: Chat ("LLM") provider, chosen INDEPENDENTLY of embeddings:
    #:   ``gemini``  - hosted, needs GOOGLE_API_KEY
    #:   ``ollama``  - local models served by an Ollama daemon (no data leaves the box)
    #:   ``offline`` - extractive, keyless: answers are assembled from retrieved chunks
    #:   ``""``      - auto: gemini when a key exists, otherwise offline
    #: The four interesting combinations (hosted/hosted, local/local, and the two
    #: cross ones) are all legal: e.g. LLM=ollama + EMBEDDING=gemini is a common
    #: "keep generation private but pay for good vectors" setup, and the reverse
    #: ("Gemini answers, free local embeddings") works too.
    llm_provider: str = ""
    #: Embedding provider: ``gemini`` | ``ollama`` | ``local`` (hashed bag of words,
    #: for tests/demos without a key) | ``""`` = auto (gemini when a key exists).
    #: Switching this changes the vector space, so existing documents must be
    #: re-indexed; ``GET /api/providers`` reports whether that is pending.
    embedding_provider: str = ""

    # ---------------------------------------------------------------- Ollama ---
    #: Ollama daemon used by the *chat* arm (and by embeddings unless
    #: ``ollama_embedding_base_url`` is set). Both http and https URLs work.
    ollama_base_url: str = "http://127.0.0.1:11434"
    #: Second daemon for embeddings, e.g. a GPU box serving ``nomic-embed-text``
    #: while chat runs on the laptop. Empty = reuse ``ollama_base_url``.
    ollama_embedding_base_url: str = ""
    #: Chat model name as installed (``ollama list``), e.g. ``llama3.1:8b``.
    #: This is the *current* choice; `ollama_llm_models` below is the list the
    #: UI offers. Any installed name works even if it is not in that list.
    ollama_llm_model: str = "llama3.1:8b"
    #: Chat models offered in Settings for this arm (comma-separated in the env).
    #: The first entry is the default used when the stored choice is missing.
    ollama_llm_models: Annotated[list[str], NoDecode] = ["llama3.2:1b", "llama3.1:8b", "qwen2.5:7b"]
    #: Cheaper model for background chores (query condensation, titles, follow-ups).
    #: Empty = reuse ``ollama_llm_model``.
    ollama_fast_model: str = ""
    #: Embedding model, e.g. ``nomic-embed-text`` (768d), ``mxbai-embed-large`` (1024d),
    #: ``snowflake-arctic-embed2`` (up to 4096d, matryoshka).
    ollama_embedding_model: str = "nomic-embed-text"
    #: Embedding models offered in Settings for this arm. Widths differ per model
    #: (see the constants below), so choosing a different width forces a re-index -
    #: the UI says so instead of silently breaking the vector column.
    ollama_embedding_models: Annotated[list[str], NoDecode] = [
        "bge-m3",
        "nomic-embed-text",
        "snowflake-arctic-embed-m-v2.0",
        "mxbai-embed-large",
        "all-minilm",
    ]
    #: Context window given to Ollama, on every request. The server default is small
    #: (documented as 2048, 4096 in recent builds) and it truncates by dropping the
    #: OLDEST prompt tokens - silently, and in a RAG request that is the start of the
    #: retrieved context. A per-request ``num_ctx`` also wins over the daemon's
    #: ``OLLAMA_CONTEXT_LENGTH`` and a model's Modelfile ``PARAMETER num_ctx``, so the
    #: behaviour cannot change underneath the app. Size it for CONTEXT_TOKEN_BUDGET
    #: plus the answer.
    ollama_num_ctx: int = 16384
    #: How long Ollama keeps the model loaded after a request ("10s", "5m", "1h",
    #: "0" = unload immediately). Loading an 8B model cold costs 10-30s, so the
    #: default keeps it warm while a chat session is active.
    ollama_keep_alive: str = "30m"
    #: Seconds for a whole Ollama round trip (streaming included). Local 8B models on
    #: CPU can need minutes for a long answer, hence the generous default.
    ollama_timeout_seconds: int = 300
    #: Task prefixes for models that document them (nomic-embed-text expects
    #: ``search_document:`` / ``search_query:``; mxbai and most others expect none).
    #: ``auto`` applies them only to models whose name matches; ``none`` disables.
    ollama_embedding_prefixes: str = "auto"
    #: Request a specific output size from matryoshka models (Ollama's ``dimensions``
    #: option). ``None`` = whatever the model natively emits, which must equal
    #: ``embedding_dimension`` or writes fail - and we say so explicitly instead of
    #: letting pgvector raise "vector size mismatch".
    ollama_embedding_dimensions: int | None = None

    # ----------------------------------------------------- Gemini / Google ---
    google_api_key: str = ""
    #: Chat model used for answers and query rewriting.
    #: This is the *current* choice; `gemini_llm_models` below is the list the
    #: UI offers. Any model name the API accepts works even if unlisted.
    gemini_llm_model: str = "gemini-3.5-flash-lite"
    #: Chat models offered in Settings for this arm (comma-separated in the env).
    #: 3.1 Flash-Lite is the fallback when 3.5 Flash-Lite is capacity-limited (503).
    gemini_llm_models: Annotated[list[str], NoDecode] = [
        "gemini-3.1-flash-lite",
        "gemini-3.5-flash-lite",
        "gemini-2.5-flash",
        "gemini-2.5-pro",
    ]
    #: Embedding models offered in Settings for this arm. Widths differ per model,
    #: so choosing a different width forces a re-index (the UI says so).
    gemini_embedding_models: Annotated[list[str], NoDecode] = ["gemini-embedding-001", "text-embedding-004"]
    # ------------------------------------------------- NVIDIA / OpenAI-compatible ---
    #: NVIDIA NIM cloud chat arm (OpenAI-compatible endpoint). Free-tier keys
    #: come from build.nvidia.com; each model has its own rate limits.
    nvidia_api_key: str = ""
    nvidia_base_url: str = "https://integrate.api.nvidia.com/v1"
    #: Default NIM chat model. The catalog normally lists whatever the key can
    #: actually call (live /models fetch); this is the fallback + initial pick.
    nvidia_model: str = "minimaxai/minimax-m3.1-flash"
    nvidia_chat_models: Annotated[list[str], NoDecode] = [
        "google/gemma-3-4b-it",
        "google/gemma-3-12b-it",
        "minimaxai/minimax-m3.1-flash",
        "moonshotai/kimi-k3.1-pro",
        "nvidia/nemotron-3.5-lightning-30b-a3b",
    ]
    #: Generic OpenAI-compatible chat arm (OpenAI itself, Groq, OpenRouter,
    #: LM Studio, …) — same client, your choice of base URL.
    openai_api_key: str = ""
    openai_base_url: str = "https://api.openai.com/v1"
    openai_model: str = "gpt-4o-mini"
    openai_chat_models: Annotated[list[str], NoDecode] = ["gpt-4o-mini", "gpt-4o"]
    #: Cheaper/faster model used for background steps (query condensation,
    #: titles, follow-up suggestions). Use an alias like ``gemini-flash-lite-latest``
    #: to avoid retired point releases; set to "" to reuse ``gemini_llm_model``.
    gemini_fast_model: str = "gemini-3.5-flash-lite"
    llm_temperature: float = 0.2
    llm_max_tokens: int = 2048
    llm_top_p: float = 0.95
    #: Seconds to wait for a whole LLM response before erroring out.
    llm_timeout_seconds: int = 120
    #: Gemini "thinking" control for the answering model, sent as
    #: ``thinking_config={"thinking_budget": N}``. Default None = do not send, so
    #: every model uses its own documented default.
    #:
    #: Verified behaviour (2026-09): ``gemini-2.5-flash`` accepts
    #: ``thinking_budget: 0`` (big latency win on simple questions) while
    #: ``gemini-*-flash-lite`` rejects 0 and prefers ``thinking_level: low`` -
    #: which is why this is opt-in per deployment rather than a global default.
    #: Set it only after ``GET /api/health`` still reports llm.ok=true.
    llm_thinking_budget: int | None = None
    #: Same knob for background calls (query rewrite, titles, follow-ups).
    fast_thinking_budget: int | None = None
    llm_max_retries: int = 2

    # ------------------------------------------------------------ embedding ---
    embedding_api_key: str = ""
    embedding_model: str = "gemini-embedding-001"
    #: ``gemini-embedding-001`` can be truncated (MRL). 768 keeps the existing
    #: index size and is empirically close to 3072-dim for short passages.
    embedding_dimension: int = 768
    embedding_batch_size: int = 96  # Gemini accepts <=100 texts per call
    embedding_max_retries: int = 4
    #: Minimum spacing between two embedding calls (per-process rate limiting).
    embedding_min_delay_seconds: float = 0.35
    embedding_max_concurrency: int = 2

    # ------------------------------------------------------------ chunking ---
    #: Chunks are sized in *words* (as in the original spec) and converted to
    #: characters internally using the average English word length.
    chunk_size_words: int = 400
    chunk_overlap_words: int = 80
    #: Hard cap on characters per chunk; guards against pathological pages.
    chunk_max_chars: int = 12000
    #: Chunks shorter than this are merged into their neighbour (noise removal).
    chunk_min_words: int = 25

    # ----------------------------------------------------------- retrieval ---
    #: Chunks handed to the model (after fusion + rerank + diversity filter).
    top_k_results: int = 6
    #: Candidates pulled from *each* arm of the hybrid search before fusion.
    retrieval_candidate_k: int = 25
    #: Reciprocal Rank Fusion constant; 60 is the published default.
    rrf_k: int = 60
    #: Discard hits below this cosine similarity (0 disables the filter).
    min_similarity: float = 0.20
    #: Max chunks taken from one document, so a single long page cannot monopolise context.
    max_chunks_per_document: int = 2
    enable_hybrid_search: bool = True
    #: LLM listwise reranking: better ordering, +1 model call of latency.
    enable_reranking: bool = False
    #: Optional local cross-encoder reranker model path (repo-root relative or absolute).
    #: When set, this takes priority over LLM reranking. Point it at a folder containing
    #: a HuggingFace-format cross-encoder (config.json + model weights + tokenizer).
    #: This is the *current* choice; `reranker_models` below is the list the UI offers.
    reranker_model_path: str = ""
    #: Device for the local cross-encoder: "auto" (CUDA when a CUDA-enabled torch
    #: build is installed, otherwise CPU), "cuda", or "cpu". The default CPU torch
    #: wheel cannot use the GPU; installing a CUDA torch build makes "auto" pick it up.
    reranker_device: str = "auto"
    #: Cross-encoder rerankers offered in Settings (repo-root relative or absolute
    #: paths, comma-separated in the env). An empty entry means "no reranker".
    reranker_models: Annotated[list[str], NoDecode] = ["reranker_models/ms-marco-MiniLM-L12-v2", ""]
    #: Cross-encoder rerank batch: how many (query, passage) pairs are scored per
    #: CrossEncoder.predict call. Sized for the ms-marco cross-encoder; the reranker
    #: model dictates this, so it is a first-class setting rather than a magic number.
    rerank_cross_encoder_batch: int = 16
    #: LLM listwise rerank: how many candidates are packed into the single ranking
    #: prompt (kept small so the prompt fits comfortably and the call stays cheap).
    rerank_llm_candidates: int = 16
    # --- speech-to-text (chat mic) ---
    #: Transcription provider for the composer mic. ``groq`` (hosts Whisper
    #: ``whisper-large-v3`` behind an OpenAI-compatible endpoint) | ``none``
    #: (disabled). Independent of the chat/embedding arms.
    transcribe_provider: str = "none"
    #: Groq API key - lives only in ``.env``; never returned by any endpoint.
    groq_api_key: str = ""
    groq_transcribe_model: str = "whisper-large-v3"
    groq_base_url: str = "https://api.groq.com/openai/v1"
    #: Largest audio upload the mic endpoint accepts (bytes); ~20 MB is ~20 min.
    transcribe_max_bytes: int = 20_000_000
    #: Optional ISO-639-1 language hint for Whisper ("", "en", "ur", ...); "" = auto.
    transcribe_language: str = ""
    #: Rewrite follow-up questions into standalone queries using chat history.
    enable_query_rewrite: bool = True
    #: HyDE query expansion (U-RAG-04): embed a hypothetical answer passage
    #: instead of the raw question. Opt-in; can drift on precise questions.
    query_expansion_enabled: bool = False
    #: Context token budget for the prompt (chars are estimated as 4 chars/token).
    context_token_budget: int = 12000

    # ---------------------------------------------------------- ingestion ---
    #: Accept inline HTML from the extension up to this many characters.
    max_html_chars: int = 2_000_000
    #: Server-side ``/api/ingest/url`` fetch limits.
    url_fetch_timeout_seconds: int = 25
    url_fetch_max_bytes: int = 8_000_000
    #: Allow fetching private/loopback URLs. Keep False unless you need it.
    allow_private_urls: bool = False
    #: Headless-render JS-heavy pages (U-ING-02) when the static fetch returns
    #: an app shell with almost no text. Needs Playwright + Chromium installed
    #: (`pip install playwright && playwright install chromium`); without it the
    #: fetch fails with install instructions instead of indexing an empty shell.
    ingest_render_js: bool = False
    ingest_render_timeout_seconds: int = 30
    #: Fail a document if fewer than this many chunks were embedded.
    min_embedded_ratio: float = 0.6

    # -------------------------------------------------------------- server ---
    backend_host: str = "127.0.0.1"
    backend_port: int = 8003
    #: Explicit "local-only" posture for a deployment whose process binds a
    #: non-loopback address *inside* a container while the host publishes only
    #: loopback (the Docker stack: api binds 0.0.0.0, web is 127.0.0.1:3002).
    #: ``None`` = infer from ``backend_host``; ``true`` silences the false
    #: "network-exposed" warning/badge for such a stack.
    local_only_override: bool | None = None
    cors_origins: str = "http://localhost:5175,http://localhost:5176,http://localhost:4173,http://localhost:3002"
    #: Hosts the API will answer for (DNS-rebinding / Host-header guard for local-only use).
    #: Includes the Docker service name ``api`` so the Vite dev proxy (which rewrites
    #: Host to the target container) works in development without weakening security.
    allowed_hosts: str = "localhost,127.0.0.1,api"
    #: The extension ships without a fixed origin, so allow all chrome-extension pages.
    cors_allow_chrome_extensions: bool = True
    #: Optional app-lock passphrase (U-SEC-13). Empty = unlocked. When set, the
    #: API requires the unlock token (POST /api/auth/unlock) on every request
    #: except health/unlock itself. Local shared-laptop lock screen, not auth.
    app_lock_passphrase: str = ""
    #: Terminal ingestion jobs older than this are pruned at startup (U-DATA-07).
    job_retention_days: int = 90
    #: Central request body / upload cap (U-SEC-07). Requests whose Content-Length
    #: exceeds this are rejected with 413 before reaching a handler; complements the
    #: per-field MAX_HTML_CHARS and the transcribe endpoint's own limit.
    max_upload_mb: int = 50
    #: Emit hardening response headers (U-SEC-04): CSP, nosniff, X-Frame-Options,
    #: Referrer-Policy, Permissions-Policy. API responses only; the dev Swagger
    #: docs keep a CSP that still lets Swagger's own scripts/styles load.
    security_headers_enabled: bool = True
    #: Emit an SSE comment every N seconds so proxies do not close idle streams.
    sse_heartbeat_seconds: int = 15

    # -------------------------------------------------------------- tuning ---
    @field_validator(
        "ollama_llm_models",
        "ollama_embedding_models",
        "gemini_llm_models",
        "gemini_embedding_models",
        "reranker_models",
        mode="before",
    )
    @classmethod
    def _csv_to_list(cls, v: object) -> object:
        # These lists double as "what the UI offers", so they are meant to be
        # edited by hand in .env. pydantic-settings would otherwise JSON-decode
        # a list field before we see it; ``NoDecode`` on the annotation hands us
        # the raw string, so a comma-separated value keeps the env file readable.
        # ``""`` becomes an empty list (nothing offered).
        if v is None:
            return None
        if isinstance(v, str):
            return [item.strip() for item in v.split(",") if item.strip()]
        return v

    @field_validator(
        "ollama_embedding_dimensions",
        "llm_thinking_budget",
        "fast_thinking_budget",
        "database_url",
        mode="before",
    )
    @classmethod
    def _blank_means_unset(cls, v: object) -> object:
        # .env files cannot express "None": ``OLLAMA_EMBEDDING_DIMENSIONS=`` (the
        # documented default - "use the model's native width") arrives as an empty
        # string, which pydantic would reject for ``int | None`` and refuse to boot.
        # Treat blank/whitespace as unset for every optional field.
        if isinstance(v, str) and not v.strip():
            return None
        return v

    @field_validator("llm_provider", "embedding_provider", "ollama_embedding_prefixes")
    @classmethod
    def _normalise_choice(cls, v: str) -> str:
        return (v or "").strip().lower()

    @field_validator("llm_provider")
    @classmethod
    def _known_llm_provider(cls, v: str) -> str:
        # Reject at import time: a typo here would otherwise surface as a confusing
        # "connection refused" or a silently offline answer during a request.
        if v not in {
            "",
            "auto",
            "gemini",
            "google",
            "nvidia",
            "openai",
            "ollama",
            "offline",
            "local",
            "mock",
            "echo",
            "off",
            "none",
        }:
            raise ValueError(
                "llm_provider must be one of: gemini, nvidia, openai, ollama, offline (or empty for auto)"
            )
        return v

    @field_validator("embedding_provider")
    @classmethod
    def _known_embedding_provider(cls, v: str) -> str:
        if v not in {"", "auto", "gemini", "google", "ollama", "local", "hash", "hashed", "offline"}:
            raise ValueError("embedding_provider must be one of: gemini, ollama, local (or empty for auto)")
        return v

    @field_validator("ollama_base_url", "ollama_embedding_base_url")
    @classmethod
    def _normalise_base_url(cls, v: str) -> str:
        # The Ollama client rejects a trailing slash and any path component.
        return (v or "").strip().rstrip("/")

    @field_validator("ollama_num_ctx")
    @classmethod
    def _sane_num_ctx(cls, v: int) -> int:
        if v < 1024:
            raise ValueError("ollama_num_ctx must be at least 1024 (the retrieved context alone is larger)")
        return v

    @field_validator("postgres_port", "backend_port", "embedding_dimension")
    @classmethod
    def _positive(cls, v: int) -> int:
        if v <= 0:
            raise ValueError("must be a positive integer")
        return v

    @field_validator("llm_temperature", "llm_top_p", "min_similarity", "min_embedded_ratio")
    @classmethod
    def _bounded(cls, v: float) -> float:
        if not 0.0 <= v <= 1.0:
            raise ValueError("must be within [0, 1]")
        return v

    @field_validator("cors_origins")
    @classmethod
    def _strip_origins(cls, v: str) -> str:
        # Tolerate both "a,b" and "a, b" plus stray quotes from .env files.
        parts = [p.strip().strip("'\"") for p in v.split(",")]
        return ",".join(p for p in parts if p)

    @model_validator(mode="after")
    def _fill_derived(self) -> Settings:
        if not self.embedding_api_key:
            # One key is enough for most local setups.
            self.embedding_api_key = self.google_api_key
        if not self.database_url:
            self.database_url = (
                f"postgresql+psycopg://{self.postgres_user}:{self.postgres_password}"
                f"@{self.postgres_host}:{self.postgres_port}/{self.postgres_db}"
            )
        return self

    # -------------------------------------------------------- derived data ---
    @computed_field  # type: ignore[prop-decorator]
    @property
    def cors_origins_list(self) -> list[str]:
        return [o for o in self.cors_origins.split(",") if o]

    @computed_field  # type: ignore[prop-decorator]
    @property
    def allowed_hosts_list(self) -> list[str]:
        return [h.strip() for h in self.allowed_hosts.split(",") if h.strip()]

    @property
    def max_upload_bytes(self) -> int:
        """Central request-body / upload cap in bytes (U-SEC-07)."""
        return self.max_upload_mb * 1_000_000

    @property
    def postgres_password_is_weak(self) -> bool:
        """True for unset/default/short DB passwords (U-SEC-11 startup warning)."""
        value = self.postgres_password or ""
        return value in {"", "postgres", "password"} or len(value) < 12

    @property
    def local_only(self) -> bool:
        """True when the app is reachable from this machine only (F-SAFE-01).

        Honours an explicit ``LOCAL_ONLY_OVERRIDE`` first: a containerised API
        must bind ``0.0.0.0`` so a sibling proxy can reach it, while the host
        still publishes only loopback — inferring exposure from the bind address
        alone would raise a false "network-exposed" warning there.
        """
        if self.local_only_override is not None:
            return self.local_only_override
        return is_loopback_host(self.backend_host)

    def env_security_findings(self) -> list[dict[str, str]]:
        """Secrets sanity findings for the .env in use (F-SAFE-05).

        Returns problems only (``severity`` error|warn), each with a concrete
        fix. Evaluated live so the Settings UI can re-run it on demand; the
        startup path logs the same findings (see ``main.py``).
        """
        findings: list[dict[str, str]] = []

        def add(fid: str, severity: str, title: str, detail: str, fix: str) -> None:
            findings.append({"id": fid, "severity": severity, "title": title, "detail": detail, "fix": fix})

        import os

        env_values = _parse_env_file(ENV_FILE)
        # Docker injects the .env contents as environment variables (compose
        # `env_file:`), so there is no .env *file* inside the image even though
        # every setting is supplied. Only report "missing" when nothing
        # configured the app at all; otherwise it is a misleading false positive.
        env_supplied = any(
            key in os.environ
            for key in (
                "POSTGRES_PASSWORD",
                "POSTGRES_USER",
                "LLM_PROVIDER",
                "EMBEDDING_PROVIDER",
                "GOOGLE_API_KEY",
                "NVIDIA_API_KEY",
            )
        )
        if ENV_FILE.exists():
            # World/group-readable .env (POSIX only; Windows ACLs aren't mode bits).
            if os.name == "posix":
                mode = ENV_FILE.stat().st_mode
                if mode & 0o044:  # group/other read
                    add(
                        "env_world_readable",
                        "warn",
                        ".env is readable by other users",
                        f"{ENV_FILE} has group/world-readable permissions ({oct(mode & 0o777)}).",
                        "Run: chmod 600 .env",
                    )
        elif not env_supplied:
            add(
                "env_missing",
                "warn",
                "No .env file found",
                "Running entirely on built-in defaults, including the well-known database password.",
                "Copy .env.example to .env and set your own secrets, then restart.",
            )

        if (self.postgres_password or "") in {"", "postgres", "password"}:
            add(
                "postgres_password_default",
                "error",
                "Database password is the well-known default",
                "POSTGRES_PASSWORD is unset or set to a public default anyone can guess.",
                "Set a random 12+ character POSTGRES_PASSWORD in .env (rotate with ALTER USER on the live DB).",
            )
        elif self.postgres_password_is_weak:
            add(
                "postgres_password_short",
                "warn",
                "Database password is short",
                "POSTGRES_PASSWORD is under 12 characters.",
                "Lengthen POSTGRES_PASSWORD to 12+ random characters in .env.",
            )

        example_values = _parse_env_file(REPO_ROOT / ".env.example")
        secret_keys = [
            key
            for key, value in env_values.items()
            if value
            and (
                "PASSWORD" in key.upper()
                or "SECRET" in key.upper()
                or "API_KEY" in key.upper()
                or key.upper().endswith("_TOKEN")
            )
            and example_values.get(key) == value
            and value not in {"", "changeme"}
        ]
        if secret_keys:
            add(
                "example_secret_values",
                "warn",
                "Secrets still carry the .env.example values",
                f"{', '.join(sorted(secret_keys))} still hold the placeholder values shipped in .env.example.",
                "Replace those values in .env with your own secrets.",
            )

        if not self.local_only:
            add(
                "backend_host_exposed",
                "error",
                "API binds beyond loopback",
                f"BACKEND_HOST={self.backend_host} makes the API and corpus reachable from your network.",
                "Set BACKEND_HOST=127.0.0.1 in .env unless you deliberately expose this app.",
            )

        if "*" in self.cors_origins_list:
            add(
                "cors_wildcard",
                "warn",
                "CORS allows any origin",
                "CORS_ORIGINS contains '*': any website can call this API from your browser.",
                "Restrict CORS_ORIGINS to your frontend origins, e.g. http://localhost:5175.",
            )

        if self.environment == "production" and self.enable_api_docs and not self.local_only:
            add(
                "api_docs_in_production",
                "warn",
                "API docs exposed in production",
                "ENABLE_API_DOCS is on while ENVIRONMENT=production: /docs publishes the full API schema.",
                "Set ENABLE_API_DOCS=false, or keep ENVIRONMENT=development for local-only use.",
            )

        return findings

    @computed_field  # type: ignore[prop-decorator]
    @property
    def chunk_size_chars(self) -> int:
        """LangChain splitters work on characters; translate the word budget."""
        return min(self.chunk_size_words * 6, self.chunk_max_chars)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def chunk_overlap_chars(self) -> int:
        return self.chunk_overlap_words * 6

    @property
    def is_production(self) -> bool:
        return self.environment == "production"

    @computed_field  # type: ignore[prop-decorator]
    @property
    def docs_path(self) -> str:
        """Resolved directory the Docs dock reads Markdown from (repo root by default)."""
        return self.docs_dir or str(REPO_ROOT)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def ollama_embedding_url(self) -> str:
        """Base URL the embedding arm talks to (falls back to the chat daemon)."""
        return self.ollama_embedding_base_url or self.ollama_base_url

    def resolved_llm_provider(self) -> str:
        """``gemini`` | ``nvidia`` | ``openai`` | ``ollama`` | ``offline`` after the auto rule."""
        explicit = self.llm_provider
        if explicit in {"gemini", "google"}:
            return "gemini"
        if explicit == "nvidia":
            return "nvidia"
        if explicit == "openai":
            return "openai"
        if explicit == "ollama":
            return "ollama"
        # 'local'/'mock'/'echo' are historic aliases for the keyless arm; 'off'/'none'
        # are accepted so a stray value behaves like the documented offline mode.
        if explicit in {"offline", "local", "mock", "echo", "off", "none"}:
            return "offline"
        # auto: first keyed cloud arm wins (Gemini's existing behaviour is preserved),
        # then NVIDIA, then generic OpenAI-compatible, else offline.
        if self.google_api_key:
            return "gemini"
        if self.nvidia_api_key:
            return "nvidia"
        if self.openai_api_key:
            return "openai"
        return "offline"

    def resolved_embedding_provider(self) -> str:
        """``gemini`` | ``ollama`` | ``local`` after applying the auto rule."""
        explicit = self.embedding_provider
        if explicit in {"gemini", "google"}:
            return "gemini"
        if explicit == "ollama":
            return "ollama"
        if explicit in {"local", "hash", "hashed", "offline"}:
            return "local"
        return "gemini" if (self.embedding_api_key or self.google_api_key) else "local"

    @computed_field  # type: ignore[prop-decorator]
    @property
    def vector_space(self) -> str:
        """
        Identity of the current embedding space, recorded on every ingest job.

        Two vectors are only comparable when this label matches: switching provider
        OR model OR dimension changes the space, which is exactly what a re-index
        has to fix. Persisting the label (rather than trusting the live settings)
        is what lets the API tell you "3 documents were embedded with a different
        model" instead of returning silently bad retrieval scores.
        """
        resolved = self.resolved_embedding_provider()
        if resolved == "gemini":
            return f"gemini:{self.embedding_model}@{self.embedding_dimension}d"
        if resolved == "ollama":
            # The dimension in the label is the size of the vectors actually stored,
            # i.e. the truncation request when there is one. Built in exactly one
            # place (this function) and mirrored by OllamaEmbeddingsProvider.name via
            # this same rule, because the stale-corpus check compares the two strings.
            model = self.ollama_embedding_model
            size = self.ollama_embedding_dimensions or self.embedding_dimension
            prefixes = self.ollama_embedding_prefixes_for(model)
            return f"ollama:{model}@{size}d{'#pfx' if prefixes else ''}"
        return f"local:hashed-{self.embedding_dimension}d"

    def ollama_embedding_prefixes_for(self, model: str | None = None) -> tuple[str, str] | None:
        """``(document_prefix, query_prefix)`` or None when the model wants none."""
        if self.ollama_embedding_prefixes == "none":
            return None
        name = (model or self.ollama_embedding_model).lower()
        # Only models that were *trained* with these instructions get them; adding
        # a prefix a model has never seen measurably hurts retrieval.
        # nomic-embed-text is documented as "search_document: ..." / "search_query: ...".
        # mxbai-embed-large, snowflake-arctic-embed and sentence-transformer ports are
        # not, so they get no prefix (a wrong prefix costs real recall).
        if "nomic-embed" in name:
            return ("search_document: ", "search_query: ")
        return None

    def masked(self) -> dict[str, object]:
        """Settings dict safe to log or expose via ``/api/config`` (no secrets)."""
        data = self.model_dump()
        for key in (
            "google_api_key",
            "embedding_api_key",
            "nvidia_api_key",
            "openai_api_key",
            "groq_api_key",
            "postgres_password",
            "database_url",
        ):
            value = data.get(key)
            data[key] = "***set***" if value else "***unset***"
        return data

    def require_llm_key(self) -> str:
        """Return the Gemini API key or raise a clear, actionable error."""
        if not self.google_api_key:
            raise RuntimeError(
                "GOOGLE_API_KEY is not set. Copy .env.example to .env and add your "
                "Gemini API key (https://aistudio.google.com/apikey)."
            )
        return self.google_api_key


@functools.lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Cached settings accessor (parse the .env once, reuse everywhere)."""
    return Settings()


settings = get_settings()


LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def is_loopback_host(host: str | None) -> bool:
    """True when a bind host keeps the API on this machine only (F-SAFE-01)."""
    return (host or "").strip().lower() in LOOPBACK_HOSTS


def _parse_env_file(path: Path) -> dict[str, str]:
    """Minimal KEY=VALUE parser for the repo .env/.env.example (no interpolation)."""
    values: dict[str, str] = {}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return values
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, _, value = stripped.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key:
            values[key.upper()] = value
    return values
