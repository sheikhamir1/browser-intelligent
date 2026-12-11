"""
Retrieval maths, citation integrity, retry policy and the offline answer model.

All pure: no database, no network, no API key. These are the pieces that decide
which passages reach the model and whether the model may answer at all, so the
assertions describe *behaviour a user notices* (right passage first, no invented
citations, no hammering a rate-limited provider) rather than internals.
"""

from __future__ import annotations

import asyncio
import math

import pytest

from app.core.retry import RetryableHTTPStatus, await_with_retry, is_retryable, suggested_wait
from app.services.embedding.service import LocalHashEmbeddings, _l2_normalize
from app.services.providers.llm import OfflineExtractiveChatModel
from app.services.rag import service as rag_service
from app.services.rag.chains import normalise_citations
from app.services.rag.service import _normalise_overrides
from app.services.retrieval import retriever as retriever_module
from app.services.retrieval.retriever import RetrievalOutcome, build_context
from app.services.retrieval.search import RetrievedChunk, diversify, fuse_hybrid, reciprocal_rank_fusion


def _chunk(
    cid: str,
    *,
    doc: str = "doc-a",
    rank: int = 1,
    sim: float = 0.5,
    kw: float = 0.0,
    text: str | None = None,
    title: str | None = None,
) -> RetrievedChunk:
    """A hit as the arms produce it: arm-local ``rank`` (1-based) + scores."""
    return RetrievedChunk(
        chunk_id=cid,
        document_id=doc,
        chunk_index=0,
        content=text or f"Unique prose for {cid} about topic {doc} with several words here.",
        heading_path=None,
        title=title or f"Title {doc}",
        url=f"https://example.com/{doc}",
        similarity=sim,
        keyword_score=kw,
        rank=rank,
    )


# --------------------------------------------------------------------------- #
# Reciprocal Rank Fusion
# --------------------------------------------------------------------------- #


class TestFusion:
    def test_agreement_between_arms_beats_a_single_arm(self) -> None:
        vector = [_chunk("v1", rank=1, sim=0.9), _chunk("v2", rank=2, sim=0.8), _chunk("v3", rank=3, sim=0.7)]
        keyword = [_chunk("v2", rank=1, kw=5.0), _chunk("k1", rank=2, kw=4.0), _chunk("v3", rank=3, kw=1.0)]
        fused = fuse_hybrid(vector, keyword)
        by_id = {h.chunk_id: h for h in fused}
        assert by_id["v2"].fused_score > by_id["v1"].fused_score, "both-arms hit must beat vector-only"
        assert by_id["v3"].fused_score > by_id["v1"].fused_score
        assert set(by_id["v2"].how) == {"vector", "keyword"}
        assert by_id["v1"].how == ["vector"]

    def test_rrf_mathematics(self) -> None:
        fused = reciprocal_rank_fusion(
            {"vector": ([_chunk("a", rank=1), _chunk("b", rank=2)], 1.0)}, rrf_k=60
        )
        assert math.isclose(fused[0].fused_score, 1 / 61, rel_tol=1e-9)
        assert math.isclose(fused[1].fused_score, 1 / 62, rel_tol=1e-9)
        assert [h.rank for h in fused] == [1, 2]

    def test_weights_move_the_ranking(self) -> None:
        vector = [_chunk("only-vector", rank=1)]
        keyword = [_chunk("only-keyword", rank=1)]
        neutral = reciprocal_rank_fusion({"vector": (vector, 1.0), "keyword": (keyword, 1.0)})
        assert neutral[0].chunk_id in {"only-vector", "only-keyword"}
        heavy_kw = reciprocal_rank_fusion({"vector": (vector, 1.0), "keyword": (keyword, 4.0)})
        assert heavy_kw[0].chunk_id == "only-keyword"

    def test_best_view_of_a_chunk_is_kept(self) -> None:
        """The same chunk from both arms keeps the *higher* similarity and keyword score."""
        vector = [_chunk("dup", rank=2, sim=0.42)]
        keyword = [_chunk("dup", rank=1, sim=0.10, kw=3.5)]
        fused = fuse_hybrid(vector, keyword)
        assert len(fused) == 1
        assert fused[0].similarity == pytest.approx(0.42)
        assert fused[0].keyword_score == pytest.approx(3.5)

    def test_empty_arms(self) -> None:
        assert fuse_hybrid([], []) == []
        assert [h.chunk_id for h in fuse_hybrid([_chunk("x")], [])] == ["x"]

    def test_top_k_slices(self) -> None:
        hits = [_chunk(f"c{i}", rank=i + 1) for i in range(10)]
        assert len(reciprocal_rank_fusion({"vector": (hits, 1.0)}, top_k=4)) == 4


