"""
Retrieval orchestration: embed -> hybrid search -> fuse -> rerank -> diversify.

:class:`KnowledgeBaseRetriever` is a real LangChain ``BaseRetriever``, so the
retriever can be composed into any LCEL chain (and reused by the search API).
The async path is the only one implemented, because embedding is an awaitable -
``get_relevant_documents()`` (sync) raises with a pointer to ``aget_...``.
"""

from __future__ import annotations

import time
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from langchain_core.callbacks import AsyncCallbackManagerForRetrieverRun
from langchain_core.documents import Document as LCDocument
from langchain_core.retrievers import BaseRetriever
from pydantic import ConfigDict, Field
from sqlalchemy.engine import Engine

from app.core.config import settings
from app.core.logging import get_logger, log_data
from app.db.database import get_engine
from app.services.embedding.service import get_embedding_provider
from app.services.retrieval import rerank as kb_rerank
from app.services.retrieval import search as kb_search
from app.utils.text import truncate

logger = get_logger(__name__)


@dataclass
class RetrievalOutcome:
    """Everything the caller needs to answer *and* to explain the answer."""

    query: str
    #: query actually embedded (may be the rewritten standalone form)
    effective_query: str
    hits: list[kb_search.RetrievedChunk] = field(default_factory=list)
    rewritten: bool = False
    timing: kb_search.SearchTiming = field(default_factory=kb_search.SearchTiming)
    notes: list[str] = field(default_factory=list)
    strategy: str = "hybrid"
    #: Scope the answer was retrieved under: list of {id, name, document_count}.
    #: Empty when the corpus was searched whole. Used to tell the model what the
    #: user asked about, so it can describe the slice instead of refusing.
    collection_scope: list[dict[str, Any]] = field(default_factory=list)

    @property
    def found(self) -> bool:
        return bool(self.hits)

    @property
    def low_confidence(self) -> bool:
        """True when the similarity floor dropped every candidate and the answer
        is grounded on weak fallback hits rather than strong semantic matches."""
        return "similarity floor dropped every candidate" in " ".join(self.notes)

    def context(self, *, budget_chars: int | None = None) -> str:
        return build_context(self.hits, budget_chars=budget_chars, collection_scope=self.collection_scope)

    def sources(self) -> list[dict[str, Any]]:
        """Citation payloads persisted with the message and sent to the UI."""
        return [
            {
                "citation": hit.citation or hit.rank,
                "document_id": hit.document_id,
                "chunk_id": hit.chunk_id,
                "chunk_index": hit.chunk_index,
                "title": hit.title,
                "url": hit.url,
                "heading_path": hit.heading_path,
                "similarity": round(hit.similarity, 4),
                "keyword_score": round(hit.keyword_score, 4),
                "fused_score": round(hit.fused_score, 6),
                "matched_by": hit.how,
                "rerank_score": hit.rerank_score,
                "snippet": hit.snippet(self.effective_query),
            }
            for hit in self.hits
        ]

    def debug_payload(self) -> dict[str, Any]:
        return {
            "effective_query": self.effective_query,
            "rewritten": self.rewritten,
            "strategy": self.strategy,
            "hit_count": len(self.hits),
            "low_confidence": self.low_confidence,
            "timing_ms": self.timing.as_dict(),
            "notes": self.notes,
            "collection_scope": self.collection_scope,
            "candidates": [
                {
                    "title": hit.title,
                    "rank": hit.rank,
                    "similarity": round(hit.similarity, 4),
                    "keyword_score": round(hit.keyword_score, 4),
                    "fused": round(hit.fused_score, 6),
                    "how": hit.how,
                }
                for hit in self.hits
            ],
        }


