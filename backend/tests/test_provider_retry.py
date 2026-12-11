"""Provider busy/quota handling (2026-12-06 user report):

* Chat generation retries transient 429/503s with backoff (visible on streams
  as retry notices) instead of failing on the first busy response.
* Exhausted retries map to a clear 429/503 envelope, never an opaque 500.
* The Gemini healthcheck probes the models endpoint (quota-free) instead of
  burning a generation per cycle — that burn is what exhausted the key.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.exceptions import provider_failure, register_exception_handlers
from app.services.rag import chains

RATE_LIMITED = '429 RESOURCE_EXHAUSTED. Please retryDelay": "0.01s"'


class _FakeExc(Exception):
    def __init__(self, message: str, code: int | None = None):
        super().__init__(message)
        self.code = code


def test_provider_failure_classification():
    status, code, message = provider_failure(_FakeExc("whatever", code=429))
    assert (status, code) == (429, "rate_limited")
    assert "rate limit" in message.lower()

    status, code, _msg = provider_failure(_FakeExc("503 UNAVAILABLE. This model is currently experiencing high demand."))
    assert (status, code) == (503, "provider_unavailable")

    status, code, _msg = provider_failure(_FakeExc("400 bad request", code=400))
    assert (status, code) == (502, "provider_error")

    # Google's daily-quota phrasing carries the reset estimate — surface it.
    status, code, msg = provider_failure(
        _FakeExc("429 RESOURCE_EXHAUSTED. Please retry in 11h39m5.522302375s.")
    )
    assert (status, code) == (429, "rate_limited")
    assert "retry in ~11h39m5s" in msg

    assert provider_failure(ValueError("plain bug")) is None


def test_unhandled_handler_maps_provider_quota_to_429():
    app = FastAPI()

    @app.get("/boom")
    async def boom():
        raise _FakeExc("Error calling model (RESOURCE_EXHAUSTED): quota exceeded")

    register_exception_handlers(app)
    response = TestClient(app, raise_server_exceptions=False).get("/boom")
    assert response.status_code == 429
    body = response.json()["error"]
    assert body["code"] == "rate_limited"
    assert "rate limit" in body["message"].lower()


def test_answer_question_retries_transient_429(monkeypatch):
    attempts = {"n": 0}

    class _Chain:
        async def ainvoke(self, payload):
            attempts["n"] += 1
            if attempts["n"] < 3:
                raise RuntimeError(RATE_LIMITED)
            return "Overlaps keep sentences together [1]."

    monkeypatch.setattr(chains, "build_answer_chain", lambda **kw: _Chain())
    answer, _latency = asyncio.run(
        chains.answer_question(question="q", context="ctx", source_count=1, model=object())  # type: ignore[arg-type]
    )
    assert attempts["n"] == 3
    assert answer.startswith("Overlaps keep")


def test_stream_retries_before_first_token_and_reports_it(monkeypatch):
    attempts = {"n": 0}

    class _StreamChain:
        async def astream(self, payload):
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise RuntimeError('503 UNAVAILABLE. retryDelay": "0.01s"')
                yield  # pragma: no cover - makes this an async generator
            yield "Hel"
            yield "lo"

    monkeypatch.setattr(chains, "build_streaming_answer_chain", lambda **kw: (_StreamChain(), {"refusal": None}))

    async def collect():
        # stream_answer returns (iterator, refusal box): the box is what lets the
        # caller explain a guardrailed model's empty completion.
        pieces, _refuse = chains.stream_answer(question="q", context="ctx", source_count=1, model=object())  # type: ignore[arg-type]
        return [item async for item in pieces]

    items = asyncio.run(collect())
    assert items[0] == {"retrying": 1, "wait_s": 0.5}  # server asked 0.01s; floored at 0.5s
    assert "".join(i for i in items if isinstance(i, str)) == "Hello"


def test_gemini_healthcheck_uses_quota_free_probe(monkeypatch):
    from app.services.providers import llm as llm_module

    monkeypatch.setattr(llm_module, "resolve_provider", lambda *a, **k: "gemini")
    monkeypatch.setattr(llm_module, "_api_key", lambda: "test-key")

    async def _probe(_key):
        return True, "models endpoint reachable (quota-free probe)"

    monkeypatch.setattr(llm_module, "_gemini_models_probe", _probe)

    def _no_generation(**kwargs):
        raise AssertionError("healthcheck must not build/generate with a chat model")

    monkeypatch.setattr(llm_module, "get_chat_model", _no_generation)

    result = asyncio.run(llm_module.llm_healthcheck())
    assert result["ok"] is True and result["provider"] == "gemini"
    assert "quota-free" in str(result["detail"])


def test_stream_service_surfaces_retrying_status_frame(monkeypatch):
    """A chains-level retry notice becomes a visible status frame, not silence."""
    from types import SimpleNamespace

    from app.services.rag import service as rag_service

    async def _fake_stream(**kwargs):
        yield {"retrying": 1, "wait_s": 2.0}
        yield "Hel"
        yield "lo"

    def _stream_with_box(**_kwargs):
        return _fake_stream(), {"refusal": None}

    monkeypatch.setattr(rag_service.chains, "stream_direct", _stream_with_box)

    ctx = SimpleNamespace(
        mode="direct",
        outcome=None,
        refusal=None,
        collection_scope=[],
        conversation=None,
        history=None,
        question="hello?",
        answer_parts=[],
        meta_answer=None,
        summary=False,
        user_message_id=None,
        assistant_message_id=None,
        latency_ms=12.0,
        model_for_run=lambda: {},
        chosen_model_name=lambda: "test-model",
    )

    async def _fake_prepare(*args, **kwargs):
        return ctx

    monkeypatch.setattr(rag_service, "_prepare", _fake_prepare)

    async def collect():
        return [frame async for frame in rag_service.stream_query("hello?", persist=False)]

    frames = asyncio.run(collect())
    retrying = [f for f in frames if f.get("stage") == "retrying"]
    assert retrying and "retrying (attempt 1)" in retrying[0]["message"]
    tokens = "".join(f["content"] for f in frames if f.get("type") == "token")
    assert tokens == "Hello"


def test_direct_answer_chain_survives_history(monkeypatch):
    """A direct answer must not crash on the ('with_history' name) NameError.

    Regression: ``_build_direct_chain._prepare`` referenced ``with_history``,
    which only exists in the *answer* chain's builder - so every direct-mode
    (greeting / who-are-you) answer raised NameError mid-stream.
    """
    from langchain_core.runnables import RunnableLambda

    from app.services.rag import chains

    async def _chat(_payload):
        return "Hi back!"

    monkeypatch.setattr(chains, "get_chat_model", lambda **kwargs: RunnableLambda(_chat))
    pieces, refuse = chains.stream_direct(
        question="hello", history=[{"role": "user", "content": "hi"}], model=RunnableLambda(_chat)
    )

    async def collect():
        return [piece async for piece in pieces]

    text = "".join(piece for piece in asyncio.run(collect()) if isinstance(piece, str))
    assert text == "Hi back!"
    assert refuse["refusal"] is None


def test_stream_reports_a_guardrailed_empty_completion(monkeypatch):
    """A model that declines (0 tokens + a refusal note) must end the stream with
    a reason, not a silent 'writing answer...' bubble forever."""
    from types import SimpleNamespace

    from app.services.rag import service as rag_service

    async def _silent(**kwargs):
        if False:  # pragma: no cover - make this an async generator
            yield ""

    monkeypatch.setattr(rag_service.chains, "stream_answer", lambda **kw: (_silent(), {"refusal": "content filter"}))

    ctx = SimpleNamespace(
        mode="retrieve",
        outcome=None,
        refusal=None,
        conversation=None,
        history=None,
        question="scoped question?",
        answer_parts=[],
        meta_answer=None,
        summary=False,
        user_message_id=None,
        assistant_message_id=None,
        latency_ms=7.0,
        model_for_run=lambda: {},
        chosen_model_name=lambda: "nvidia/nemotron-3.5-lightning-30b-a3b",
    )
    async def _fake_prepare(*_args, **_kwargs):
        return ctx

    monkeypatch.setattr(rag_service, "_prepare", _fake_prepare)

    frames = asyncio.run(_frames(rag_service))
    done = next(frame for frame in frames if frame.get("type") == "done")
    assert done["answer"] == ""
    assert "declined to answer" in done["error"]
    assert "Try rephrasing" in done["error"]


def test_empty_stream_retries_once_with_a_bigger_budget(monkeypatch):
    """Thinking models sometimes burn the whole completion budget on reasoning
    (~empty answer). The stream must retry once with headroom instead of
    surfacing the empty bubble the user reported."""
    from types import SimpleNamespace

    from app.services.rag import service as rag_service

    calls: list[int] = []

    async def _empty_stream():
        if False:  # pragma: no cover
            yield ""

    async def _full_stream():
        yield "Recovered "
        yield "answer."

    def _fake_stream_answer(**kwargs):
        calls.append((kwargs.get("model_settings") or {}).get("max_tokens"))
        stream = _empty_stream() if len(calls) == 1 else _full_stream()
        return stream, {"refusal": None}

    monkeypatch.setattr(rag_service.chains, "stream_answer", _fake_stream_answer)

    ctx = SimpleNamespace(
        mode="retrieve",
        outcome=SimpleNamespace(
            hits=[
                SimpleNamespace(
                    rank=1, citation=1, title="T", heading_path="", content="Body text.",
                )
            ],
            effective_query="scoped question?",
            rewritten=False,
            strategy="hybrid",
            sources=lambda: [],
            debug_payload=lambda: {"strategy": "hybrid"},
        ),
        refusal=None,
        collection_scope=[],
        conversation=None,
        history=None,
        question="scoped question?",
        answer_parts=[],
        meta_answer=None,
        summary=False,
        user_message_id=None,
        assistant_message_id=None,
        latency_ms=7.0,
        model_for_run=lambda: {},
        chosen_model_name=lambda: "test-model",
    )

    async def _fake_prepare(*_args, **_kwargs):
        return ctx

    monkeypatch.setattr(rag_service, "_prepare", _fake_prepare)

    frames = asyncio.run(_frames(rag_service))
    tokens = "".join(f["content"] for f in frames if f.get("type") == "token")
    assert tokens == "Recovered answer."
    assert len(calls) == 2
    assert (calls[1] or 0) >= 4096  # the retry asked for real headroom

    done = next(frame for frame in frames if frame.get("type") == "done")
    assert done["answer"] == "Recovered answer."
    assert done["error"] is None


async def _frames(rag_service):
    return [frame async for frame in rag_service.stream_query("scoped question?", persist=False)]


def test_daily_quota_wait_fails_fast_without_burning_attempts():
    """A server-suggested wait of hours (daily quota) must not be retried:
    attempts=1, immediate ProviderError (the HTTP layer maps it to 429)."""
    from app.core.exceptions import ProviderError
    from app.core.retry import await_with_retry

    attempts = {"n": 0}

    async def factory():
        attempts["n"] += 1
        raise RuntimeError('429 RESOURCE_EXHAUSTED "retryDelay": "39886s"')

    with pytest.raises(ProviderError):
        asyncio.run(
            await_with_retry(factory, attempts=3, what="chat generation", max_suggested_wait_s=120.0)
        )
    assert attempts["n"] == 1


def test_gemini_model_switch_applies_and_governs_default(client, clean_tables):
    """POST /api/providers with gemini_llm_model actually changes the default
    model plain API calls (no per-request override) will use — regression for
    'I switched in Settings but curl still used the exhausted .env model'."""
    from app.core.config import settings

    previous = (settings.llm_provider, settings.gemini_llm_model)
    try:
        response = client.post(
            "/api/providers",
            json={"llm_provider": "gemini", "gemini_llm_model": "gemini-2.5-flash"},
        )
        assert response.status_code == 200, response.text
        assert response.json()["applied"]["gemini_llm_model"] == "gemini-2.5-flash"
        assert settings.gemini_llm_model == "gemini-2.5-flash"

        catalog = client.get("/api/providers/models").json()
        assert catalog["chat"]["current"] == "gemini-2.5-flash"
    finally:
        settings.llm_provider, settings.gemini_llm_model = previous


def test_catalog_marks_hosted_models_not_applicable_not_uninstalled(client, clean_tables, monkeypatch):
    """Gemini options must not carry Ollama's installed=false (which rendered
    as '(not installed)' for cloud models — meaningless for an API model)."""
    from app.core.config import settings

    monkeypatch.setattr(settings, "llm_provider", "gemini")
    catalog = client.get("/api/providers/models").json()
    assert catalog["chat"]["options"]
    assert all(option["installed"] is None for option in catalog["chat"]["options"])
    gemini_arm = next(a for a in catalog["chat"]["arms"] if a["provider"] == "gemini")
    assert all("installed" not in option for option in gemini_arm["options"])
