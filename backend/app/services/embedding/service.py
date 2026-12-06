"""
Embeddings: one provider interface, three interchangeable implementations.

* :class:`GeminiEmbeddings` - hosted path (``EMBEDDING_PROVIDER=gemini``). Wraps
  LangChain's ``GoogleGenerativeAIEmbeddings`` (batches natively, <=100 texts/call)
  and adds what the integration does not give us: process-wide rate limiting,
  Retry-After aware retries, dimension validation, an LRU+TTL cache for query
  vectors and per-call ``task_type`` selection.

* :class:`OllamaEmbeddingsProvider` - local path
  (``EMBEDDING_PROVIDER=ollama``). Real semantic vectors from a local model, no key,
  no egress, plus the local-server specifics that matter: small batches, task
  prefixes only for models trained with them, and matryoshka truncation so a
  768-dim column can be satisfied by a bigger model.

* :class:`LocalHashEmbeddings` - fallback (``EMBEDDING_PROVIDER=local``, the default
  when no key exists). A hashed bag-of-words projected to ``EMBEDDING_DIMENSION``:
  *not* semantic, but deterministic and dependency-free, so the whole stack
  (index -> hybrid search -> rerank -> citations) can be run, demoed and CI-tested
  with nothing installed.

All three return plain ``list[list[float]]`` and are interchangeable everywhere:
the retriever, the chunker and the API do not know which one is active. Which arm
is chosen for *embeddings* is a separate decision from the chat arm
(``app/services/providers/llm.py``), so a deployment can mix them freely - that is
what keeps "cheap good vectors" and "private generation" from being mutually
exclusive.
"""

from __future__ import annotations

import asyncio
import hashlib
import itertools
import math
import re
import threading
import time
from collections import Counter
from collections.abc import Iterable, Sequence
from typing import Any, Protocol, runtime_checkable

from cachetools import TTLCache
from langchain_core.embeddings import Embeddings

from app.core.config import settings
from app.core.exceptions import ConfigurationError
from app.core.logging import get_logger, log_data
from app.core.retry import await_with_retry
from app.utils.text import normalize_whitespace

logger = get_logger(__name__)


@runtime_checkable
class EmbeddingProvider(Protocol):
    """The contract every provider satisfies."""

    dimension: int
    name: str
    #: How many texts this provider sends per underlying embed call for the model
    #: in use (Gemini caps near its API limit, Ollama caps small on purpose). The
    #: batch is therefore "per the embedding model we are using", and is exposed so
    #: it is observable rather than a hidden constant.
    batch_size: int

    async def embed_documents(
        self, texts: Sequence[str], *, titles: Sequence[str] | None = None
    ) -> list[list[float]]: ...

    async def embed_query(self, text: str) -> list[float]: ...

    async def healthcheck(self) -> dict[str, object]: ...


# --------------------------------------------------------------------------- #
# Gemini
# --------------------------------------------------------------------------- #