class KnowledgeBaseRetriever(BaseRetriever):
    """LangChain retriever over the pgvector knowledge base (hybrid by default)."""

    # Non-pydantic-typed attributes are declared explicitly.
    engine: Engine = Field(default_factory=get_engine)
    top_k: int = Field(default_factory=lambda: settings.top_k_results)
    candidate_k: int = Field(default_factory=lambda: settings.retrieval_candidate_k)
    hybrid: bool = Field(default_factory=lambda: settings.enable_hybrid_search)
    diversify_hits: bool = True
    #: Restrict retrieval to a subset of documents (per-document Q&A, folders).
    document_ids: Sequence[str] | None = None
    #: Restrict retrieval to these collections (the Library's filing target).
    collection_ids: Sequence[str] | None = None
    #: Use exactly these chunks, bypassing ranking (retrieval-lab selection).
    chunk_ids: Sequence[str] | None = None
    min_similarity: float = Field(default_factory=lambda: settings.min_similarity)
    max_chunks_per_document: int = Field(default_factory=lambda: settings.max_chunks_per_document)

    model_config = ConfigDict(arbitrary_types_allowed=True)

    async def _aget_relevant_documents(
        self, query: str, *, run_manager: AsyncCallbackManagerForRetrieverRun
    ) -> list[LCDocument]:
        outcome = await retrieve(
            query,
            engine=self.engine,
            top_k=self.top_k,
            candidate_k=self.candidate_k,
            hybrid=self.hybrid,
            document_ids=self.document_ids,
            collection_ids=self.collection_ids,
            chunk_ids=self.chunk_ids,
            min_similarity=self.min_similarity,
            max_chunks_per_document=self.max_chunks_per_document,
        )
        return [
            LCDocument(
                page_content=hit.retrieval_text if hasattr(hit, "retrieval_text") else hit.content,
                metadata={
                    "document_id": hit.document_id,
                    "chunk_id": hit.chunk_id,
                    "chunk_index": hit.chunk_index,
                    "title": hit.title,
                    "url": hit.url,
                    "heading_path": hit.heading_path,
                    "similarity": hit.similarity,
                    "fused_score": hit.fused_score,
                    "citation": hit.citation or hit.rank,
                },
            )
            for hit in outcome.hits
        ]

    def _get_relevant_documents(self, query: str, *, run_manager: Any = None) -> list[LCDocument]:
        raise NotImplementedError(
            "KnowledgeBaseRetriever is async-only (query embedding awaits the provider). "
            "Use `await retriever.aget_relevant_documents(query)` or `await retriever.ainvoke(query)`."
        )


# --------------------------------------------------------------------------- #
# main entry point
# --------------------------------------------------------------------------- #


