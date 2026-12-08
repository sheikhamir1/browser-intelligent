"""
Provider matrix: chat and embeddings, each independently gemini | ollama | local.

These tests cover the parts of the feature that cannot be checked by reading the
code:

1. **Resolution** - which arm ends up active for every combination, including the
   two cross combinations and the ``auto`` rule.
2. **The real Ollama integration** - the fake daemon in ``fake_ollama.py`` speaks
   Ollama's wire protocol, so ``ChatOllama``/``OllamaEmbeddings`` (the actual
   ``langchain-ollama`` classes) do the HTTP work. That is what proves our settings
   reach the wire: ``num_ctx``, ``num_predict``, ``keep_alive``, batch sizes, task
   prefixes and the ``dimensions`` request.
3. **Failure translation** - a daemon that is down, a model that was never pulled, a
   vector width that disagrees with the column, and a 500 mid-batch. Each must
   produce an error a human can act on, because those four are what actually goes
   wrong with local models.
4. **Runtime switching** - the ``/api/providers`` endpoints, including the guarantee
   that a switch invalidates the caches that would otherwise describe the old arm.

Tests that need the optional ``langchain-ollama`` package skip cleanly instead of
failing, so a CI image without it stays green; the package is in
``backend/requirements.txt`` so the normal install path runs everything here.
"""

from __future__ import annotations

import asyncio
import math

import pytest

from app.core.config import Settings, settings
from app.core.exceptions import ConfigurationError
from app.services.embedding import service as embedding_service
from app.services.providers import llm as llm_module
from app.services.providers import ollama as ollama_support
from app.services.providers.llm import (
    OfflineExtractiveChatModel,
    get_chat_model,
    resolve_provider,
    supports_extras,
)
from tests.fake_ollama import FakeOllamaServer

try:  # optional at runtime, expected in the normal install
    import langchain_ollama  # noqa: F401

    HAVE_OLLAMA = True
except ImportError:  # pragma: no cover - depends on the host environment
    HAVE_OLLAMA = False

ollama_only = pytest.mark.skipif(not HAVE_OLLAMA, reason="langchain-ollama is not installed")


# --------------------------------------------------------------------------- #
# fixtures
# --------------------------------------------------------------------------- #


@pytest.fixture(autouse=True)
def restore_settings():
    """
    Yield the mutable global settings back to their pre-test values.

    ``POST /api/providers`` deliberately mutates the process-wide ``settings``
    object, and these tests exercise the same code path - without this fixture one
    test's provider choice would leak into the next, which is exactly the kind of
    ordering-dependent failure that makes a suite untrustworthy.
    """
    # Class-level access: `settings.model_fields` on the instance is deprecated in
    # pydantic 2.11 and would raise a warning in every test.
    keys = [
        name
        for name in type(settings).model_fields
        if name.startswith(("llm_provider", "embedding_provider", "ollama_"))
    ]
    snapshot = {key: getattr(settings, key) for key in keys}
    snapshot["google_api_key"] = settings.google_api_key
    snapshot["embedding_api_key"] = settings.embedding_api_key
    snapshot["embedding_dimension"] = settings.embedding_dimension
    yield
    for key, value in snapshot.items():
        setattr(settings, key, value)
    embedding_service.reset_embedding_provider()
    ollama_support.clear_probe_cache()


@pytest.fixture
def daemon():
    """A live (fake) Ollama daemon, and the settings pointed at it."""
    with FakeOllamaServer() as server:
        settings.ollama_base_url = server.url
        settings.ollama_embedding_base_url = ""
        settings.llm_provider = "ollama"
        settings.embedding_provider = "ollama"
        settings.ollama_llm_model = "llama3.1:8b"
        settings.ollama_fast_model = ""
        settings.ollama_embedding_model = "nomic-embed-text"
        settings.ollama_embedding_dimensions = None
        settings.ollama_embedding_prefixes = "auto"
        settings.ollama_timeout_seconds = 30
        settings.embedding_dimension = 768
        settings.embedding_batch_size = 96
        embedding_service.reset_embedding_provider()
        ollama_support.clear_probe_cache()
        yield server


def run(coroutine):
    """
    Drive one coroutine on a throwaway loop and shut the loop down properly.

    Each call gets its own loop on purpose: the providers under test are
    process-wide singletons whose HTTP clients bind to the first loop that uses
    them, so reusing one loop here would hide the loop-change bug that the real
    server, CLI scripts and TestClient together actually produce.
    """
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coroutine)
    finally:
        loop.run_until_complete(loop.shutdown_asyncgens())
        loop.close()