class GeminiEmbeddings(EmbeddingProvider):
    """
    LangChain ``GoogleGenerativeAIEmbeddings`` + operational hardening.

    Why wrap a LangChain object instead of calling REST ourselves: the integration
    already handles batching, request shapes and response parsing, and using it
    keeps us on a stable, versioned API. What it does *not* do is coordinate rate
    limits across concurrent batches, honour ``Retry-After``, or verify that the
    vector we got back has the dimension our HNSW index requires - so we do that.
    """

    def __init__(self) -> None:
        api_key = settings.embedding_api_key or settings.google_api_key
        self._api_key = api_key
        if not api_key:
            raise ConfigurationError(
                "EMBEDDING_API_KEY (or GOOGLE_API_KEY) is required for EMBEDDING_PROVIDER=gemini. "
                "Create one at https://aistudio.google.com/apikey, or set EMBEDDING_PROVIDER=local "
                "to run offline without a key."
            )
        self.dimension = settings.embedding_dimension
        self.name = f"gemini:{settings.embedding_model}@{self.dimension}d"
        self._client = _build_langchain_embeddings(api_key)
        self._batch_size = max(1, min(settings.embedding_batch_size, 95))
        self._max_retries = settings.embedding_max_retries
        self._min_delay = max(0.0, settings.embedding_min_delay_seconds)
        self._semaphore = asyncio.Semaphore(max(1, settings.embedding_max_concurrency))
        self._throttle_lock = asyncio.Lock()
        self._next_allowed = 0.0
        self._bound_loop: asyncio.AbstractEventLoop | None = None
        # Query embeddings are the hot path for repeated questions; 15 min TTL
        # keeps memory flat without going stale in any meaningful way.
        self._query_cache: TTLCache = TTLCache(maxsize=2048, ttl=900)

    # ---------------------------------------------------------------- public
    @property
    def batch_size(self) -> int:
        """Texts per underlying embed call for the model in use (see Protocol)."""
        return self._batch_size

    async def embed_documents(
        self, texts: Sequence[str], *, titles: Sequence[str] | None = None
    ) -> list[list[float]]:
        """Embed a batch of documents, preserving input order."""
        if not texts:
            return []
        chunks = [list(texts[i : i + self._batch_size]) for i in range(0, len(texts), self._batch_size)]
        title_slices = (
            [list(titles[i : i + self._batch_size]) for i in range(0, len(texts), self._batch_size)]
            if titles
            else [None] * len(chunks)
        )

        results = await asyncio.gather(
            *(
                self._embed_batch(batch, title_slice, kind="document")
                for batch, title_slice in zip(chunks, title_slices, strict=True)
            )
        )
        vectors: list[list[float]] = []
        for vector in results:
            vectors.extend(vector)
        if len(vectors) != len(texts):
            raise ConfigurationError(
                f"Embedding provider returned {len(vectors)} vectors for {len(texts)} inputs"
            )
        return vectors

    async def embed_query(self, text: str) -> list[float]:
        """Embed a single query (cache hit -> no network, no quota)."""
        key = hashlib.sha256((text or "").encode("utf-8")).hexdigest()
        cached = self._query_cache.get(key)
        if cached is not None:
            return cached  # type: ignore[return-value]
        vectors = await self._embed_batch([text], None, kind="query")
        vector = vectors[0]
        self._query_cache[key] = vector
        return vector

    async def healthcheck(self) -> dict[str, object]:
        """Real round-trip used by ``/api/health`` and startup validation."""
        started = time.perf_counter()
        vector = await self.embed_query("healthcheck")
        return {
            "ok": True,
            "provider": "gemini",
            "model": settings.embedding_model,
            "dimension": len(vector),
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
        }

    # ------------------------------------------------------------- internals
    def _ensure_loop(self) -> None:
        """
        Rebind loop-scoped state when the running loop changed.

        This provider is a process-wide singleton, but an event loop is not: a CLI
        script uses ``asyncio.run``, a test uses TestClient's portal, a reloaded
        server gets a fresh loop. ``asyncio.Lock``/``Semaphore`` and the ``httpx``
        client inside the LangChain embeddings all attach to the *first* loop that
        uses them, so a second loop fails with "attached to a different loop" or
        "Event loop is closed" - a confusing error for what is really a lifetime
        mismatch. Rebuilding on loop change is cheap (one client per loop) and makes
        the singleton safe outside a single long-lived server loop.
        """
        loop = asyncio.get_running_loop()
        if self._bound_loop is loop:
            return
        self._bound_loop = loop
        self._semaphore = asyncio.Semaphore(max(1, settings.embedding_max_concurrency))
        self._throttle_lock = asyncio.Lock()
        self._client = _build_langchain_embeddings(self._api_key)

    async def _embed_batch(
        self, texts: Sequence[str], titles: Sequence[str] | None, *, kind: str
    ) -> list[list[float]]:
        self._ensure_loop()
        # One token-bucket for the whole process: Gemini's embedding quota is
        # per-project, so parallel batches must still be spaced out.
        async with self._semaphore:
            await self._wait_for_slot()
            task_type = "RETRIEVAL_QUERY" if kind == "query" else "RETRIEVAL_DOCUMENT"

            async def attempt() -> list[list[float]]:
                if kind == "query":
                    result = await self._client.aembed_query(  # type: ignore[attr-defined]
                        texts[0], task_type=task_type
                    )
                    return [result]
                kwargs: dict[str, object] = {"batch_size": len(texts), "task_type": task_type}
                if titles:
                    kwargs["titles"] = list(titles)
                return await self._client.aembed_documents(list(texts), **kwargs)  # type: ignore[arg-type]

            vectors = await await_with_retry(
                attempt, attempts=self._max_retries, what=f"gemini embedding {kind} batch"
            )
        validated = [self._validate(v, kind) for v in vectors]
        # L2 normalise so cosine distance in pgvector behaves for every provider,
        # including the local one (Gemini already returns unit vectors).
        return [_l2_normalize(v) for v in validated]

    def _validate(self, vector: list[float], kind: str) -> list[float]:
        if not vector:
            raise ConfigurationError(f"Embedding provider returned an empty vector for a {kind}")
        if len(vector) != self.dimension:
            raise ConfigurationError(
                f"Embedding dimension mismatch: model returned {len(vector)} floats but "
                f"EMBEDDING_DIMENSION={self.dimension} (and the pgvector column is {self.dimension}-dim). "
                "Set EMBEDDING_DIMENSION to the model's output size and re-create the index."
            )
        return [float(x) for x in vector]

    async def _wait_for_slot(self) -> None:
        if self._min_delay <= 0:
            return
        async with self._throttle_lock:
            now = time.monotonic()
            wait = self._next_allowed - now
            if wait > 0:
                await asyncio.sleep(wait)
            self._next_allowed = time.monotonic() + self._min_delay