# --------------------------------------------------------------------------- #
# Floor / cap / duplicate suppression / backfill
# --------------------------------------------------------------------------- #


class TestDiversify:
    @staticmethod
    def _many(doc: str, n: int, *, sim: float = 0.9) -> list[RetrievedChunk]:
        return [
            _chunk(
                f"{doc}-{i}",
                doc=doc,
                rank=i + 1,
                sim=sim,
                text=" ".join(f"{doc} unique passage {i} word{j}" for j in range(40)),
            )
            for i in range(n)
        ]

    def test_cap_applies_when_other_documents_exist(self) -> None:
        hits = self._many("a", 5) + self._many("b", 5, sim=0.8)
        kept = diversify(hits, max_per_document=2, min_similarity=0.0, top_k=4)
        assert sum(1 for h in kept if h.document_id == "a") == 2
        assert sum(1 for h in kept if h.document_id == "b") == 2

    def test_backfill_when_corpus_is_small(self) -> None:
        """One document must still fill the prompt: the cap is diversity, not a quota."""
        kept = diversify(self._many("a", 8), max_per_document=2, min_similarity=0.0, top_k=6)
        assert len(kept) == 6

    def test_similarity_floor_drops_weak_hits(self) -> None:
        hits = [_chunk("good", sim=0.8), _chunk("weak", doc="b", sim=0.1)]
        assert [h.chunk_id for h in diversify(hits, max_per_document=9, min_similarity=0.5, top_k=5)] == [
            "good"
        ]

    def test_exact_keyword_hit_survives_a_low_cosine(self) -> None:
        # Searching "ERR-4021" against a vector-only near-miss must not be filtered out.
        hits = [_chunk("exact", sim=0.05, kw=9.0)]
        assert [h.chunk_id for h in diversify(hits, min_similarity=0.5, top_k=5)] == ["exact"]

    def test_near_duplicates_suppressed_and_citation_moved(self) -> None:
        shared = " ".join(f"sentence {i} of an identical paragraph" for i in range(20))
        hits = [
            _chunk("a-1", doc="a", sim=0.9, text=shared),
            _chunk("b-1", doc="b", rank=2, sim=0.85, text=shared),
        ]
        kept = diversify(hits, max_per_document=3, min_similarity=0.0, top_k=5)
        assert [h.chunk_id for h in kept] == ["a-1"]
        assert any(entry.startswith("deduped:") for entry in kept[0].how)

    def test_citations_contiguous_from_one(self) -> None:
        hits = self._many("a", 4) + self._many("b", 4, sim=0.7)
        kept = diversify(hits, max_per_document=2, min_similarity=0.0, top_k=4)
        assert [h.citation for h in kept] == [1, 2, 3, 4]


# --------------------------------------------------------------------------- #
# Context packing + citation integrity
# --------------------------------------------------------------------------- #