async def retrieve(
    query: str,
    *,
    engine: Engine | None = None,
    top_k: int | None = None,
    candidate_k: int | None = None,
    hybrid: bool | None = None,
    use_reranking: bool | None = None,
    document_ids: Sequence[str] | None = None,
    collection_ids: Sequence[str] | None = None,
    chunk_ids: Sequence[str] | None = None,
    min_similarity: float | None = None,
    max_chunks_per_document: int | None = None,
    effective_query: str | None = None,
    vector_query: str | None = None,
    collection_scope: Sequence[dict[str, Any]] | None = None,
) -> RetrievalOutcome:
    """
    Retrieve the chunks that should ground an answer.

    ``effective_query`` is the (possibly history-rewritten) question used for
    embedding and search, while ``query`` stays the user's original wording - so
    source snippets are cut around what the user actually typed.
    ``vector_query`` (HyDE, U-RAG-04) replaces only the embedding input; the
    keyword arm and snippets keep using ``effective_query``.
    ``collection_ids`` restricts retrieval to those collections (intersected with
    ``document_ids`` when both are given), so a question can be asked of a named
    slice of the corpus instead of all of it.
    """
    engine = engine or get_engine()

    # Explicit chunk selection ("only these passages"): the user already chose the
    # context, so neither ranking nor the similarity floor may drop or reorder it.
    # Skipping the query embedding also keeps this path cheap and deterministic.
    if chunk_ids:
        started = time.perf_counter()
        hits = kb_search.chunks_by_ids(engine, chunk_ids)
        for index, hit in enumerate(hits, start=1):
            hit.rank = index
            hit.citation = index
            hit.how = ["selected"]
        timing = kb_search.SearchTiming(total_ms=(time.perf_counter() - started) * 1000)
        notes = [f"scoped to {len(hits)} selected chunk(s); ranking skipped by request"]
        missing = len(chunk_ids) - len(hits)
        if missing > 0:
            notes.append(f"{missing} selected chunk(s) were missing or not searchable")
        logger.info(
            "retrieval complete (selected chunks)",
            extra=log_data(chunks=len(hits), ms=round(timing.total_ms, 1)),
        )
        return RetrievalOutcome(
            query=query,
            effective_query=(effective_query or query).strip(),
            hits=hits,
            timing=timing,
            notes=notes,
            strategy="selected",
            collection_scope=list(collection_scope or []),
        )

    # Remember whether the caller named a threshold: an explicit value is an
    # instruction, the configured default is a convenience (see the fallback below).
    floor_explicit = min_similarity is not None
    top_k = top_k or settings.top_k_results
    candidate_k = candidate_k or settings.retrieval_candidate_k
    hybrid = settings.enable_hybrid_search if hybrid is None else hybrid
    use_reranking = settings.enable_reranking if use_reranking is None else use_reranking
    search_query = (effective_query or query).strip()
    timing = kb_search.SearchTiming()
    notes: list[str] = []
    if collection_ids:
        notes.append(f"scoped to {len(collection_ids)} collection(s)")
    if document_ids:
        notes.append(f"scoped to {len(document_ids)} document(s)")
    started = time.perf_counter()

    provider = await get_embedding_provider()
    try:
        query_vector = await provider.embed_query(vector_query or search_query)
    except Exception as exc:
        logger.error("query embedding failed", extra=log_data(error=str(exc)[:300]))
        raise

    # --- vector arm -----------------------------------------------------------
    t0 = time.perf_counter()
    vector_hits = kb_search.vector_search(
        engine, query_vector, k=candidate_k, documents=document_ids, collections=collection_ids
    )
    timing.vector_ms = (time.perf_counter() - t0) * 1000

    # --- keyword arm ----------------------------------------------------------
    keyword_hits: list[kb_search.RetrievedChunk] = []
    if hybrid:
        t0 = time.perf_counter()
        keyword_hits = kb_search.keyword_search(
            engine, search_query, k=candidate_k, documents=document_ids, collections=collection_ids
        )
        timing.keyword_ms = (time.perf_counter() - t0) * 1000
        notes.append(f"hybrid: {len(vector_hits)} vector + {len(keyword_hits)} keyword candidates")
    else:
        notes.append("vector-only retrieval (hybrid disabled)")

    # --- fusion ---------------------------------------------------------------
    t0 = time.perf_counter()
    if hybrid and keyword_hits:
        fused = kb_search.fuse_hybrid(vector_hits, keyword_hits)
    else:
        # Single-arm path: synthesise the same RRF score so downstream ranking,
        # thresholds and the "matched_by" badge behave identically either way.
        fused = vector_hits
        for index, hit in enumerate(fused, start=1):
            hit.rank = index
            hit.fused_score = 1.0 / (settings.rrf_k + index)
            hit.how = ["vector"]
    timing.fuse_ms = (time.perf_counter() - t0) * 1000

    # --- rerank (optional) ----------------------------------------------------
    if use_reranking and fused:
        t0 = time.perf_counter()
        try:
            if settings.reranker_model_path:
                fused = kb_rerank.rerank_with_cross_encoder(
                    search_query, fused, top_n=top_k * 2
                )
                if any(hit.rerank_score is not None for hit in fused):
                    notes.append("local cross-encoder rerank applied")
                else:
                    notes.append("local cross-encoder rerank returned no scores")
            else:
                fused = await kb_rerank.rerank_with_llm(search_query, fused, top_n=top_k * 2)
                if any(hit.rerank_score is not None for hit in fused):
                    notes.append("LLM listwise rerank applied")
                else:
                    notes.append("LLM rerank returned no scores")
        except Exception as exc:  # noqa: BLE001 - rerank is an optimisation, never fatal
            logger.warning("reranking failed; keeping fusion order", extra=log_data(error=str(exc)[:200]))
            notes.append(f"rerank skipped ({type(exc).__name__})")
        timing.rerank_ms = (time.perf_counter() - t0) * 1000

    # --- diversity + thresholds ----------------------------------------------
    hits = (
        kb_search.diversify(
            fused,
            max_per_document=max_chunks_per_document,
            min_similarity=min_similarity,
            top_k=top_k,
        )
        if fused
        else []
    )

    if not hits and fused and not floor_explicit:
        # A strict floor on a small corpus can return nothing at all; degrade
        # gracefully to the best available candidates rather than answering
        # "not enough information" when something usable was found.
        #
        # Only for the *default* threshold: when a caller passes min_similarity
        # explicitly (a search filter, or "only answer if you are confident"),
        # honouring it is the whole point of the parameter - quietly returning the
        # rejected rows makes the API lie.
        notes.append("similarity floor dropped every candidate; falling back to top fused hits")
        hits = fused[:top_k]
        for index, hit in enumerate(hits, start=1):
            hit.citation = index
    elif not hits and fused and floor_explicit:
        notes.append("no candidate met the requested similarity threshold")

    timing.total_ms = (time.perf_counter() - started) * 1000
    logger.info(
        "retrieval complete",
        extra=log_data(
            query=truncate(search_query, 90),
            hits=len(hits),
            vector=len(vector_hits),
            keyword=len(keyword_hits),
            ms=round(timing.total_ms, 1),
        ),
    )
    return RetrievalOutcome(
        query=query,
        effective_query=search_query,
        hits=hits,
        timing=timing,
        notes=notes,
        strategy="hybrid+rerank" if (hybrid and use_reranking) else ("hybrid" if hybrid else "vector"),
        collection_scope=list(collection_scope or []),
    )