# --------------------------------------------------------------------------- #
# 1. resolution: the whole matrix
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("llm_value", "embedding_value", "expected_llm", "expected_embedding"),
    [
        # The two "pure" deployments.
        ("gemini", "gemini", "gemini", "gemini"),
        ("ollama", "ollama", "ollama", "ollama"),
        # The two cross combinations: the whole reason these are separate settings.
        ("ollama", "gemini", "ollama", "gemini"),
        ("gemini", "ollama", "gemini", "ollama"),
        # Keyless extremes, and the mixed keyless case.
        ("offline", "local", "offline", "local"),
        ("ollama", "local", "ollama", "local"),
        ("offline", "ollama", "offline", "ollama"),
        # Aliases that used to exist or that users inevitably type.
        ("google", "google", "gemini", "gemini"),
        ("local", "hash", "offline", "local"),
        ("mock", "hashed", "offline", "local"),
    ],
)
def test_matrix_resolves_each_arm_independently(llm_value, embedding_value, expected_llm, expected_embedding):
    candidate = Settings(llm_provider=llm_value, embedding_provider=embedding_value, google_api_key="k")
    assert candidate.resolved_llm_provider() == expected_llm
    assert candidate.resolved_embedding_provider() == expected_embedding


def test_auto_rule_prefers_gemini_only_when_a_key_exists():
    without_key = Settings(
        llm_provider="", embedding_provider="", google_api_key="", embedding_api_key="", nvidia_api_key="", openai_api_key=""
    )
    with_key = Settings(llm_provider="", embedding_provider="", google_api_key="k")
    assert (without_key.resolved_llm_provider(), without_key.resolved_embedding_provider()) == (
        "offline",
        "local",
    )
    assert (with_key.resolved_llm_provider(), with_key.resolved_embedding_provider()) == ("gemini", "gemini")


@pytest.mark.parametrize("bad", ["groq", "gemnni", "lmstudio"])
def test_unknown_provider_names_are_rejected_at_config_load(bad):
    """
    A typo must fail at startup, not mid-request.

    Both arms are validated because the failure they prevent is different and both
    are silent: a misspelt chat provider would quietly answer offline (the classic
    "why are my answers extractive?" bug), and a misspelt embedding provider would
    quietly index with hashed vectors while the UI says Gemini.
    """
    with pytest.raises(Exception, match="must be one of"):
        Settings(llm_provider=bad)
    with pytest.raises(Exception, match="must be one of"):
        Settings(embedding_provider=bad)


def test_offline_aliases_still_work_for_existing_deployments():
    # LLM_PROVIDER=off/none/mock/echo were accepted before this refactor; keep them
    # working so a config file from an earlier version does not become a crash.
    for alias in ("offline", "off", "none", "mock", "echo", "local"):
        assert Settings(llm_provider=alias).resolved_llm_provider() == "offline"


# --------------------------------------------------------------------------- #
# 2. factory wiring (no network)
# --------------------------------------------------------------------------- #


def test_factory_builds_the_right_class_per_arm():
    settings.llm_provider, settings.embedding_provider = "offline", "local"
    assert isinstance(get_chat_model(), OfflineExtractiveChatModel)
    assert embedding_service.create_embedding_provider("local").name.startswith("local:hashed-")

    settings.llm_provider = "gemini"
    settings.google_api_key = "test-key-not-used"
    assert type(get_chat_model()).__name__ == "ChatGoogleGenerativeAI"
    assert embedding_service.create_embedding_provider("gemini").name.startswith("gemini:")

    settings.llm_provider, settings.embedding_provider = "ollama", "ollama"
    built = get_chat_model()
    # Non-streaming calls are wrapped in `.bind(stream=False)` (see _build_ollama_model),
    # so unwrap before naming the class - and assert the binding is the point.
    assert type(getattr(built, "bound", built)).__name__ == "ChatOllama"
    assert getattr(built, "kwargs", {}).get("stream") is False
    assert type(get_chat_model(streaming=True)).__name__ == "ChatOllama"
    assert isinstance(
        embedding_service.create_embedding_provider("ollama"), embedding_service.OllamaEmbeddingsProvider
    )