class TestContextAndCitations:
    def test_numbered_blocks_match_citations(self) -> None:
        hits = diversify(
            [_chunk(f"c{i}", doc=f"d{i}", rank=i + 1, sim=0.9 - i / 20) for i in range(5)], top_k=3
        )
        block = build_context(hits)
        assert hits, "fixture should keep at least one passage"
        for hit in hits:
            # The header the model cites from must be built from the same numbers
            # the sources payload advertises.
            assert f"[{hit.citation}] {hit.title}" in block

    def test_budget_drops_the_weakest_not_the_middle_of_a_passage(self) -> None:
        hits = [_chunk(f"c{i}", doc=f"d{i}", rank=i + 1, text=("filler words here " * 300)) for i in range(6)]
        for hit in hits:
            hit.citation = hit.rank
        block = build_context(hits, budget_chars=1200)
        assert "[1]" in block
        assert "[6]" not in block
        assert len(block) <= 1200 + len("filler words here " * 300)  # never cuts mid-passage

    def test_empty(self) -> None:
        assert build_context([]) == ""

    def test_out_of_range_markers_are_dropped(self) -> None:
        cleaned = normalise_citations("A fact [1]. Bogus [7]. Pair [2][9].", 2)
        assert "[7]" not in cleaned and "[9]" not in cleaned
        assert "[1]" in cleaned and "[2]" in cleaned

    def test_valid_list_is_rewritten_compactly(self) -> None:
        assert normalise_citations("combined [1, 2]", 2) == "combined [1,2]"

    def test_zero_sources_leaves_text_alone(self) -> None:
        # Nothing was retrieved, so nothing is citable: markers must not be invented.
        assert normalise_citations("claim [1]", 0) == "claim [1]"

    def test_plain_answer_untouched(self) -> None:
        assert normalise_citations("plain answer", 3) == "plain answer"


# --------------------------------------------------------------------------- #
# Retry policy
# --------------------------------------------------------------------------- #


class TestRetryLogic:
    @pytest.mark.parametrize("code", [408, 409, 425, 429, 500, 502, 503, 504])
    def test_transient_statuses_are_retryable(self, code: int) -> None:
        assert is_retryable(RetryableHTTPStatus(code))

    @pytest.mark.parametrize("code", [400, 401, 403, 404, 422])
    def test_client_errors_are_final(self, code: int) -> None:
        """4xx (except the transient ones) must fail fast: retrying hides a bad key."""
        import httpx

        request = httpx.Request("POST", "https://generativelanguage.googleapis.com/v1beta/x")
        response = httpx.Response(code, request=request, text='{"error": "nope"}')
        assert not is_retryable(httpx.HTTPStatusError("boom", request=request, response=response))

    def test_message_detection(self) -> None:
        assert is_retryable(Exception("Error 429: Too Many Requests"))
        assert is_retryable(Exception("Resource has been exhausted (e.g. check quota)"))
        assert is_retryable(Exception("Deadline exceeded"))
        assert not is_retryable(Exception("API key not valid. Please pass a valid API key."))

    def test_suggested_wait_reads_retry_after(self) -> None:
        assert suggested_wait(Exception("something else")) is None
        assert isinstance(suggested_wait(RetryableHTTPStatus(429, '{"retryDelay":"3.5s"}')), float)

    def test_suggested_wait_reads_retry_after_header(self) -> None:
        # The standard HTTP header must win over a body-embedded delay, so a site's
        # 429 is waited out as long as it actually asked.
        exc = RetryableHTTPStatus(429, '{"retryDelay":"1s"}', {"Retry-After": "7"})
        assert suggested_wait(exc) == 7.0

    def test_await_with_retry_succeeds_after_transient_failures(self) -> None:
        calls = {"n": 0}

        async def flaky() -> str:
            calls["n"] += 1
            if calls["n"] < 3:
                raise RetryableHTTPStatus(503)
            return "ok"

        assert asyncio.run(await_with_retry(flaky, attempts=4, base_delay=0.001, max_delay=0.002)) == "ok"
        assert calls["n"] == 3

    def test_await_with_retry_gives_up_on_permanent_errors(self) -> None:
        calls = {"n": 0}

        async def broken() -> str:
            calls["n"] += 1
            raise ValueError("bad request")

        from app.core.exceptions import ProviderError

        with pytest.raises(ProviderError, match="not retryable"):
            asyncio.run(await_with_retry(broken, attempts=5, base_delay=0.001))
        assert calls["n"] == 1, "a non-retryable error must fail on the first attempt"

    def test_await_with_retry_raises_after_exhausting(self) -> None:
        async def always_down() -> str:
            raise RetryableHTTPStatus(429)

        from app.core.exceptions import ProviderError

        with pytest.raises(ProviderError):
            asyncio.run(await_with_retry(always_down, attempts=2, base_delay=0.001))


