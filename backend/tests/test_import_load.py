"""Import-load hardening regressions (2026-12-06 user report):

* Ollama healthcheck must never live-embed (it queued behind hundreds of real
  chunks and made /api/health hang for 20s+ during a 300-bookmark import).
* cached_probe is single-flight per key.
* Jobs are born pending and only flip to running when the 2-wide embedding
  gate picks them up — no more 300 "running at 0%" zombies.
"""

from __future__ import annotations

import asyncio

import pytest


def test_ollama_healthcheck_does_not_live_embed():
    from app.services.embedding.service import OllamaEmbeddingsProvider

    provider = OllamaEmbeddingsProvider.__new__(OllamaEmbeddingsProvider)
    provider.model = "bge-m3:latest"
    provider.base = "http://127.0.0.1:11434"
    provider.dimension = 1024
    provider._prefixes = ("", "")

    class _Support:
        async def probe(self, base):  # noqa: ANN001 - test stub
            return {"reachable": True, "models": ["bge-m3:latest"], "version": "0.0-test", "detail": "up"}

        def model_is_installed(self, probe, model):  # noqa: ANN001 - test stub
            return True

    provider._support = _Support()

    async def _boom(text):  # must never be called by the healthcheck
        raise AssertionError("healthcheck must not live-embed")

    provider.embed_query = _boom  # type: ignore[method-assign]

    result = asyncio.run(provider.healthcheck())
    assert result["ok"] is True
    assert "model installed" in result["detail"]


def test_cached_probe_is_single_flight():
    from app.api.routers.health import cached_probe, clear_probe_cache

    clear_probe_cache()
    calls = 0

    async def factory():
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return {"ok": True, "calls": calls}

    async def main():
        results = await asyncio.gather(*(cached_probe("test-key", factory) for _ in range(5)))
        return results

    results = asyncio.run(main())
    assert calls == 1
    assert all(r["calls"] == 1 for r in results)
    clear_probe_cache()


def test_create_job_starts_pending(engine):
    from sqlalchemy.orm import Session

    from app.models import Document
    from app.services import documents as document_repo

    with Session(engine) as session:
        doc = Document(url="https://example.com/gate-probe", normalized_url="https://example.com/gate-probe", title="Gate probe")
        session.add(doc)
        session.flush()
        job = document_repo.create_job(session, doc, total_chunks=2)
        assert job.status == "pending"
        session.rollback()


def test_embedding_gate_limits_concurrent_jobs(client, clean_tables, monkeypatch):
    from app.core.config import settings
    from app.services.ingestion import pipeline

    state = {"active": 0, "peak": 0}

    class _StubProvider:
        name = "stub:test"
        batch_size = 32
        dimension = settings.embedding_dimension

        async def embed_documents(self, texts, titles=None):
            state["active"] += 1
            state["peak"] = max(state["peak"], state["active"])
            await asyncio.sleep(0.25)
            state["active"] -= 1
            return [[0.01] * settings.embedding_dimension for _ in texts]

        async def embed_query(self, text):
            return [0.01] * settings.embedding_dimension

        async def healthcheck(self):
            return {"ok": True}

    async def _fake_provider():
        return _StubProvider()

    monkeypatch.setattr(pipeline, "get_embedding_provider", _fake_provider)
    monkeypatch.setattr(pipeline, "_log_gpu_status", lambda *a, **k: asyncio.sleep(0))

    # Prepare directly (no auto-scheduling from the HTTP layer) so the only
    # embedding work in flight is the gated jobs scheduled below.
    prepared = []
    for i in range(3):
        result = pipeline.prepare_document(
            url=f"note://gate-{i}",
            title=f"Gate {i}",
            text=f"Gate probe document {i}. " + ("Readable body text follows here. " * 8),
            source="manual",
        )
        assert result.job_id and result.document_id
        prepared.append((result.job_id, result.document_id))

    async def main():
        tasks = [pipeline.schedule_embedding_job(job_id, doc_id) for job_id, doc_id in prepared]
        await asyncio.gather(*tasks)

    asyncio.run(main())
    assert state["peak"] <= 2
    jobs = client.get("/api/ingest/jobs", params={"limit": 5}).json()
    statuses = {item["status"] for item in jobs["items"]}
    assert statuses == {"completed"}


def test_ollama_query_embedding_bypasses_batch_queue():
    """Chat/search query embeds use their own lane: during a bulk import they
    must not wait behind every queued batch (observed >240s chat hang)."""
    from cachetools import TTLCache

    from app.services.embedding.service import OllamaEmbeddingsProvider

    provider = OllamaEmbeddingsProvider.__new__(OllamaEmbeddingsProvider)
    provider.model = "bge-m3:latest"
    provider.base = "http://127.0.0.1:11434"
    provider.dimension = 3
    provider._prefixes = ("", "")
    provider._batch_size = 32
    provider._max_retries = 1
    provider._query_cache = TTLCache(maxsize=16, ttl=60)

    async def main():
        provider._semaphore = asyncio.Semaphore(1)
        provider._query_semaphore = asyncio.Semaphore(1)
        provider._bound_loop = asyncio.get_running_loop()
        release = asyncio.Event()

        class _FakeClient:
            async def aembed_documents(self, texts):
                if any("BLOCK" in t for t in texts):
                    await release.wait()
                return [[0.1, 0.2, 0.3] for _ in texts]

        provider._client = _FakeClient()
        batch1 = asyncio.create_task(provider.embed_documents(["BLOCK first"]))
        batch2 = asyncio.create_task(provider.embed_documents(["queued second"]))
        await asyncio.sleep(0.1)  # let batch1 take the batch lane, batch2 queue
        vector = await asyncio.wait_for(provider.embed_query("a user question"), timeout=3)
        assert len(vector) == 3
        release.set()
        await asyncio.gather(batch1, batch2)

    asyncio.run(main())