def test_ollama_context_window_and_output_limit_reach_the_client():
    """
    ``max_tokens`` must become ``num_predict``, and ``num_ctx`` must be explicit.

    These two are the classic local-model traps: passing ``max_tokens`` raises (or is
    ignored), and Ollama's 2048-token default silently truncates the retrieved
    context, which reads like a model quality problem.
    """
    settings.llm_provider = "ollama"
    settings.ollama_num_ctx = 16384
    model = get_chat_model(max_tokens=512, streaming=True)
    assert model.num_predict == 512
    assert model.num_ctx == 16384
    assert model.keep_alive == settings.ollama_keep_alive
    assert model.client_kwargs["timeout"] == pytest.approx(300.0)
    assert model.async_client_kwargs["timeout"] == pytest.approx(300.0)
    # The fast arm falls back to the main model when no cheap one is configured.
    settings.ollama_fast_model = "llama3.2:1b"
    assert get_chat_model(fast=True).model == "llama3.2:1b"
    settings.ollama_fast_model = ""
    assert get_chat_model(fast=True).model == settings.ollama_llm_model


def test_reported_model_name_follows_the_active_arm():
    """
    The name in API responses and logs must be the model actually answering.

    This is a regression guard for a real bug found while smoke-testing the switch:
    ``/api/chat`` reported ``settings.gemini_llm_model`` even with an Ollama arm,
    which sends you debugging a key you are not using.
    """
    from app.services.providers.llm import active_model_name

    settings.llm_provider, settings.google_api_key = "gemini", "k"
    assert active_model_name() == settings.gemini_llm_model
    settings.llm_provider, settings.ollama_llm_model = "ollama", "qwen3:4b"
    assert active_model_name() == "qwen3:4b"
    settings.llm_provider = "offline"
    assert active_model_name() == "extractive-offline"


def test_supports_extras_only_off_for_the_keyless_model():
    settings.llm_provider = "offline"
    assert supports_extras() is False
    settings.llm_provider = "ollama"
    assert supports_extras() is True  # a local instruct model can rerank/suggest/title
    settings.llm_provider = "gemini"
    assert supports_extras() is True
    assert resolve_provider() == "gemini"


@ollama_only
def test_per_request_provider_overrides_the_configured_arm():
    """
    The chat engine is selectable PER REQUEST, independent of the configured default.

    This is the backbone of the "Gemini is down, answer this one with my local
    model" switch the chat picker exposes: ``get_chat_model(provider=...)`` builds
    the named engine's client regardless of ``LLM_PROVIDER``, the reported model
    name follows that engine, and a cross-engine model name is dropped against the
    *target* arm (not the active one).
    """
    from app.services.providers.llm import active_model_name

    settings.google_api_key = "test-key-not-used"
    settings.llm_provider = "gemini"  # active = gemini ...
    built = get_chat_model(provider="ollama", model="llama3.2:1b")  # ... but ask ollama
    assert type(getattr(built, "bound", built)).__name__ == "ChatOllama"
    assert active_model_name("ollama") == settings.ollama_llm_model

    settings.llm_provider = "ollama"  # active = ollama ...
    settings.ollama_llm_model = "qwen3:4b"
    assert type(get_chat_model(provider="gemini")).__name__ == "ChatGoogleGenerativeAI"  # ... but ask gemini
    assert active_model_name("gemini") == settings.gemini_llm_model
    assert active_model_name(None) == "qwen3:4b"  # no override -> active arm

    # Sanitisation tests against the TARGET arm, not the configured one.
    assert llm_module.sanitize_model_for_provider("llama3.2:1b", "ollama") == "llama3.2:1b"
    assert llm_module.sanitize_model_for_provider("llama3.2:1b", "gemini") is None
    assert llm_module.sanitize_model_for_provider("gemini-2.5-flash", "gemini") == "gemini-2.5-flash"
    assert llm_module.sanitize_model_for_provider("gemini-2.5-flash", "ollama") is None
    assert llm_module.sanitize_model_for_provider("anything", "offline") is None

    # Unknown / auto degrade to the configured arm instead of raising on a request.
    assert llm_module.coerce_provider("auto") is None
    assert llm_module.coerce_provider("google") == "gemini"
    assert llm_module.effective_provider("banana") == "ollama"  # active arm (set above)