# --------------------------------------------------------------------------- #
# Keyless mode: the pipeline must stay honest without a model
# --------------------------------------------------------------------------- #


class TestOfflineAndLocalProviders:
    def _prompt(self, question: str, context: str) -> list[dict[str, str]]:
        """
        Use the *production* template on purpose.

        The offline model re-parses the assembled prompt (it has no structured
        tool call to lean on), so a hand-written prompt shape here would let the
        parser and ``ANSWER_TEMPLATE`` drift apart unnoticed - which is exactly the
        kind of bug that shows up only for keyless users.
        """
        from app.services.rag.prompts import ANSWER_TEMPLATE

        return [
            {"role": "system", "content": "Answer only from the provided passages."},
            {"role": "user", "content": ANSWER_TEMPLATE.format(context=context, question=question)},
        ]

    def test_extractive_answer_cites_the_passage_it_used(self) -> None:
        hits = [
            RetrievedChunk(
                chunk_id="c1",
                document_id="d1",
                chunk_index=0,
                content="pgvector enables hybrid search by combining dense vectors with Postgres full-text search.",
                heading_path="Features",
                title="pgvector docs",
                url="https://ex/pg",
                citation=1,
                rank=1,
            ),
            RetrievedChunk(
                chunk_id="c2",
                document_id="d2",
                chunk_index=0,
                content="The capital of France is Paris and the tower is iron.",
                heading_path=None,
                title="Geography",
                url="https://ex/fr",
                citation=2,
                rank=2,
            ),
        ]
        answer = (
            OfflineExtractiveChatModel()
            .invoke(self._prompt("what is hybrid search in pgvector?", build_context(hits)))
            .content
        )
        assert "[1]" in answer, "the extractive answer must carry the citation of the passage it quoted"
        assert "pgvector" in answer
        assert "[2]" not in answer, "the irrelevant passage must not be quoted"
        assert "Offline preview" in answer, "the output must declare that no LLM was used"

    def test_refuses_when_nothing_was_retrieved(self) -> None:
        answer = OfflineExtractiveChatModel().invoke(self._prompt("who won the 1998 final?", "")).content
        lowered = answer.lower()
        assert "could not find" in lowered or "no relevant material" in lowered
        assert "[" not in answer.replace("[1]", ""), "must not fabricate citations"

    def test_local_embeddings_are_deterministic_and_normalised(self) -> None:
        provider = LocalHashEmbeddings()
        a = provider.embed_sync("vector databases are useful")
        b = provider.embed_sync("vector databases are useful")
        assert a == b
        assert len(a) == provider.dimension
        assert math.isclose(math.sqrt(sum(x * x for x in a)), 1.0, rel_tol=1e-6)

    def test_local_embeddings_rank_shared_vocabulary_higher(self) -> None:
        provider = LocalHashEmbeddings()

        def dot(x, y):
            return sum(i * j for i, j in zip(x, y, strict=True))

        query = provider.embed_sync("how do vector databases index embeddings")
        near = provider.embed_sync("vector database indexing stores embedding vectors")
        far = provider.embed_sync("recipe for a chocolate cake with berries")
        assert dot(query, near) > dot(query, far)

    def test_l2_normalize_edge_cases(self) -> None:
        assert _l2_normalize([0.0, 0.0]) == [0.0, 0.0], "zero vectors must not divide by zero"
        assert math.isclose(math.hypot(*_l2_normalize([3.0, 4.0])), 1.0)


# --------------------------------------------------------------------------- #
# per-question override spelling (ChatRequest.retrieval vs ConversationUpdate)
# --------------------------------------------------------------------------- #