def _build_langchain_embeddings(api_key: str) -> Embeddings:
    """Instantiate the LangChain Gemini embeddings object (import kept local)."""
    try:
        from langchain_google_genai import GoogleGenerativeAIEmbeddings
    except ImportError as exc:  # pragma: no cover - dependency problem
        raise ConfigurationError(
            "langchain-google-genai is not installed. Run: pip install -r backend/requirements.txt"
        ) from exc
    kwargs: dict[str, object] = {
        "google_api_key": api_key,
        "model": settings.embedding_model,
        # Explicit output size (Matryoshka truncation) -> keeps the pgvector
        # column stable and index/scan cost predictable.
        "output_dimensionality": settings.embedding_dimension,
    }
    return GoogleGenerativeAIEmbeddings(**kwargs)  # type: ignore[arg-type]


# --------------------------------------------------------------------------- #
# Local, offline provider
# --------------------------------------------------------------------------- #


class LocalHashEmbeddings(EmbeddingProvider):
    """
    Deterministic hashed bag-of-words embeddings. No network, no key.

    Each token is hashed into ``dimension`` buckets with a signed contribution and
    the vector is L2-normalised, so cosine similarity ranks documents by shared
    *vocabulary* (roughly a learned-free keyword match). It is deliberately not a
    semantic model: use ``EMBEDDING_PROVIDER=gemini`` for real retrieval. Its job
    is to make the entire pipeline runnable - schema, indexing, hybrid search,
    fusion, prompts, streaming, UI - without external dependencies.
    """

    _TOKEN_RE = re.compile(r"[a-z0-9]+(?:['\u2019\-][a-z0-9]+)*")

    def __init__(self) -> None:
        self.dimension = settings.embedding_dimension
        #: Must match ``Settings.vector_space`` for the stale-corpus check to agree.
        self.name = f"local:hashed-{self.dimension}d"

    @property
    def batch_size(self) -> int:
        # In-process hashing has no per-call cost, so use the configured batch.
        return max(1, settings.embedding_batch_size)

    async def embed_documents(
        self, texts: Sequence[str], *, titles: Sequence[str] | None = None
    ) -> list[list[float]]:
        return [
            self._vector(text, title)
            for text, title in zip(texts, titles or [None] * len(texts), strict=True)
        ]

    async def embed_query(self, text: str) -> list[float]:
        return self._vector(text, None)

    async def healthcheck(self) -> dict[str, object]:
        return {"provider": "local", "model": "hashed-bow", "dimension": self.dimension, "latency_ms": 0}

    def _vector(self, text: str, title: str | None) -> list[float]:
        return self._embed_sync(text, title)

    def _embed_sync(self, text: str, title: str | None = None) -> list[float]:
        """Hash tokens + bigrams into a fixed-width vector, L2-normalised."""
        vector = [0.0] * self.dimension
        blob = normalize_whitespace(text or "")
        if title:
            blob = f"{title} {title} {blob}"  # title signal, weighted x2
        tokens = self._TOKEN_RE.findall(blob.lower())
        if not tokens:
            vector[0] = 1.0
            return vector
        # Bigrams capture multi-word phrases ("vector database") that a unigram
        # bag misses entirely.
        grams = list(tokens) + [f"{a}_{b}" for a, b in itertools.pairwise(tokens)]
        counts = Counter(grams)
        for gram, freq in counts.items():
            digest = hashlib.blake2b(gram.encode("utf-8"), digest_size=8).digest()
            bucket = int.from_bytes(digest[:4], "little") % self.dimension
            sign = 1.0 if digest[4] % 2 else -1.0
            # Sublinear term frequency: a long page must not win on size alone.
            vector[bucket] += sign * (1.0 + math.log(freq))
        return _l2_normalize(vector)

    def embed_sync(self, text: str) -> list[float]:
        """Synchronous helper (used by scripts/tests)."""
        return self._embed_sync(text)