async def test_catalog_lists_every_chat_engine(monkeypatch):
    """
    The chat picker must be able to offer BOTH engines, so the catalog always
    returns gemini + ollama + offline with a real availability flag each, not just
    whichever arm is currently configured. A missing key makes the Gemini arm show
    as unavailable so the UI can steer the user to the other engine.
    """
    async def fake_probe(url=None, **_kw):
        return {"reachable": True, "base_url": url or "", "version": "0.0", "models": ["llama3.2:1b"], "detail": "ok"}

    monkeypatch.setattr(ollama_support, "probe", fake_probe)
    settings.google_api_key = "test-key-not-used"
    settings.llm_provider = "ollama"  # pin the active arm so `active` is deterministic

    from app.api.routers.providers import get_model_catalog

    catalog = await get_model_catalog()
    arms = {arm["provider"] for arm in catalog["chat"]["arms"]}
    assert arms == {"gemini", "nvidia", "openai", "ollama", "offline"}
    gemini = next(a for a in catalog["chat"]["arms"] if a["provider"] == "gemini")
    ollama = next(a for a in catalog["chat"]["arms"] if a["provider"] == "ollama")
    assert gemini["available"] is True
    assert settings.gemini_llm_model in [o["id"] for o in gemini["options"]]
    assert ollama["available"] is True and ollama["active"] is True
    assert {"id": "llama3.2:1b", "installed": True} in ollama["options"]

    settings.google_api_key = ""  # no key -> the Gemini arm reads as unavailable
    no_key = await get_model_catalog()
    gemini_down = next(a for a in no_key["chat"]["arms"] if a["provider"] == "gemini")
    assert gemini_down["available"] is False and gemini_down["unavailable_reason"]


def test_embedding_labels_and_settings_agree():
    """
    The stale-corpus check compares two independently built strings, so pin the
    agreement for all three arms (including a matryoshka truncation request, where
    the label must carry the *requested* size, not the column's).

    The dimension is pinned here instead of inherited from ``settings``: that
    object is loaded from the developer's own ``.env``, which legitimately sets
    ``EMBEDDING_DIMENSION`` for its chosen arm (bge-m3 is 1024-d, for example).
    Without the pin this test fails on any machine whose .env is not byte-identical
    to the default, so a fresh contributor sees a red suite for a reason that has
    nothing to do with their change.
    """
    mutated = {
        name: getattr(settings, name)
        for name in (
            "embedding_provider",
            "embedding_dimension",
            "google_api_key",
            "ollama_embedding_model",
            "ollama_embedding_dimensions",
        )
    }
    settings.embedding_dimension = 768  # the expectations below are written for 768
    try:
        for provider, expected in (
            ("gemini", "gemini:gemini-embedding-001@768d"),
            ("local", "local:hashed-768d"),
        ):
            settings.embedding_provider = provider
            settings.google_api_key = "k" if provider == "gemini" else ""
            assert embedding_service.active_vector_space() == expected

        settings.embedding_provider = "ollama"
        settings.ollama_embedding_model = "nomic-embed-text"
        settings.ollama_embedding_dimensions = None
        assert embedding_service.active_vector_space() == "ollama:nomic-embed-text@768d#pfx"
        settings.ollama_embedding_model = "mxbai-embed-large"
        assert embedding_service.active_vector_space() == "ollama:mxbai-embed-large@768d"
        settings.ollama_embedding_dimensions = 512
        assert embedding_service.active_vector_space() == "ollama:mxbai-embed-large@512d"
        assert embedding_service.create_embedding_provider("ollama").dimension == 512
    finally:
        # Leave the process-wide settings as we found them: this file mutates the
        # singleton, and a leaked 768 would silently change later tests.
        for name, value in mutated.items():
            setattr(settings, name, value)


def test_active_vector_space_survives_a_broken_provider():
    """The label is used by error paths too, so it must never raise."""
    settings.embedding_provider = "ollama"
    settings.ollama_base_url = "http://256.256.256.256:1"  # never resolves
    assert isinstance(embedding_service.active_vector_space(), str)


# --------------------------------------------------------------------------- #
# 3. the real integration, against the fake daemon
# --------------------------------------------------------------------------- #


@ollama_only
def test_chat_generation_and_streaming(daemon):
    async def scenario():
        model = get_chat_model(streaming=False)
        result = await model.ainvoke("Why does RAG cite sources?")
        assert llm_module._content_to_text(result.content) == daemon.state["reply"]

        streamed = get_chat_model(streaming=True)
        chunks = [part.content async for part in streamed.astream("Why does RAG cite sources?")]
        assert "".join(chunks) == daemon.state["reply"]
        assert len(chunks) > 1  # genuinely token-wise, not one lump at the end

    run(scenario())
    chats = daemon.calls("/api/chat")
    assert len(chats) == 2
    assert chats[0]["stream"] is False and chats[1]["stream"] is True
    for call in chats:
        assert call["model"] == "llama3.1:8b"
        assert call["options"]["num_ctx"] == settings.ollama_num_ctx
        assert call["options"]["num_predict"] == settings.llm_max_tokens
        assert call["keep_alive"] == settings.ollama_keep_alive
    # The prompt we build must actually carry the user's question.
    assert any("cite sources" in str(message.get("content", "")) for message in chats[0]["messages"])