class TestOverrideNormalisation:
    """
    Two spellings of the same knobs exist by design (documented in
    ``frontend/src/lib/overrides.js``): the per-question bag uses
    ``hybrid``/``rerank``/``rewrite_query``, the stored thread bag uses
    ``enable_hybrid_search``/``enable_reranking``/``enable_query_rewrite``.
    They meet in ``rag.service._prepare``; if the translation drops out, every
    UI toggle becomes a silent no-op - exactly the class of bug this guards.
    """

    def test_question_spelling_is_translated(self) -> None:
        out = _normalise_overrides({"hybrid": False, "rerank": True, "rewrite_query": False, "top_k": 4})
        assert out == {
            "enable_hybrid_search": False,
            "enable_reranking": True,
            "enable_query_rewrite": False,
            "top_k": 4,
        }

    def test_stored_spelling_passes_through_untouched(self) -> None:
        stored = {"enable_hybrid_search": False, "candidate_k": 30, "min_similarity": 0.4}
        assert _normalise_overrides(dict(stored)) == stored

    def test_false_is_preserved_not_dropped(self) -> None:
        # The classic falsy bug: `or`-style merges would turn "off" back into
        # the server default, which is the whole reason these are .get() lookups.
        assert _normalise_overrides({"hybrid": False})["enable_hybrid_search"] is False

    def test_per_question_value_wins_on_duplicate(self) -> None:
        out = _normalise_overrides({"hybrid": True, "enable_hybrid_search": False})
        assert out["enable_hybrid_search"] is True
        assert "hybrid" not in out


# --------------------------------------------------------------------------- #
# explicit chunk scope ("use only these passages")
# --------------------------------------------------------------------------- #


class TestChunkScope:
    @staticmethod
    def _hit(chunk_id: str = "c33") -> RetrievedChunk:
        return RetrievedChunk(
            chunk_id=chunk_id,
            document_id="d1",
            chunk_index=32,
            content="The Industrial Revolution began in Britain.",
            heading_path="Causes",
            title="Industrial Revolution",
            url="https://example.test/ir",
        )

    async def test_selected_chunks_are_returned_verbatim_and_ranked(self, monkeypatch) -> None:
        hit = self._hit()
        seen: dict[str, list[str]] = {}

        def fake_chunks_by_ids(_engine, chunk_ids, **_kwargs):
            seen["chunk_ids"] = list(chunk_ids)
            return [hit]

        monkeypatch.setattr(retriever_module.kb_search, "chunks_by_ids", fake_chunks_by_ids)

        # Two ids were requested, one exists: the caller must be told about the gap,
        # but the hit that does exist must keep its order and become citation [1].
        outcome = await retriever_module.retrieve("anything", engine=object(), chunk_ids=["c33", "gone"])

        assert seen["chunk_ids"] == ["c33", "gone"]
        assert outcome.strategy == "selected"
        assert outcome.hits == [hit]
        assert (hit.rank, hit.citation, hit.how) == (1, 1, ["selected"])
        assert "scoped to 1 selected chunk(s)" in outcome.notes[0]
        assert "1 selected chunk(s) were missing or not searchable" in " ".join(outcome.notes)

    async def test_explicit_chunk_scope_skips_routing_and_forces_retrieval(self, monkeypatch) -> None:
        async def fail_route(*_args, **_kwargs):
            raise AssertionError("adaptive routing must not run for an explicit chunk scope")

        captured: dict[str, object] = {}
        outcome = RetrievalOutcome(query="hello", effective_query="hello", strategy="selected")

        async def fake_retrieve(question, **kwargs):
            captured["question"] = question
            captured.update(kwargs)
            return outcome

        monkeypatch.setattr(rag_service.chains, "route_query", fail_route)
        monkeypatch.setattr(rag_service, "retrieve", fake_retrieve)

        ctx = await rag_service._prepare("hello", None, None, ["c33"], None, None, True)

        assert captured["chunk_ids"] == ["c33"]
        assert captured["document_ids"] is None
        assert ctx.mode == "retrieve"
        assert ctx.outcome is outcome