# --------------------------------------------------------------------------- #
# Ollama (local models)
# --------------------------------------------------------------------------- #


class OllamaEmbeddingsProvider(EmbeddingProvider):
    """
    Local embeddings through an Ollama daemon (``nomic-embed-text``, ``mxbai-*``,
    ``snowflake-arctic-embed2`` ...).

    Chosen when ``EMBEDDING_PROVIDER=ollama``, independently of the chat arm - so
    "private vectors, hosted generation" and "hosted vectors, local generation" are
    both one setting, not a fork.

    What this class adds over ``langchain_ollama.OllamaEmbeddings``:

    * **Batch sizing tuned for a local server.** Ollama embeds sequentially, so a
      single request of 96 long chunks is one long opaque stall; smaller batches keep
      ``/api/ingest/status`` progress honest and let ``keep_alive`` expire sensibly.
    * **Task prefixes for the models that require them.** ``nomic-embed-text`` is
      instruction-tuned with ``search_document:`` / ``search_query:``; feeding it a
      bare query measurably hurts recall, while adding them to a model that never
      saw them hurts too - so the decision is per model name, in config, not a guess.
    * **Dimension agreement with the pgvector column.** A model that emits 1024
      floats against a ``vector(768)`` column fails deep inside a bulk insert; we
      detect it on the first vector and explain the three ways out.
    * **Reachability-aware errors and a real healthcheck**, so a daemon that is not
      running says "start Ollama / pull the model" instead of a stack trace.
    """

    #: Local batches stay small on purpose (see the class docstring).
    MAX_BATCH = 32

    def __init__(self) -> None:
        from app.services.providers import ollama as ollama_support

        self._support = ollama_support
        self.base = ollama_support.base_url("embedding")
        self.model = ollama_support.embedding_model()
        #: Requested output size (matryoshka truncation) or None = the model's own.
        self.requested_dimensions = settings.ollama_embedding_dimensions
        #: The size the column is built for. A truncation request lets us match a
        #: 768-dim column with a model that natively emits more.
        self.dimension = self.requested_dimensions or settings.embedding_dimension
        self.name = f"ollama:{self.model}@{self.dimension}d"
        self._prefixes = settings.ollama_embedding_prefixes_for(self.model)
        if self._prefixes:
            self.name += "#pfx"
        self._batch_size = max(1, min(settings.embedding_batch_size, self.MAX_BATCH))
        self._max_retries = settings.embedding_max_retries
        self._semaphore = asyncio.Semaphore(max(1, settings.embedding_max_concurrency))
        # Priority lane for single-query embeds (chat/search): during a bulk
        # import the batch semaphore queue can hold hundreds of waiting tasks,
        # and a user's question queued behind ALL of them (observed: >240s
        # chat hang). Queries get their own 1-wide lane; Ollama serializes
        # server-side anyway, so a query arriving mid-batch waits one batch.
        self._query_semaphore = asyncio.Semaphore(1)
        self._bound_loop: asyncio.AbstractEventLoop | None = None
        self._client: Any = None
        # Same trick as the Gemini arm: query vectors are re-used across repeated
        # questions, and a local embed is cheap but not free.
        self._query_cache: TTLCache = TTLCache(maxsize=1024, ttl=900)
        logger.info(
            "ollama embeddings configured",
            extra=log_data(
                model=self.model,
                base_url=self.base,
                dimension=self.dimension,
                prefixes=bool(self._prefixes),
                batch_size=self._batch_size,
            ),
        )

    # ---------------------------------------------------------------- public
    @property
    def batch_size(self) -> int:
        """Texts per underlying embed call for the model in use (see Protocol)."""
        return self._batch_size

    async def embed_documents(
        self, texts: Sequence[str], *, titles: Sequence[str] | None = None
    ) -> list[list[float]]:
        """Embed documents in input order. ``titles`` is accepted and ignored."""
        if not texts:
            return []
        # The ingestion pipeline already prefixes each chunk with its document title
        # and heading path (see pipeline._with_heading), which is where a local model
        # gets its structural signal - Ollama has no separate title channel.
        doc_prefix = self._prefixes[0] if self._prefixes else ""
        inputs = [f"{doc_prefix}{text}" for text in texts] if doc_prefix else list(texts)
        batches = [
            (slice(start, start + self._batch_size), inputs[start : start + self._batch_size])
            for start in range(0, len(inputs), self._batch_size)
        ]
        results = await asyncio.gather(*(self._embed_batch(batch) for _, batch in batches))
        vectors: list[list[float]] = []
        for vector in results:
            vectors.extend(vector)
        if len(vectors) != len(texts):
            raise ConfigurationError(f"Ollama returned {len(vectors)} vectors for {len(texts)} inputs")
        return vectors

    async def embed_query(self, text: str) -> list[float]:
        """Embed a search query (cached; query-side task prefix when the model wants one)."""
        key = hashlib.sha256((text or "").encode("utf-8")).hexdigest()
        cached = self._query_cache.get(key)
        if cached is not None:
            return cached  # type: ignore[return-value]
        query_prefix = self._prefixes[1] if self._prefixes else ""
        vectors = await self._embed_batch(
            [f"{query_prefix}{text}" if query_prefix else text],
            semaphore=self._query_semaphore,
        )
        vector = vectors[0]
        self._query_cache[key] = vector
        return vector

    async def healthcheck(self) -> dict[str, object]:
        """
        Probe the daemon, then embed one string.

        Listing models first means a misconfigured ``OLLAMA_EMBED_MODEL`` is reported
        as "not pulled" (with the models that ARE installed) instead of a 500 from an
        embed call nobody can interpret.
        """
        started = time.perf_counter()
        probe = await self._support.probe(self.base)
        out: dict[str, object] = {
            "provider": "ollama",
            "model": self.model,
            "base_url": self.base,
            "dimension": self.dimension,
            "prefixes": bool(self._prefixes),
        }
        if not probe["reachable"]:
            return {**out, "ok": False, "error": probe["detail"], "detail": probe["detail"]}
        installed = self._support.model_is_installed(probe, self.model)
        if installed is False:
            return {
                **out,
                "ok": False,
                "installed_models": probe["models"],
                "error": f"model {self.model!r} is not installed on {self.base}",
                "detail": f"pull it with: ollama pull {self.model}",
            }
        # Deliberately NO live embed here: during a big import the daemon's
        # queue is the bottleneck, and a health probe that embeds one string
        # waits behind hundreds of real chunks (observed: 20s+ health stalls,
        # "backend down" flicker in the UI while everything was fine). Daemon
        # reachable + model installed is the readiness signal; embed failures
        # still surface loudly on the jobs themselves.
        out.update(
            {
                "ok": True,
                "ollama_version": probe.get("version"),
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
                "detail": f"{probe['detail']}; model installed",
            }
        )
        return out

    # ------------------------------------------------------------- internals
    def _ensure_loop(self) -> None:
        """
        Rebuild the client when the running loop changed.

        ``ollama.AsyncClient`` owns an ``httpx`` pool bound to the loop that first
        used it, and this provider is a process-wide singleton used by the server,
        by CLI scripts (``asyncio.run``) and by tests. Without the rebind the second
        loop dies with "Event loop is closed" - a lifetime bug that looks like a
        provider bug.
        """
        loop = asyncio.get_running_loop()
        if self._bound_loop is loop and self._client is not None:
            return
        if self._bound_loop is not None and self._bound_loop is not loop:
            # Semaphores are loop-bound once contended; recreate for the new loop.
            self._semaphore = asyncio.Semaphore(max(1, settings.embedding_max_concurrency))
            self._query_semaphore = asyncio.Semaphore(1)
        _, OllamaEmbeddings = self._support.load_langchain_ollama()
        kwargs: dict[str, Any] = {
            "model": self.model,
            "base_url": self.base,
            "client_kwargs": self._support.client_kwargs(),
            "async_client_kwargs": self._support.client_kwargs(),
        }
        if self.requested_dimensions:
            # Only sent when asked for: models without matryoshka training reject
            # the parameter outright.
            kwargs["dimensions"] = int(self.requested_dimensions)
        # Long chunks need a bigger window than the daemon's default, or it truncates
        # them silently and every long page is indexed from its first half only
        # (see ollama.embedding_num_ctx for why the number is not decorative).
        kwargs["num_ctx"] = self._support.embedding_num_ctx()
        # OllamaEmbeddings only accepts a nanosecond int here, unlike ChatOllama.
        keep_alive_ns = self._support.keep_alive_ns()
        if keep_alive_ns is not None:
            kwargs["keep_alive"] = keep_alive_ns
        self._client = OllamaEmbeddings(**kwargs)
        self._bound_loop = loop

    async def _embed_batch(self, texts: list[str], *, semaphore: asyncio.Semaphore | None = None) -> list[list[float]]:
        self._ensure_loop()
        async with semaphore or self._semaphore:

            async def attempt() -> list[list[float]]:
                return await self._client.aembed_documents(list(texts))

            try:
                vectors = await await_with_retry(
                    attempt, attempts=self._max_retries, what=f"ollama embedding batch ({len(texts)})"
                )
            except Exception as exc:
                # Rewrite only a connection-shaped failure. A daemon that answered
                # "no" (400 for a bad option, 404 for a model that was never pulled)
                # needs a different diagnosis, and hiding its status behind "start
                # Ollama" would send the operator to the wrong window. This runs after
                # the retries, so a blip during a model load is absorbed first.
                if _looks_unreachable(exc):
                    raise ConfigurationError(
                        f"{self._support.connection_instructions(self.base, self.model)} "
                        f"(last error: {_first_line(exc)})"
                    ) from exc
                raise
        return [self._validate(vector) for vector in vectors]

    def _validate(self, vector: list[float]) -> list[float]:
        if not vector:
            raise ConfigurationError(f"Ollama model {self.model!r} returned an empty vector")
        if len(vector) != self.dimension:
            raise ConfigurationError(
                f"Embedding dimension mismatch: model {self.model!r} returns {len(vector)} floats but the "
                f"pgvector column is {self.dimension}-dim. Three ways out, pick one: "
                f"(1) set EMBEDDING_DIMENSION={len(vector)} and re-index everything; "
                f"(2) if the model supports matryoshka truncation, set OLLAMA_EMBEDDING_DIMENSIONS={self.dimension}; "
                f"(3) use a model that emits {self.dimension}d (e.g. nomic-embed-text for 768)."
            )
        # Unit length keeps pgvector cosine semantics identical across providers.
        return _l2_normalize([float(x) for x in vector])


