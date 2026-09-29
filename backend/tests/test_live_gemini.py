"""
Tests that hit the **real Gemini API**.

Marked ``live`` and skipped automatically when no key is configured, so the
default ``pytest`` run stays offline and free while CI (or a developer with a
key) can still run the only tests that verify provider behaviour itself:
dimensionality, unit norm, task-type asymmetry, and - most importantly - that a
multi-batch request returns vectors *in input order*. A silent reordering would
store one document's embedding on another document's chunk, which corrupts the
index in a way no other test would notice.

Run with:  EMBEDDING_PROVIDER=gemini pytest -m live
(the provider is pinned to `local` by conftest so the default run stays offline, which is
why the plain `-m live` invocation skips these by design.)
"""

from __future__ import annotations

import math

import pytest

pytestmark = pytest.mark.live


@pytest.fixture(scope="module")
def provider_or_skip():
    """
    The real provider, or a skip.

    Deliberately *not* async: a module-scoped fixture that calls ``asyncio.run``
    would close its loop and leave the singleton bound to a dead loop, so the
    function-scoped test loops below would fail with "Event loop is closed".
    """
    from app.core.config import settings
    from app.services.embedding.service import create_embedding_provider

    if not (settings.embedding_api_key or settings.google_api_key):
        pytest.skip("no GOOGLE_API_KEY / EMBEDDING_API_KEY configured")
    if settings.embedding_provider in {"local", ""}:
        pytest.skip("EMBEDDING_PROVIDER=local - nothing live; run: EMBEDDING_PROVIDER=gemini pytest -m live")
    return create_embedding_provider()


DISTINCT_TEXTS = [
    "The mitochondria is the powerhouse of the cell and produces ATP.",
    "Quarterly revenue rose twelve percent while operating margins contracted.",
    "Kubernetes pods are scheduled onto nodes by the default scheduler.",
    "Impressionist painters studied light with short visible brush strokes.",
    "The treaty ended the war and redrew the borders of three empires.",
    "Rust's borrow checker prevents data races at compile time.",
    "Glaciers carved U-shaped valleys across the alpine landscape.",
    "Quantum error correction encodes one logical qubit into many physical ones.",
    "Sourdough starters need a daily feed of flour and water to stay active.",
]


class TestGeminiEmbeddings:
    async def test_healthcheck_reports_the_configured_dimension(self, provider_or_skip) -> None:
        from app.core.config import settings

        health = await provider_or_skip.healthcheck()
        assert health["dimension"] == settings.embedding_dimension
        assert len(health["model"]) > 0

    async def test_order_is_preserved_across_concurrent_batches(self, provider_or_skip) -> None:
        """Batching must not permute results (each vector belongs to its own chunk)."""
        provider = provider_or_skip
        provider._batch_size = 3  # 9 texts -> 3 batches issued concurrently
        batched = await provider.embed_documents(DISTINCT_TEXTS)
        assert len(batched) == len(DISTINCT_TEXTS)

        solo = [(await provider.embed_documents([text]))[0] for text in DISTINCT_TEXTS]
        cosine = lambda a, b: sum(x * y for x, y in zip(a, b, strict=True))  # noqa: E731
        diagonal = [cosine(b, s) for b, s in zip(batched, solo, strict=True)]
        assert min(diagonal) > 0.999, f"vectors shifted relative to their inputs: {diagonal}"
        # Sanity: the texts really are distinguishable, otherwise the check above
        # would pass for a permuted list too.
        neighbours = [cosine(batched[0], solo[i]) for i in (1, 2, 3)]
        assert max(neighbours) < 0.95, "test corpus is not distinct enough to detect reordering"

    async def test_vectors_are_unit_norm(self, provider_or_skip) -> None:
        provider = provider_or_skip
        vectors = await provider.embed_documents(DISTINCT_TEXTS[:4])
        for vector in vectors:
            assert math.isclose(math.sqrt(sum(x * x for x in vector)), 1.0, rel_tol=1e-3)

    async def test_query_and_document_task_types_are_not_interchangeable(self, provider_or_skip) -> None:
        """
        Retrieval quality depends on asymmetric embedding: the query is embedded with
        ``RETRIEVAL_QUERY`` and documents with ``RETRIEVAL_DOCUMENT``. If a provider
        change made both calls identical, this test says so out loud.
        """
        provider = provider_or_skip
        text = DISTINCT_TEXTS[0]
        as_document = (await provider.embed_documents([text]))[0]
        as_query = await provider.embed_query(text)
        cosine = sum(x * y for x, y in zip(as_document, as_query, strict=True))
        assert cosine < 0.9999, "task_type is being ignored by the provider"
