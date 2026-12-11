"""
Search endpoints: retrieval without generation.

``POST /api/search`` is the raw hybrid search (no LLM call, no tokens, ~10 ms +
one embedding request). It powers the library's search box and, more importantly,
it is the debugging window into retrieval quality: you cannot tune a RAG system
by reading its answers alone, you have to see what retrieval actually returned and
why (vector score, keyword score, fused rank, matched_by).
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query

from app.api.serializers import hit_payload
from app.core.config import settings
from app.core.exceptions import ValidationError
from app.schemas.document import SearchRequest
from app.services.retrieval.retriever import retrieve

router = APIRouter(prefix="/search", tags=["search"])


@router.post("", summary="Hybrid semantic + keyword search")
async def search(payload: SearchRequest) -> dict[str, Any]:
    query = (payload.query or "").strip()
    if not query:
        raise ValidationError("query must not be blank")

    vector_query = query
    if payload.hyde:
        from app.services.rag.chains import hyde_query

        vector_query = await hyde_query(query)

    outcome = await retrieve(
        query,
        effective_query=query,
        vector_query=vector_query,
        top_k=payload.top_k,
        candidate_k=payload.top_k * 4,
        hybrid=settings.enable_hybrid_search if payload.hybrid is None else payload.hybrid,
        use_reranking=settings.enable_reranking if payload.rerank is None else payload.rerank,
        min_similarity=payload.min_similarity,
        document_ids=[str(d) for d in payload.documents] if payload.documents else None,
        collection_ids=[str(c) for c in payload.collections] if payload.collections else None,
    )
    return {
        "query": query,
        "effective_query": outcome.effective_query,
        "strategy": outcome.strategy,
        "count": len(outcome.hits),
        "timing_ms": outcome.timing.as_dict(),
        "notes": outcome.notes,
        "hits": [hit_payload(hit, query=query) for hit in outcome.hits],
    }


@router.get("", summary="Hybrid search (GET form, for links and quick checks)")
async def search_get(
    q: str = Query(..., min_length=1, max_length=2000, description="Search terms"),
    top_k: int = Query(6, ge=1, le=50),
    include_content: bool = Query(False, description="Return full chunk text too"),
) -> dict[str, Any]:
    outcome = await retrieve(q.strip(), effective_query=q.strip(), top_k=top_k)
    return {
        "query": q,
        "effective_query": outcome.effective_query,
        "strategy": outcome.strategy,
        "count": len(outcome.hits),
        "timing_ms": outcome.timing.as_dict(),
        "notes": outcome.notes,
        "hits": [hit_payload(hit, include_content=include_content, query=q) for hit in outcome.hits],
    }