def _first_line(exc: BaseException) -> str:
    """The first line of an error message - provider bodies are long and unhelpful."""
    text = str(exc).strip()
    return text.splitlines()[0][:200] if text else type(exc).__name__


def _looks_unreachable(exc: BaseException) -> bool:
    """
    Is this error "the daemon is not there" rather than "the daemon said no"?

    Walk the cause chain, not just the outermost exception:
    ``await_with_retry`` re-raises as ``ProviderError("... failed after 4
    attempt(s): <original>")``, so by the time the caller sees it the
    ConnectionError is two levels down. Matching only the outer type is what
    made a dead daemon look like a mysterious generic provider failure. The
    distinction matters because only the first is worth rewriting into setup
    instructions - and because the exception type differs by transport (httpx
    ``ConnectError`` vs ``ollama``'s wrapped ``ConnectionError``), so we also
    match on the message text of any ConnectionError.
    """
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, (ConnectionError, OSError)):
            return True
        if type(current).__name__ in {"ConnectError", "ConnectTimeout", "PoolTimeout", "RemoteProtocolError"}:
            return True
        text = str(current).lower()
        if any(
            marker in text
            for marker in (
                "connection refused",
                "failed to connect",
                "connection error",
                "name or service not known",
            )
        ):
            return True
        current = current.__cause__ or current.__context__
    return False


