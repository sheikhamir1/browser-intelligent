"""
Collection-scoped retrieval (U-RAG-06c).

The feature the retrieval lab and chat needed once the corpus outgrew "ask
everything": restrict what retrieval may *see* to one or more collections, so a
question about a named slice of the library does not drown in the rest of it.

Covered here:

1. the SQL filter itself - shape, params, malformed-id handling (pure unit, no DB);
2. ``POST /api/search`` with ``collections`` - hits come only from the scoped
   collections, an empty scope still means the whole corpus, and collection and
   document scope compose (an intersection, not either/or);
3. ``POST /api/chat`` with ``collection_ids`` - the sources cited by the answer
   come only from the scoped collections.
"""

from __future__ import annotations

import time
import uuid

import pytest

from app.services.retrieval.search import _doc_filter

pytestmark = pytest.mark.usefixtures("clean_tables")


# --------------------------------------------------------------------------- #
# the filter itself
# --------------------------------------------------------------------------- #


class TestCollectionFilter:
    def test_no_scope_adds_nothing(self) -> None:
        assert _doc_filter(None, None) == ("", {})
        assert _doc_filter([], []) == ("", {})

    def test_collection_scope_uses_a_membership_subquery(self) -> None:
        sql, params = _doc_filter(None, [uuid.UUID("11111111-1111-1111-1111-111111111111")])
        assert "document_collections" in sql
        assert "col_ids" in params
        # A JOIN would duplicate rows for a document in several selected
        # collections and corrupt the arms' LIMIT maths; a subquery cannot.
        assert "JOIN" not in sql.upper()
        assert sql.strip().startswith("AND c.document_id IN")

    def test_document_scope_is_unchanged(self) -> None:
        doc = uuid.UUID("22222222-2222-2222-2222-222222222222")
        sql, params = _doc_filter([doc], None)
        assert "c.document_id = ANY(CAST(:doc_ids AS uuid[]))" in sql
        assert params["doc_ids"] == [doc]

    def test_both_scopes_compose_as_an_intersection(self) -> None:
        doc = uuid.UUID("22222222-2222-2222-2222-222222222222")
        col = uuid.UUID("11111111-1111-1111-1111-111111111111")
        sql, params = _doc_filter([doc], [col])
        assert sql.count(" AND ") == 2
        assert params["doc_ids"] == [doc]
        assert params["col_ids"] == [col]

    def test_malformed_ids_are_skipped_not_fatal(self) -> None:
        good = uuid.UUID("11111111-1111-1111-1111-111111111111")
        _, params = _doc_filter(None, ["not-a-uuid", good, None])
        assert params["col_ids"] == [good]
        # Every id malformed narrows nothing, so the filter disappears rather
        # than matching everything.
        assert _doc_filter(None, ["nope", 42]) == ("", {})


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #


def _ingest(client, *, title: str, body: str) -> str:
    response = client.post(
        "/api/ingest/text",
        json={"text": body, "title": title, "url": f"https://example.com/{title.lower().replace(' ', '-')}-{uuid.uuid4().hex[:6]}"},
    )
    assert response.status_code in (200, 202), response.text
    job_id = response.json()["job_id"]
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        status = client.get(f"/api/ingest/status/{job_id}").json()["status"]
        if status in {"completed", "partial", "failed"}:
            break
        time.sleep(0.1)
    return response.json()["document_id"]


def make_collection(client, name: str) -> str:
    response = client.post("/api/collections", json={"name": name})
    assert response.status_code in (200, 201), response.text
    return response.json()["id"]


def file_into(client, document_id: str, collection_id: str) -> None:
    response = client.post(f"/api/documents/{document_id}/collections/{collection_id}")
    assert response.status_code in (200, 201, 204), response.text


# --------------------------------------------------------------------------- #
# POST /api/search
# --------------------------------------------------------------------------- #


SEARCH_BODY = "pgvector HNSW retrieval passages about hybrid search and reranking. " * 12


def test_search_scoped_to_one_collection(client) -> None:
    mine = make_collection(client, "mine")
    theirs = make_collection(client, "theirs")
    in_mine = _ingest(client, title="Mine Doc", body=SEARCH_BODY + " mineprobe")
    in_theirs = _ingest(client, title="Theirs Doc", body=SEARCH_BODY + " theirsprobe")
    file_into(client, in_mine, mine)
    file_into(client, in_theirs, theirs)

    scoped = client.post("/api/search", json={"query": "hybrid retrieval", "collections": [mine]})
    assert scoped.status_code == 200, scoped.text
    hits = scoped.json()["hits"]
    assert hits, "the scoped collection has a matching document"
    assert {hit["document_id"] for hit in hits} == {in_mine}
    assert "scoped to 1 collection(s)" in scoped.json()["notes"]

    whole = client.post("/api/search", json={"query": "hybrid retrieval"})
    assert whole.json()["count"] >= scoped.json()["count"]
    assert {in_mine, in_theirs} <= {hit["document_id"] for hit in whole.json()["hits"]}


def test_search_scoped_to_several_collections(client) -> None:
    first = make_collection(client, "first")
    second = make_collection(client, "second")
    outside = make_collection(client, "outside")
    a = _ingest(client, title="A Doc", body=SEARCH_BODY + " aprobe")
    b = _ingest(client, title="B Doc", body=SEARCH_BODY + " bprobe")
    c = _ingest(client, title="C Doc", body=SEARCH_BODY + " cprobe")
    file_into(client, a, first)
    file_into(client, b, second)
    file_into(client, c, outside)

    scoped = client.post("/api/search", json={"query": "hybrid retrieval", "collections": [first, second]})
    assert scoped.status_code == 200, scoped.text
    assert {hit["document_id"] for hit in scoped.json()["hits"]} == {a, b}
    assert "scoped to 2 collection(s)" in scoped.json()["notes"]


