"""
Unit tests for adaptive routing (the LLM router).

The router decides per question whether to retrieve from the saved pages, answer
directly, or ask for clarification. These tests pin the branching in
``rag.service`` without a database or a real model: the router, the retriever and
the answer chains are all monkeypatched, so the assertions are about *which path
ran*, which is exactly what a regression would break.
"""

from __future__ import annotations

import pytest

from app.services.rag import chains, prompts, service


class _Outcome:
    """Minimal stand-in for RetrievalOutcome (only what answer_query touches)."""

    hits: list = []
    effective_query = "q"
    rewritten = False

    def sources(self) -> list:
        return []

    def debug_payload(self) -> dict:
        return {"hit_count": 0}


@pytest.fixture
def patched(monkeypatch):
    """Patch the router + retrieval + answer chains; record what was called."""
    calls = {"retrieve": 0, "route": [], "route_provider": None, "answer_direct": 0, "answer_question": 0}

    async def fake_retrieve(*args, **kwargs):
        calls["retrieve"] += 1
        return _Outcome()

    async def fake_route(question, history=None, *, provider=None):
        # ``provider`` is the per-request engine override: the router must run on
        # the same arm as the answer, so it is recorded here to be asserted on.
        calls["route"].append(question)
        calls["route_provider"] = provider
        return calls["route_mode"]

    async def fake_answer_direct(**kwargs):
        calls["answer_direct"] += 1
        return "DIRECT ANSWER", 0.0

    async def fake_answer_question(**kwargs):
        calls["answer_question"] += 1
        return "RAG ANSWER", 0.0

    calls["route_mode"] = "retrieve"
    monkeypatch.setattr(service, "retrieve", fake_retrieve)
    monkeypatch.setattr(chains, "route_query", fake_route)
    monkeypatch.setattr(chains, "answer_direct", fake_answer_direct)
    monkeypatch.setattr(chains, "answer_question", fake_answer_question)
    return calls


async def _ask(question: str, *, provider: str | None = None, **overrides):
    return await service.answer_query(
        question,
        persist=False,
        want_suggestions=False,
        provider=provider,
        retrieval_overrides=overrides or None,
    )


async def test_greeting_is_answered_directly_without_retrieval(patched):
    patched["route_mode"] = "retrieve"  # would retrieve if the router were asked
    answer = await _ask("hello")
    assert answer.answer == "DIRECT ANSWER"
    assert answer.retrieval["mode"] == "direct"
    assert patched["retrieve"] == 0
    assert patched["route"] == []  # the greeting fast-path skips the router call too


async def test_router_direct_skips_retrieval(patched):
    patched["route_mode"] = "direct"
    answer = await _ask("what is the capital of France?")
    assert answer.answer == "DIRECT ANSWER"
    assert answer.retrieval["mode"] == "direct"
    assert patched["retrieve"] == 0
    assert patched["route"]  # the router was consulted


async def test_router_retrieve_runs_the_rag_pipeline(patched):
    patched["route_mode"] = "retrieve"
    answer = await _ask("what did my notes say about HNSW?")
    assert answer.answer == "RAG ANSWER"
    assert answer.retrieval["mode"] == "retrieve"
    assert patched["retrieve"] == 1
    assert patched["answer_question"] == 1


async def test_router_clarify_asks_back_without_retrieval(patched):
    patched["route_mode"] = "clarify"
    answer = await _ask("status?")
    assert answer.answer == prompts.CLARIFY_ANSWER
    assert answer.retrieval["mode"] == "clarify"
    assert patched["retrieve"] == 0


async def test_adaptive_routing_can_be_disabled_per_request(patched):
    patched["route_mode"] = "direct"
    answer = await _ask("hello", adaptive_routing=False)
    # Disabled -> always retrieve, even for a greeting.
    assert answer.retrieval["mode"] == "retrieve"
    assert patched["retrieve"] == 1
    assert patched["route"] == []


def test_normalise_route_defaults_to_retrieve():
    assert chains._normalise_route("RETRIEVE") == "retrieve"
    assert chains._normalise_route("direct.") == "direct"
    assert chains._normalise_route("I think clarify") == "clarify"
    assert chains._normalise_route("garbage") == "retrieve"


async def test_router_receives_the_request_provider(patched):
    # The per-request engine override (gemini|ollama) must reach the router, so a
    # question answered by Ollama is also *routed* by Ollama rather than waiting on
    # the default arm the user may be trying to avoid.
    patched["route_mode"] = "retrieve"
    await _ask("what did my notes say?", provider="ollama")
    assert patched["route_provider"] == "ollama"

    await _ask("what did my notes say?")  # no override -> provider stays None
    assert patched["route_provider"] is None