"""Model-aware batching: embedding and rerank batches follow the model in use."""
from __future__ import annotations

import pytest

from app.api.routers import documents as documents_router
from app.core.config import settings
from app.services.embedding import service as embedding_service
from app.services.retrieval.rerank import rerank_batch_size


def test_embedding_batch_size_is_clamped_per_model():
    # Local hash embeddings: in-process, so the configured batch is used as-is.
    local = embedding_service.create_embedding_provider("local")
    assert local.batch_size == max(1, settings.embedding_batch_size)

    # Ollama: local server, so a small fixed ceiling regardless of the config number.
    ollama = embedding_service.create_embedding_provider("ollama")
    assert ollama.batch_size == max(1, min(settings.embedding_batch_size, ollama.MAX_BATCH))

    # Gemini: hosted API, capped near its <=100 texts/call limit.
    gemini = pytest.importorskip("app.services.embedding.service", reason="embedding service")
    try:
        provider = embedding_service.create_embedding_provider("gemini")
    except Exception as exc:  # noqa: BLE001 - no key in some environments: skip, don't fail
        pytest.skip(f"gemini embeddings not configurable here: {type(exc).__name__}")
    assert provider.batch_size == max(1, min(settings.embedding_batch_size, 95))
    _ = gemini  # importorskip guard used only for the skip decision


def test_rerank_batch_size_follows_the_reranker_model():
    previous = settings.reranker_model_path
    try:
        settings.reranker_model_path = "reranker_models/ms-marco-MiniLM-L12-v2"
        assert rerank_batch_size() == settings.rerank_cross_encoder_batch == 16
        settings.reranker_model_path = ""  # LLM listwise path
        assert rerank_batch_size() == settings.rerank_llm_candidates
    finally:
        settings.reranker_model_path = previous


def test_reindex_route_is_registered():
    assert any(getattr(route, "path", "").endswith("/reindex") for route in documents_router.router.routes)