def test_collection_scope_composes_with_document_scope(client) -> None:
    wanted = make_collection(client, "wanted")
    other = make_collection(client, "other")
    inside = _ingest(client, title="Inside", body=SEARCH_BODY + " insidetarget")
    twin = _ingest(client, title="Twin", body=SEARCH_BODY + " insidetarget")
    file_into(client, inside, wanted)
    file_into(client, twin, other)
    # Same text in both documents, so only the scopes decide what comes back.
    scoped = client.post(
        "/api/search",
        json={"query": "insidetarget", "collections": [wanted], "documents": [inside]},
    )
    assert scoped.status_code == 200, scoped.text
    assert {hit["document_id"] for hit in scoped.json()["hits"]} == {inside}
    # Both documents in the collection, narrowed to one of them by the document scope.
    narrower = client.post("/api/search", json={"query": "insidetarget", "collections": [wanted, other], "documents": [inside]})
    assert {hit["document_id"] for hit in narrower.json()["hits"]} == {inside}


def test_search_collection_scope_with_no_members_matches_nothing(client) -> None:
    document_id = _ingest(client, title="Unfiled Doc", body=SEARCH_BODY + " lonely")
    assert document_id
    empty = make_collection(client, "empty")

    scoped = client.post("/api/search", json={"query": "hybrid retrieval", "collections": [empty]})
    assert scoped.status_code == 200, scoped.text
    assert scoped.json()["count"] == 0
    assert scoped.json()["hits"] == []


# --------------------------------------------------------------------------- #
# POST /api/chat
# --------------------------------------------------------------------------- #


class TestScopePreamble:
    """The scope note the model sees: without it, "what is inside my collection?"
    is unanswerable, because membership never appears in any passage."""

    def test_build_context_prepends_the_scope_preamble(self) -> None:
        from app.services.retrieval.retriever import build_context
        from app.services.retrieval.search import RetrievedChunk

        hit = RetrievedChunk(
            rank=1, citation=1, chunk_id="c1", chunk_index=0, document_id="d1", title="Models | Try NVIDIA NIM APIs",
            url="https://x", heading_path="", content="Some passage text.", similarity=0.9, fused_score=0.9,
        )
        scoped = build_context([hit], collection_scope=[{"id": "x", "name": "llm free api", "document_count": 10}])
        assert scoped.startswith('[Scope] You are answering only from the user\'s collection(s): "llm free api" (10 documents).')
        assert "[1] Models | Try NVIDIA NIM APIs" in scoped

    def test_build_context_without_scope_is_byte_identical(self) -> None:
        from app.services.retrieval.retriever import build_context
        from app.services.retrieval.search import RetrievedChunk

        hit = RetrievedChunk(
            rank=1, citation=1, chunk_id="c1", chunk_index=0, document_id="d1", title="T",
            url="https://x", heading_path="", content="Body.", similarity=0.9, fused_score=0.9,
        )
        assert build_context([hit]) == "[1] T\nBody."
        assert build_context([hit], collection_scope=[]) == "[1] T\nBody."

    def test_scope_preamble_survives_an_empty_corpus(self) -> None:
        from app.services.retrieval.retriever import build_context

        text = build_context([], collection_scope=[{"id": "x", "name": "empty", "document_count": 0}])
        assert text.startswith("[Scope]")
        assert "passages below" in text


def test_chat_collection_scope_tells_the_model_what_it_asked_about(client) -> None:
    """End to end through the API: the answer's retrieval meta carries the scope
    the backend resolved, so a scoped question can describe its collection."""
    mine = make_collection(client, "scope-note")
    document_id = _ingest(client, title="Scoped Doc", body=SEARCH_BODY + " scopetestalpha")
    file_into(client, document_id, mine)

    scoped = client.post(
        "/api/chat",
        json={
            "message": "What is inside this collection?",
            "collection_ids": [mine],
            "include_debug": True,
        },
    )
    assert scoped.status_code == 200, scoped.text
    scope = scoped.json()["retrieval"].get("collection_scope")
    assert scope == [{"id": mine, "name": "scope-note", "document_count": 1}]


def test_chat_collection_scope_limits_the_cited_sources(client) -> None:
    mine = make_collection(client, "chat-mine")
    theirs = make_collection(client, "chat-theirs")
    in_mine = _ingest(client, title="Chat Mine", body=SEARCH_BODY + " chatmine")
    in_theirs = _ingest(client, title="Chat Theirs", body=SEARCH_BODY + " chattheirs")
    file_into(client, in_mine, mine)
    file_into(client, in_theirs, theirs)

    scoped = client.post(
        "/api/chat",
        json={
            "message": "What does the corpus say about hybrid retrieval?",
            "collection_ids": [mine],
            "include_debug": True,
        },
    )
    assert scoped.status_code == 200, scoped.text
    body = scoped.json()
    # Retrieval ran (a scoped question is a knowledge question, not chit-chat).
    assert body["retrieval"].get("mode") in {"retrieve", "retrieve_weak"}
    cited = {source["document_id"] for source in body["sources"]}
    assert in_theirs not in cited
    assert cited == {in_mine}