@ollama_only
def test_chat_temperature_and_max_tokens_are_honoured(daemon):
    run(get_chat_model(temperature=0.1, max_tokens=37).ainvoke("hi"))
    call = daemon.calls("/api/chat")[-1]
    assert call["options"]["temperature"] == pytest.approx(0.1)
    assert call["options"]["num_predict"] == 37


@ollama_only
def test_embeddings_batch_order_and_prefixes(daemon):
    texts = [f"document number {index} about retrieval and citations" for index in range(70)]

    async def scenario():
        provider = embedding_service.create_embedding_provider("ollama")
        vectors = await provider.embed_documents(texts)
        query = await provider.embed_query("how does reranking work?")
        return provider, vectors, query

    provider, vectors, query = run(scenario())  # `provider` also used for the cache assertion
    assert len(vectors) == 70 and len(query) == 768
    # nomic-embed-text is instruction-tuned: the prefixes must be on the wire.
    embed_calls = daemon.calls("/api/embed")
    # Three document batches (70 items at MAX_BATCH=32) then the single query call.
    assert len(embed_calls) == 4, f"expected 3 document batches + 1 query call, got {len(embed_calls)}"
    doc_calls, query_call = embed_calls[:-1], embed_calls[-1]
    # Document batches are issued concurrently (EMBEDDING_MAX_CONCURRENCY > 1), so
    # the daemon can record them in any arrival order - especially when the suite
    # runs under load and a 300 KB body loses the race to a 20 KB one. The
    # contract is the multiset of sizes, not a sequence.
    assert sorted(len(call["input"]) for call in doc_calls) == [6, 32, 32], "batching must respect MAX_BATCH"
    assert all(call["input"][0].startswith("search_document: ") for call in doc_calls)
    assert query_call["model"] == "nomic-embed-text"
    # The two local-server settings that prevent silent corruption of the index:
    # a small window truncates long chunks, and a short keep_alive reloads the model
    # between batches. Asserted on every batch, since wire order is not contractual.
    for call in doc_calls:
        assert call["options"]["num_ctx"] == ollama_support.embedding_num_ctx()
        assert call["keep_alive"] == ollama_support.keep_alive_ns() == 30 * 60 * 1_000_000_000
    assert daemon.state["fail_embed_times"] == 0
    # Ordering is the scary failure mode of batched embedding (a shuffled response
    # still indexes, it just indexes the wrong text). The fake encodes len(text) in
    # component 0, so a mismatch is detectable per row after L2 normalisation.
    for index, vector in enumerate(vectors):
        sent = f"search_document: {texts[index]}"
        raw = [float(len(sent)), (sum(ord(char) for char in sent) % 1000) / 1000.0]
        length = math.hypot(*raw)
        assert vector[0] == pytest.approx(raw[0] / length, rel=1e-6)
        assert vector[1] == pytest.approx(raw[1] / length, rel=1e-6)
        assert vector[2:] == [0.0] * 766

    # Query side gets the *query* prefix, and a repeat must be served from cache.
    assert daemon.calls("/api/embed")[-1]["input"] == ["search_query: how does reranking work?"]
    calls_before = len(daemon.calls("/api/embed"))
    again = run(provider.embed_query("how does reranking work?"))
    assert len(daemon.calls("/api/embed")) == calls_before, "a repeated query must not hit the daemon twice"
    assert again == query


@ollama_only
@pytest.mark.parametrize(
    ("model", "prefix_style", "expects_prefix"),
    [
        ("nomic-embed-text", "auto", True),
        ("mxbai-embed-large", "auto", False),
        ("nomic-embed-text", "none", False),
    ],
)
def test_task_prefixes_are_model_specific(daemon, model, prefix_style, expects_prefix):
    daemon.state["models"].append(model)
    settings.ollama_embedding_model = model
    settings.ollama_embedding_prefixes = prefix_style
    embedding_service.reset_embedding_provider()

    run(embedding_service.create_embedding_provider("ollama").embed_documents(["hello world"]))
    sent = daemon.calls("/api/embed")[-1]["input"][0]
    assert sent.startswith("search_document: ") is expects_prefix
    assert (sent == "hello world") is (not expects_prefix)


