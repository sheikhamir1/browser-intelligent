"""
Tests that hit a **real Ollama daemon**, so the local arm is verified by more than
the fake server.

The unit/integration suite drives the real ``langchain-ollama`` clients against a fake
daemon (``tests/fake_ollama.py``), which proves the protocol work: batching, options on
the wire, streaming, error translation. What a fake cannot prove is *quality*: that the
embeddings actually separate related text from unrelated text, that the task prefixes
help, and that a chat model honours an output limit. Those are exactly the things a
user is taking on faith when they switch to local models, so they are tested here -
and skipped automatically when no daemon is listening, which keeps CI and a fresh clone
green with nothing installed.

Run with (models must be pulled first):

    ollama serve && ollama pull llama3.1:8b && ollama pull nomic-embed-text
    cd backend && pytest -m live -q

Override what is expected with ``OLLAMA_LLM_MODEL`` / ``OLLAMA_EMBEDDING_MODEL``; e.g.
``OLLAMA_EMBEDDING_MODEL=mxbai-embed-large EMBEDDING_DIMENSION=1024 pytest -m live``.

Only ``test_related_text_scores_higher_than_unrelated`` makes a *semantic* claim, so it
will fail against a stub daemon (``scripts/fake_ollama.py`` answers with position-encoded
vectors, which are deterministic but meaningless). That failure is the test doing its job:
a fake cannot prove embedding quality, and pretending otherwise would hide the one thing
you actually need a real model to demonstrate.
"""

from __future__ import annotations

import math

import pytest

pytestmark = pytest.mark.live

RELATED_PAIR = (
    "Vector databases store embeddings and answer nearest-neighbour queries with an "
    "approximate index such as HNSW.",
    "An HNSW index is a layered graph that trades a little recall for a large speedup "
    "over exact nearest-neighbour search.",
)
UNRELATED_TEXT = "The recipe calls for two eggs, 200 g of flour and a pinch of salt."


async def _probe_or_skip(kind: str) -> dict:
    """
    Reach the daemon; skip (not fail) when it or the model is missing.

    Async on purpose: these tests run on a live event loop (``asyncio_mode=auto``), and
    ``asyncio.run`` inside a running loop raises - the classic "my live test errors
    instead of skipping" trap.
    """
    from app.core.config import settings
    from app.services.providers import ollama as ollama_support

    # Only meaningful when that arm is actually pointed at Ollama. Without this guard a
    # developer running `pytest -m live` with the default auto/offline settings would get
    # an assertion failure about a provider they never asked the test to exercise.
    resolved = settings.resolved_llm_provider() if kind == "chat" else settings.resolved_embedding_provider()
    if resolved != "ollama":
        variable = "LLM_PROVIDER" if kind == "chat" else "EMBEDDING_PROVIDER"
        pytest.skip(
            f"{variable}=ollama is required for the live local tests; run: {variable}=ollama pytest -m live"
        )

    url = settings.ollama_base_url if kind == "chat" else settings.ollama_embedding_url
    model = ollama_support.chat_model() if kind == "chat" else ollama_support.embedding_model()
    try:
        result = await ollama_support.probe(url, use_cache=False, timeout=5.0)
    except Exception as exc:  # a probe must never turn a skip into an error
        pytest.skip(f"cannot probe Ollama at {url}: {exc}")
    if not result["reachable"]:
        pytest.skip(f"no Ollama daemon at {url} - start it with `ollama serve` to run the live local tests")
    if ollama_support.model_is_installed(result, model) is False:
        pytest.skip(f"model {model!r} not installed on {url} - run: ollama pull {model}")
    return {"url": url, "model": model, "result": result}