# --------------------------------------------------------------------------- #
# shared helpers
# --------------------------------------------------------------------------- #


def _l2_normalize(vector: Sequence[float]) -> list[float]:
    norm = math.sqrt(sum(float(x) * float(x) for x in vector))
    if norm <= 1e-12:
        return list(vector)
    return [float(x) / norm for x in vector]


_provider: EmbeddingProvider | None = None
#: Guards the singleton swap (create/reset). Threading (not asyncio) lock: the
#: critical sections are synchronous, and reset must stay safe to call from
#: sync handlers too. In-flight embed calls keep their own provider reference,
#: so a reset never disturbs work already running (U-ARCH-03).
_provider_lock = threading.Lock()


async def get_embedding_provider() -> EmbeddingProvider:
    """Process-wide singleton (the throttle state must be shared)."""
    global _provider
    if _provider is not None:
        return _provider
    with _provider_lock:
        if _provider is None:
            _provider = create_embedding_provider()
    return _provider


def create_embedding_provider(provider: str | None = None) -> EmbeddingProvider:
    """
    Build the configured embedding arm.

    Accepts the same three values in every direction - explicit config, ``auto``
    resolution, and the ``provider=`` override that tests use - so there is one
    mapping to reason about.
    """
    name = (provider or _configured_provider()).lower()
    if name in {"gemini", "google"}:
        return GeminiEmbeddings()
    if name == "ollama":
        return OllamaEmbeddingsProvider()
    if name in {"local", "hash", "hashed", "offline"}:
        logger.warning(
            "using LOCAL hash embeddings - retrieval is lexical, not semantic; "
            "set EMBEDDING_PROVIDER=gemini (or =ollama with a local model) for real vectors"
        )
        return LocalHashEmbeddings()
    raise ConfigurationError(f"Unknown EMBEDDING_PROVIDER={name!r} (expected 'gemini', 'ollama' or 'local')")