@ollama_only
def test_dimension_request_is_forwarded(daemon):
    settings.ollama_embedding_dimensions = 256
    settings.embedding_dimension = 256
    embedding_service.reset_embedding_provider()
    vector = run(embedding_service.create_embedding_provider("ollama").embed_query("what about matryoshka?"))
    assert len(vector) == 256
    assert daemon.calls("/api/embed")[-1]["dimensions"] == 256


@ollama_only
def test_dimension_mismatch_says_how_to_fix_it(daemon):
    """A 1024-dim model against a 768-dim column must not reach pgvector."""
    daemon.state["embed_dim"] = 1024
    settings.embedding_dimension = 768
    settings.ollama_embedding_dimensions = None
    provider = embedding_service.create_embedding_provider("ollama")
    with pytest.raises(ConfigurationError) as excinfo:
        run(provider.embed_documents(["some text"]))
    message = str(excinfo.value)
    assert "dimension mismatch" in message.lower()
    for hint in ("EMBEDDING_DIMENSION=1024", "OLLAMA_EMBEDDING_DIMENSIONS=768", "nomic-embed-text"):
        assert hint in message


@ollama_only
def test_transient_500s_are_retried(daemon):
    daemon.state["fail_embed_times"] = 2  # two failures, then success
    settings.embedding_max_retries = 4
    vectors = run(embedding_service.create_embedding_provider("ollama").embed_documents(["retry me"]))
    assert len(vectors) == 1
    assert len(daemon.calls("/api/embed")) == 3


@ollama_only
def test_unreachable_daemon_becomes_actionable_setup_error(daemon):
    settings.ollama_base_url = daemon.dead_url
    settings.ollama_embedding_base_url = daemon.dead_url
    settings.embedding_max_retries = 1
    settings.ollama_timeout_seconds = 5
    embedding_service.reset_embedding_provider()
    provider = embedding_service.create_embedding_provider("ollama")
    with pytest.raises(ConfigurationError) as excinfo:
        run(provider.embed_documents(["anything"]))
    message = str(excinfo.value)
    assert "ollama serve" in message or "ollama pull" in message
    assert "OLLAMA_BASE_URL" in message


# --------------------------------------------------------------------------- #
# 4. healthchecks and the switch endpoint
# --------------------------------------------------------------------------- #


@ollama_only
def test_embedding_healthcheck_reports_models(daemon):
    ok = run(embedding_service.create_embedding_provider("ollama").healthcheck())
    # Healthcheck is probe-only by design now (no live embed — it queued behind
    # real import work and stalled /api/health); readiness = reachable + installed.
    assert ok["ok"] is True and ok["provider"] == "ollama" and "model installed" in ok["detail"]
    assert ok["ollama_version"] == "0.9.9-fake"

    settings.ollama_embedding_model = "definitely-not-pulled"
    missing = run(embedding_service.create_embedding_provider("ollama").healthcheck())
    assert missing["ok"] is False
    assert "ollama pull definitely-not-pulled" in missing["detail"]
    assert "nomic-embed-text" in missing["installed_models"]

    settings.ollama_base_url = daemon.dead_url
    settings.ollama_timeout_seconds = 5
    down = run(embedding_service.create_embedding_provider("ollama").healthcheck())
    assert down["ok"] is False and "Cannot reach Ollama" in down["detail"]


@ollama_only
def test_llm_healthcheck_per_arm(daemon):
    healthy = run(llm_module.llm_healthcheck())
    assert healthy["ok"] is True and healthy["provider"] == "ollama"
    assert "reply=" in healthy["detail"]

    settings.ollama_llm_model = "no-such-model:1x"
    missing = run(llm_module.llm_healthcheck())
    assert missing["ok"] is False and "ollama pull no-such-model:1x" in missing["detail"]

    settings.llm_provider = "offline"
    assert run(llm_module.llm_healthcheck())["detail"] == "no API key configured"