# --------------------------------------------------------------------------- #
# context assembly
# --------------------------------------------------------------------------- #


def build_context(
    hits: Sequence[kb_search.RetrievedChunk],
    *,
    budget_chars: int | None = None,
    collection_scope: Sequence[dict[str, Any]] | None = None,
) -> str:
    """
    Pack retrieved chunks into the prompt, highest score first, under a budget.

    Each passage is prefixed with ``[n]`` so the model can cite it, plus its
    document/section breadcrumb so it can attribute precisely. Budget is in
    characters (≈4 chars/token) and enforced by *dropping the weakest passage*,
    which is the safe direction: truncating inside a passage breaks the sentence
    the answer would quote.

    When a collection scope is active, a short preamble is prepended so the model
    knows what slice of the corpus it is answering from - without it a question
    like "what is inside my collection?" has no way to be answered, because the
    collection's name and membership never appear in any passage.
    """
    budget = budget_chars or (settings.context_token_budget * 4)
    used = 0
    parts: list[str] = []
    for hit in hits:
        label = hit.title
        if hit.heading_path:
            label = f"{label} › {hit.heading_path}"
        header = f"[{hit.citation or hit.rank}] {label}"
        body = hit.content
        block = f"{header}\n{body}"
        cost = len(block) + 2
        if parts and used + cost > budget:
            logger.debug(
                "context budget reached; dropping weaker chunks", extra=log_data(used=used, budget=budget)
            )
            break
        parts.append(block)
        used += cost
    body = "\n\n---\n\n".join(parts)
    if collection_scope:
        names = ", ".join(
            f'"{entry.get("name", entry.get("id"))}" ({entry.get("document_count", 0)} documents)'
            for entry in collection_scope
        )
        preamble = (
            f"[Scope] You are answering only from the user's collection(s): {names}. "
            "The numbered passages below come from those collections. "
            "If asked what is inside a collection, name the documents and passages you "
            "were actually given, state the collection's document count, and say plainly "
            "that you can only enumerate what you retrieved - not necessarily every "
            "member. Do not claim to have read the whole collection."
        )
        return f"{preamble}\n\n{body}" if body else preamble
    return body