def active_vector_space() -> str:
    """
    Label of the embedding space currently configured.

    Stored on every ingest job and compared by ``GET /api/providers`` to report how
    much of the corpus predates a provider/model/dimension change - i.e. how much of
    it needs re-embedding. Doing this by label rather than by "did the config change"
    is what makes the check survive a restart and a reload.
    """
    try:
        return create_embedding_provider().name
    except Exception:  # noqa: BLE001 - the label must be usable even when misconfigured
        return settings.vector_space


def _configured_provider() -> str:
    return settings.resolved_embedding_provider()


def reset_embedding_provider() -> None:
    """
    Drop the cached provider singleton so the next user rebuilds it from settings.

    Used by tests, and by ``POST /api/providers`` after a provider/model change -
    the singleton caches dimension and batching decisions, so keeping it alive across
    a switch would mix two vector spaces. Swap happens under the same lock as
    creation (U-ARCH-03): concurrent get/reset calls can never observe a
    half-built singleton, and in-flight calls keep the instance they started with.
    """
    global _provider
    with _provider_lock:
        _provider = None


def vector_to_pgsql(vector: Iterable[float]) -> str:
    """
    pgvector text literal: ``[0.1,0.2,...]``.

    Used as a bind *parameter* (never interpolated into SQL), so this is a
    serialisation helper rather than an injection surface.
    """
    return "[" + ",".join(f"{float(value):.8f}" for value in vector) + "]"