@ollama_only
def test_llm_healthcheck_does_not_cold_load(daemon):
    """A cold daemon (model installed, nothing resident) is healthy, not 'timed out'.

    This is the regression that made a perfectly working Ollama show as degraded
    for minutes: the old probe cold-loaded the model inside a 6s health budget.
    """
    from app.services.providers import ollama as ollama_support

    ollama_support.clear_probe_cache()
    daemon.state["running"] = []
    idle = run(llm_module.llm_healthcheck())
    assert idle["ok"] is True
    assert idle["model_loaded"] is False
    assert "idle" in idle["detail"]
    # No generation was attempted → no cold load, so no timeout can occur.
    assert daemon.calls("/api/chat") == []


@ollama_only
@pytest.mark.integration
def test_switch_endpoint_probes_applies_and_reports(client, daemon, clean_tables):
    """
    The full operator loop: ask what is active, switch, see the switch reflected.

    Also asserts the *shape* the frontend depends on, because this endpoint is new
    surface and the UI is written against it.
    """
    before = client.get("/api/providers").json()
    # The `daemon` fixture pinned both arms to ollama; GET must reflect that, not a
    # cached or default view of the world.
    assert before["chat"]["provider"] == "ollama"
    assert set(before) >= {"chat", "embedding", "corpus", "reindex_recommended", "switching"}
    assert before["switching"]["persistent"] is False

    response = client.post(
        "/api/providers",
        json={
            "llm_provider": "ollama",
            "embedding_provider": "ollama",
            "ollama": {
                "base_url": daemon.url,
                "llm_model": "llama3.1:8b",
                "embedding_model": "nomic-embed-text",
            },
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["chat"]["provider"] == "ollama" and body["chat"]["reachable"] is True
    assert body["chat"]["model_installed"] is True
    assert body["warnings"] == []
    assert body["applied"]["llm_provider"] == "ollama"
    assert settings.ollama_base_url == daemon.url

    # /api/config must agree with /api/providers (one source of truth, two views).
    config = client.get("/api/config").json()
    assert config["providers"]["chat"]["provider"] == "ollama"
    assert config["llm"]["provider"] == "ollama"
    assert config["llm"]["model"] == "llama3.1:8b"
    assert config["embeddings"]["provider"] == "ollama"

    # And the switch must take effect for real requests, not just for the report:
    # a full /api/chat round trip, answering through the local arm and naming it.
    answer = client.post("/api/chat", json={"message": "hi there"})
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert body["model"] == "llama3.1:8b", "the response must name the model that answered"
    assert body["answer"].strip(), "a local model must be able to answer"
    assert run(llm_module.get_chat_model(streaming=False).ainvoke("hi")) is not None

    # An explicit empty fast_model means "stop using a separate cheap model", and
    # must survive the round trip (the Settings UI relies on that to undo a choice).
    cleared = client.post("/api/providers", json={"ollama": {"fast_model": "llama3.2:1b"}})
    assert cleared.status_code == 200
    assert settings.ollama_fast_model == "llama3.2:1b"
    back_to_default = client.post("/api/providers", json={"ollama": {"fast_model": ""}})
    assert back_to_default.status_code == 200
    assert settings.ollama_fast_model == ""

    # Switching back to the keyless arm restores the original behaviour.
    back = client.post("/api/providers", json={"llm_provider": "offline", "embedding_provider": "local"})
    assert back.status_code == 200
    assert back.json()["chat"]["provider"] == "offline"


@ollama_only
@pytest.mark.integration
def test_switch_endpoint_warns_instead_of_stranding_the_user(client, daemon):
    """
    Default switch is best-effort (start Ollama *after* clicking), and
    ``require_ready`` makes it strict. Both are supported because both workflows are
    real: "I am about to start the daemon" and "only switch me if it will work".
    """
    dead = daemon.dead_url
    llm_before = settings.llm_provider
    response = client.post(
        "/api/providers",
        json={"llm_provider": "ollama", "ollama": {"base_url": dead, "llm_model": "llama3.1:8b"}},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["chat"]["reachable"] is False
    assert body["warnings"] and "ollama serve" in body["warnings"][0]
    assert body["blocked"]

    strict = client.post(
        "/api/providers?require_ready=true",
        json={"llm_provider": "ollama", "ollama": {"base_url": dead, "llm_model": "llama3.1:8b"}},
    )
    assert strict.status_code == 409
    # The app wraps every failure in {"error": {...}} (see core/exceptions.py), and
    # the switch rejection uses the shared ConflictError so the body carries
    # structured problems rather than a str()-ed dict.
    error = strict.json()["error"]
    assert error["code"] == "conflict"
    assert "not ready" in error["message"]
    assert error["details"]["problems"] and "ollama pull" in error["details"]["fix"]
    # A rejected switch must not have touched anything (the daemon fixture pinned
    # this arm to ollama, so "unchanged" is the invariant, not a particular value).
    assert settings.llm_provider == llm_before


@pytest.mark.integration
def test_switch_endpoint_validation(client):
    unknown_key = client.post("/api/providers", json={"llm_provider": "ollama", "ollama": {"baseurl": "x"}})
    assert unknown_key.status_code == 422
    bad_provider = client.post("/api/providers", json={"llm_provider": "bogus-cloud"})
    assert bad_provider.status_code == 422
    empty = client.post("/api/providers", json={})
    assert empty.status_code == 422 and "Nothing to change" in empty.text
    tiny_ctx = client.post("/api/providers", json={"ollama": {"num_ctx": 128}})
    assert tiny_ctx.status_code == 422


@pytest.mark.integration
def test_stale_corpus_is_detected_from_recorded_labels(client, clean_tables, engine):
    """
    Re-index detection must describe the DATA, not the config history.

    Documents are ingested for real (so the label is written by the production
    path), then two of their job rows are rewritten to a different embedding space -
    exactly the state left behind by a provider switch - and the endpoint has to
    count them as stale while still reporting the active one as current.
    """
    from sqlalchemy import text as sql_text

    document_ids = []
    for index in range(3):
        response = client.post(
            "/api/ingest/text",
            json={
                "title": f"Provenance {index}",
                "text": f"Body {index} about vector spaces and re-indexing.",
            },
        )
        assert response.status_code in {200, 202}, response.text  # 202 = queued
        document_ids.append(response.json()["document_id"])

    other_space = "gemini:gemini-embedding-001@768d"
    # Committed on its own connection (not the test session's open transaction): the
    # API request runs on a different connection and can only see committed rows.
    with engine.begin() as conn:
        conn.execute(
            sql_text(
                """
                UPDATE ingestion_jobs
                   SET options = jsonb_set(options, '{embedding}', CAST(:label AS jsonb))
                 WHERE document_id = ANY(CAST(:ids AS uuid[]))
                """
            ),
            {"label": f'"{other_space}"', "ids": document_ids[:2]},
        )

    settings.embedding_provider = "local"  # the label used by the ingest above
    embedding_service.reset_embedding_provider()
    active = embedding_service.active_vector_space()
    assert active.startswith("local:hashed-")

    with engine.begin() as conn:
        conn.execute(
            sql_text(
                """
                UPDATE ingestion_jobs
                   SET options = jsonb_set(options, '{embedding}', CAST(:label AS jsonb))
                 WHERE document_id = CAST(:id AS uuid)
                """
            ),
            {"label": f'"{active}"', "id": document_ids[2]},
        )

    body = client.get("/api/providers").json()
    corpus = body["corpus"]
    assert corpus["active_space"] == active
    assert corpus["documents"] == 3
    assert corpus["current"] == 1, "one document already carries vectors from the active space"
    assert corpus["stale"] == 2, "two documents were embedded under a different model"
    assert body["reindex_recommended"] is True
    assert corpus["spaces"][other_space] == 2

    # A corpus fully in the active space must stop asking for a re-index.
    with engine.begin() as conn:
        conn.execute(
            sql_text(
                "UPDATE ingestion_jobs SET options = jsonb_set(options, '{embedding}', CAST(:label AS jsonb))"
            ),
            {"label": f'"{active}"'},
        )
    after = client.get("/api/providers").json()
    assert after["corpus"]["stale"] == 0 and after["reindex_recommended"] is False


@pytest.mark.integration
def test_ingestion_records_the_active_vector_space(client, clean_tables, engine):
    """
    The label is the only thing the staleness check reads, so assert the write side
    too: a real ingest job must snapshot the space it embedded with.
    """
    from sqlalchemy import text as sql_text

    response = client.post(
        "/api/ingest/text",
        json={
            "title": "Provider provenance",
            "text": "Ingestion records which vector space produced each embedding.",
        },
    )
    assert response.status_code in {200, 202}, response.text  # 202 = queued
    payload = response.json()
    assert payload["job_id"]

    with engine.connect() as conn:
        options = conn.execute(
            sql_text("SELECT options FROM ingestion_jobs WHERE id = CAST(:id AS uuid)"),
            {"id": payload["job_id"]},
        ).scalar_one()
    expected = embedding_service.active_vector_space()
    assert options["embedding"] == expected, "the job must record the space it actually used"
    assert options["chunker"] == "BlockChunker"