class TestOllamaEmbeddings:
    async def test_healthcheck_matches_the_column_dimension(self) -> None:
        from app.core.config import settings
        from app.services.embedding.service import create_embedding_provider

        await _probe_or_skip("embedding")
        provider = create_embedding_provider("ollama")
        health = await provider.healthcheck()
        assert health["ok"] is True, health
        assert health["returned_dimension"] == settings.embedding_dimension, (
            "the model's width and the pgvector column must agree"
        )
        assert health["model"] == settings.ollama_embedding_model

    async def test_related_text_scores_higher_than_unrelated(self) -> None:
        """
        The point of paying for an embedding model.

        If cosine similarity between two sentences about the same subject is not
        clearly above an unrelated sentence, retrieval will be noise - and that failure
        is invisible in the code, which is why it belongs in a live test rather than a
        comment.
        """
        from app.services.embedding.service import create_embedding_provider

        await _probe_or_skip("embedding")
        provider = create_embedding_provider("ollama")
        document_a, document_b = await provider.embed_documents(list(RELATED_PAIR))
        (unrelated,) = await provider.embed_documents([UNRELATED_TEXT])
        query = await provider.embed_query(RELATED_PAIR[0])

        def cosine(left: list[float], right: list[float]) -> float:
            return sum(a * b for a, b in zip(left, right, strict=True)) / (
                math.sqrt(sum(a * a for a in left)) * math.sqrt(sum(b * b for b in right)) or 1.0
            )

        # The query IS document_a, so it should be ~1.0 against it and clearly higher
        # against document_b (same topic, different words) than against the recipe.
        same_text = cosine(query, document_a)
        related = cosine(query, document_b)
        off_topic = cosine(query, unrelated)
        assert same_text > 0.99, f"query vs its own text should be ~1.0, got {same_text:.3f}"
        assert related > off_topic + 0.15, (
            f"related={related:.3f} should clearly beat unrelated={off_topic:.3f}"
        )

    async def test_batched_vectors_match_single_calls(self) -> None:
        """
        Position and content must agree across the batch split.

        Asserted as "the vector for text i is the same whether it came from a batch of
        75 or from a call of one", which is the invariant a silent reorder breaks. It
        also holds for a stubbed daemon (identical input -> identical output), so the
        test stays honest about what it checks: alignment, not semantics.
        """
        from app.core.config import settings
        from app.services.embedding.service import create_embedding_provider

        await _probe_or_skip("embedding")
        provider = create_embedding_provider("ollama")
        texts = [
            f"{topic} number {index}, described once so no two inputs are identical."
            for index, topic in enumerate(
                ["vector index", "sourdough", "glaciers", "treaties", "kubernetes"] * 15
            )
        ]
        batched = await provider.embed_documents(texts)
        assert len(batched) == len(texts)
        assert len(batched[0]) == settings.embedding_dimension
        for index in (0, 1, 32, 33, 64, len(texts) - 1):  # across every batch boundary
            alone = await provider.embed_documents([texts[index]])
            assert alone[0] == pytest.approx(batched[index], abs=1e-4), (
                f"position {index} does not match its own text"
            )


class TestOllamaChat:
    async def test_generation_returns_text_and_respects_the_limit(self) -> None:
        from app.core.config import settings
        from app.services.providers.llm import get_chat_model

        await _probe_or_skip("chat")
        model = get_chat_model(max_tokens=24, temperature=0.0)
        result = await model.ainvoke("Answer in five words or fewer: what is a vector index?")
        from app.services.providers.llm import _content_to_text

        text = _content_to_text(result.content).strip()
        assert text, "the model returned no content at all"
        # num_predict is a soft limit for some runtimes, so allow a generous overshoot
        # rather than asserting an exact count - what matters is that it is BOUNDED.
        assert len(text.split()) < 120, f"output limit ignored: {text[:200]!r}"
        assert model.num_ctx == settings.ollama_num_ctx

    async def test_streaming_produces_several_chunks(self) -> None:
        from app.services.providers.llm import get_chat_model

        await _probe_or_skip("chat")
        model = get_chat_model(streaming=True, max_tokens=60)
        pieces = [
            chunk.content async for chunk in model.astream("List three reasons to index documents locally.")
        ]
        assert len(pieces) > 1, "a single chunk means streaming is not actually streaming"
        assert "".join(pieces).strip()

    async def test_healthcheck_reports_the_daemon(self) -> None:
        from app.services.providers.llm import llm_healthcheck

        await _probe_or_skip("chat")
        health = await llm_healthcheck()
        assert health["ok"] is True, health
        assert health["provider"] == "ollama"
        assert str(health["base_url"]).startswith(("http://", "https://"))


@pytest.mark.live
def test_the_daemon_advertises_an_api_version():
    """Cheap end-to-end sanity check that the whole probe path works on a real host."""
    import asyncio

    from app.services.providers import ollama as ollama_support

    result = asyncio.run(ollama_support.probe(use_cache=False, timeout=5.0))
    if not result["reachable"]:
        pytest.skip(f"no Ollama daemon at {result['base_url']}")
    assert result["version"], result
    assert isinstance(result["models"], list)
