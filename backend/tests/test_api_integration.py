"""
End-to-end API tests against a real PostgreSQL + pgvector, with **no API key**.

Runs the whole product path - HTTP -> ingest -> clean -> chunk -> embed (local
hashing provider) -> store -> hybrid search -> grounded offline answer -> SSE
stream -> persisted history -> export -> delete. That is the same code a browser
hits, so these are the tests that prove "clone it, run it, it works".

Skipped (not failed) when no database is reachable, so contributors without
docker still get a green suite.
"""

from __future__ import annotations

import json
import time
import uuid

import pytest

pytestmark = pytest.mark.integration


@pytest.fixture(autouse=True)
def _empty_tables(clean_tables) -> None:
    """Every case starts from an empty corpus (stats/list assertions depend on it)."""


def wait_for_job(client, job_id: str, *, timeout: float = 30.0) -> dict:
    """Poll the job endpoint like the dashboard does, until it reaches a terminal state."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        response = client.get(f"/api/ingest/status/{job_id}")
        assert response.status_code == 200, response.text
        payload = response.json()
        if payload.get("status") in {"completed", "partial", "failed"}:
            return payload
        time.sleep(0.1)
    raise AssertionError(f"job {job_id} did not finish within {timeout}s")


def ingest_text(client, *, title: str, body: str, tags: list[str] | None = None) -> tuple[str, str]:
    """POST a document and return ``(document_id, job_id)`` after it completes."""
    response = client.post(
        "/api/ingest/text",
        json={
            "text": body,
            "title": title,
            "url": f"https://example.com/{uuid.uuid4().hex[:8]}",
            "tags": tags or [],
        },
    )
    assert response.status_code in (200, 202), response.text
    payload = response.json()
    wait_for_job(client, payload["job_id"])
    return payload["document_id"], payload["job_id"]


RAG_DOC = """Retrieval augmented generation grounds a language model in retrieved documents.
Instead of answering only from parametric memory, the system embeds the user question,
retrieves the nearest passages from a vector index, and places them in the prompt.
Because every claim can point at a passage, the answer is verifiable and stale answers
can be traced to a stale document. Chunking strategy matters: overlapping windows of
about 400 words keep a passage and its section heading together.
The index used here is pgvector with an HNSW graph, and hybrid retrieval fuses the
dense results with Postgres full-text search using reciprocal rank fusion.
Error code ERR-4021 means the embedding batch was rejected because a document exceeded
the provider's token limit; the pipeline retries the batch at half size.
"""

PG_DOC = """PostgreSQL is a relational database with an extensible type system.
The pgvector extension adds a vector data type, an operator class for approximate
nearest neighbour search, and indexing with IVFFlat or HNSW.
Postgres also ships built-in full text search with tsvector columns, a GIN index and
ranking functions such as ts_rank_cd, which is why a hybrid retriever can run entirely
inside the database.
"""


# --------------------------------------------------------------------------- #
# service surface
# --------------------------------------------------------------------------- #


class TestServiceEndpoints:
    def test_health_reports_every_component(self, client) -> None:
        payload = client.get("/api/health").json()
        assert payload["status"] in {"healthy", "ok"}
        assert payload["version"]
        checks = payload["checks"]
        assert checks["database"]["ok"] is True
        assert checks["database"]["ok"] is True and checks["database"]["pgvector"]  # version string
        assert isinstance(checks["database"]["documents"], int)
        # Offline providers are *selected*, not an error: keyless mode is supported.
        assert checks["embeddings"]["provider"] in {"local", "gemini"}
        assert checks["embeddings"]["ok"] is True
        assert checks["llm"]["ok"] is True

    def test_readiness_probe(self, client) -> None:
        assert client.get("/api/health/ready").status_code == 200
        assert client.get("/api/health/live").status_code == 200

    def test_config_tells_the_frontend_what_is_available(self, client) -> None:
        payload = client.get("/api/config").json()
        assert payload["llm"]["provider"] in {"offline", "gemini"}
        assert payload["llm"]["api_key_configured"] in {True, False}
        assert isinstance(payload["chunking"]["chunk_size_words"], int)
        assert payload["embeddings"]["dimension"] > 0
        assert payload["retrieval"]["top_k"] >= 1
        assert "features" in payload

    def test_root_serves_service_info(self, client) -> None:
        assert client.get("/").status_code == 200

    def test_stats_start_empty_and_grow(self, client) -> None:
        before = client.get("/api/stats").json()
        assert before["documents"] == 0 and before["chunks"] == 0
        ingest_text(client, title="Stats doc", body=RAG_DOC)
        after = client.get("/api/stats").json()
        assert after["documents"] == 1
        assert after["chunks"] > 0
        assert after["chunks_embedded"] == after["chunks"]
        assert after["unembedded_chunks"] == 0
        assert after["avg_chunk_tokens"] > 0
        assert after["by_status"] == {"completed": 1}


# --------------------------------------------------------------------------- #
# ingestion
# --------------------------------------------------------------------------- #


class TestIngestion:
    def test_text_document_full_lifecycle(self, client) -> None:
        document_id, job_id = ingest_text(client, title="RAG primer", body=RAG_DOC, tags=["rag", "kb"])
        job = client.get(f"/api/ingest/status/{job_id}").json()
        assert job["status"] == "completed"
        assert job["progress"]["embedded"] == job["progress"]["total"] > 0
        assert job["progress"]["failed"] == 0
        assert job["progress"]["percent"] == 100.0
        assert job["duration_ms"] is None or job["duration_ms"] >= 0

        document = client.get(f"/api/documents/{document_id}").json()
        assert document["ingestion_status"] == "completed"
        assert document["chunk_count"] == job["progress"]["total"]
        assert "RAG primer" in document["title"]
        assert set(document["tags"]) == {"rag", "kb"}

        preview = client.get(f"/api/documents/{document_id}/preview").json()
        assert preview["total_chunks"] >= 2
        assert preview["document"]["id"] == document_id
        assert (
            "pgvector" in preview["chunks"][0]["content"]
            or "retrieval" in preview["chunks"][0]["content"].lower()
        )
        # Headings/structure metadata is what makes a citation readable in the UI.
        assert {"chunk_index", "content", "block_type"} <= set(preview["chunks"][0].keys())

        paged = client.get(f"/api/documents/{document_id}/preview", params={"limit": 2, "offset": 1}).json()
        assert paged["total_chunks"] == document["chunk_count"]
        assert len(paged["chunks"]) <= 2
        assert paged["chunks"][0]["chunk_index"] == 1  # offset honoured
        assert all(c["has_embedding"] for c in paged["chunks"])

        assert client.delete(f"/api/documents/{document_id}").status_code == 204
        assert client.get(f"/api/documents/{document_id}").status_code == 404
        assert client.get(f"/api/documents/{document_id}/preview").status_code == 404

    def test_raw_html_is_cleaned_before_indexing(self, client) -> None:
        """The `/api/ingest` HTML path must drop page chrome, not index it."""
        html = f"""<html><head><title>Marketing Page</title></head><body>
        <nav><a href='/a'>Home</a><a href='/b'>Pricing</a></nav>
        <div class='cookie-banner'>We use cookies. Accept</div>
        <main><article><h1>Vector indexes</h1><p>{RAG_DOC}</p></article></main>
        <footer>Copyright</footer></body></html>"""
        response = client.post(
            "/api/ingest",
            json={"url": "https://example.com/h1", "html_content": html, "title": "Vector indexes"},
        )
        assert response.status_code in (200, 202), response.text
        payload = response.json()
        job = wait_for_job(client, payload["job_id"])
        assert job["status"] == "completed", job
        assert job["progress"]["embedded"] > 0

        preview = client.get(f"/api/documents/{payload['document_id']}/preview").json()
        joined = " ".join(c["content"] for c in preview["chunks"])
        assert "pgvector" in joined
        for noise in ("We use cookies", "Copyright", "Pricing"):
            assert noise not in joined, f"{noise!r} leaked into the index"

    def test_duplicate_url_updates_the_same_document(self, client) -> None:
        url = "https://example.com/dedup-me"
        first = client.post("/api/ingest/text", json={"text": RAG_DOC, "title": "V1", "url": url}).json()
        wait_for_job(client, first["job_id"])
        second = client.post("/api/ingest/text", json={"text": PG_DOC, "title": "V2", "url": url}).json()
        wait_for_job(client, second["job_id"])

        assert first["document_id"] == second["document_id"], "same URL must not create a twin document"
        document = client.get(f"/api/documents/{first['document_id']}").json()
        assert document["ingestion_status"] == "completed"
        assert document["title"] == "V2", "re-saving a URL must update the existing row"
        # Re-ingest *replaces* content: no stale chunks left over from V1.
        preview = client.get(f"/api/documents/{first['document_id']}/preview").json()
        joined = " ".join(c["content"] for c in preview["chunks"])
        assert "PostgreSQL" in joined, "new text missing"
        assert "Retrieval augmented generation" not in joined, "old version's chunks must be gone"

    def test_bulk_endpoint_and_job_listing(self, client) -> None:
        """The extension's "save all tabs" flow: inline HTML, no server-side fetch."""
        response = client.post(
            "/api/ingest/bulk",
            json={
                "fetch": False,
                "items": [
                    {
                        "url": "https://example.com/bulk-a",
                        "title": "Bulk A",
                        "html_content": f"<html><body><main><p>{RAG_DOC}</p></main></body></html>",
                    },
                    {
                        "url": "https://example.com/bulk-b",
                        "title": "Bulk B",
                        "text": PG_DOC,
                        "tags": ["bulk"],
                    },
                    {  # per-item failure must be reported, not abort the batch
                        "url": "https://example.com/bulk-empty",
                        "title": "Bulk C",
                    },
                ],
            },
        )
        assert response.status_code in (200, 202), response.text
        payload = response.json()
        assert payload["count"] == 2, payload
        assert len(payload["rejected"]) == 1
        assert "html_content or text" in json.dumps(payload["rejected"])
        # Bulk returns counts only; the jobs list is how a UI follows progress.
        jobs = client.get("/api/ingest/jobs", params={"limit": 10}).json()
        assert jobs["count"] >= 2
        latest = jobs["items"][0]
        assert {"id", "status", "document_id", "total_chunks", "embedded_chunks", "percent"} <= set(
            latest.keys()
        )
        # The dashboard feed shows a title and host per row. Before the document
        # was joined into the query every row rendered the hostname fallback
        # ("local"), so a title-less job payload is the regression to catch here.
        assert {"title", "url", "source"} <= set(latest.keys())
        assert latest["title"], "job rows must carry the document title"
        titles = {job["title"] for job in jobs["items"]}
        assert "Bulk A" in titles or "Bulk B" in titles, titles
        for job in jobs["items"]:
            wait_for_job(client, job["id"])
        assert all(
            j["status"] == "completed"
            for j in client.get("/api/ingest/jobs", params={"limit": 10, "status": "completed"}).json()[
                "items"
            ]
        )
        # A batch that only ingested 2 pages must not report 20 "completed" jobs:
        # the status filter has to reach the query (?status= is the alias the UI uses).
        assert client.get("/api/ingest/jobs", params={"status": "failed"}).json()["count"] == 0

    def test_reindex_repairs_a_document(self, client) -> None:
        document_id, _ = ingest_text(client, title="Reindex me", body=PG_DOC)
        response = client.post(f"/api/documents/{document_id}/reindex")
        assert response.status_code in (200, 202), response.text
        body = response.json()
        assert body["document_id"] == document_id
        job = wait_for_job(client, body["job_id"])
        assert job["status"] == "completed"
        assert job["progress"]["embedded"] > 0
        document = client.get(f"/api/documents/{document_id}").json()
        assert document["ingestion_status"] == "completed"
        assert document["word_count"] > 0

    def test_bulk_reindex_selected_documents(self, client) -> None:
        first_id, _ = ingest_text(client, title="Bulk reindex A", body=PG_DOC)
        second_id, _ = ingest_text(client, title="Bulk reindex B", body=PG_DOC)
        missing = "00000000-0000-4000-8000-000000000099"
        response = client.post("/api/documents/reindex", json={"ids": [first_id, missing]})
        assert response.status_code in (200, 202), response.text
        body = response.json()
        assert body["scheduled"] == 1, body
        assert body["documents"] == [first_id], body
        assert body["failed"] == [{"document_id": missing, "error": "not found"}], body

        jobs = client.get("/api/ingest/jobs", params={"limit": 10}).json()["items"]
        reindex_jobs = [job for job in jobs if job["document_id"] == first_id]
        assert reindex_jobs, jobs
        assert wait_for_job(client, reindex_jobs[0]["id"])["status"] == "completed"
        # The unselected document was untouched by the selection-scoped call.
        assert client.get(f"/api/documents/{second_id}").json()["ingestion_status"] == "completed"

    def test_soft_delete_trash_restore_and_permanent(self, client) -> None:
        keep_id, _ = ingest_text(client, title="Keep me around", body=PG_DOC + " keepmeunique")
        drop_id, _ = ingest_text(client, title="Trash me please", body=PG_DOC + " trashmeunique")

        # Soft delete (the default): gone from live list/get/search, present in Trash.
        response = client.request("DELETE", f"/api/documents/{drop_id}")
        assert response.status_code in (200, 204), response.text
        assert client.get(f"/api/documents/{drop_id}").status_code == 404
        live = client.get("/api/documents", params={"q": "Trash me"}).json()
        assert live["total"] == 0, live
        trashed = client.get("/api/documents", params={"deleted": "true"}).json()
        assert [item["id"] for item in trashed["items"]] == [drop_id], trashed
        assert trashed["items"][0]["deleted_at"]
        hits = client.post("/api/search", json={"query": "Trash me please postgres"}).json()
        assert all(hit["document_id"] != drop_id for hit in hits.get("hits", [])), hits

        # Restore brings it back everywhere.
        restored = client.post("/api/documents/restore", json={"ids": [drop_id]}).json()
        assert restored["restored"] == [drop_id], restored
        assert client.get(f"/api/documents/{drop_id}").status_code == 200
        assert client.get("/api/documents", params={"q": "Trash me"}).json()["total"] == 1

        # Permanent delete erases it even from Trash.
        client.request("DELETE", f"/api/documents/{drop_id}")
        gone = client.request("DELETE", f"/api/documents/{drop_id}?permanent=true")
        assert gone.status_code in (200, 204), gone.text
        assert client.get(f"/api/documents/{drop_id}", params={"deleted": "true"}).status_code == 404
        assert client.get("/api/documents", params={"deleted": "true"}).json()["total"] == 0
        # The untouched document is still there.
        assert client.get(f"/api/documents/{keep_id}").status_code == 200

    def test_validation_errors_are_specific(self, client) -> None:
        assert client.post("/api/ingest/text", json={"text": "   "}).status_code == 422
        assert client.post("/api/ingest/url", json={"url": "not a url at all"}).status_code == 422
        assert client.post("/api/ingest", json={}).status_code == 422
        # A malformed UUID is a client error, not a 500.
        assert client.get("/api/documents/not-a-uuid").status_code in (400, 404, 422)

    def test_empty_corpus_search_is_not_an_error(self, client) -> None:
        response = client.post("/api/search", json={"query": "anything at all"})
        assert response.status_code == 200
        payload = response.json()
        assert payload.get("results", payload.get("hits")) == []


# --------------------------------------------------------------------------- #
# retrieval
# --------------------------------------------------------------------------- #


class TestSearch:
    @pytest.fixture(autouse=True)
    def _corpus(self, client, _empty_tables) -> None:
        self.client = client
        ingest_text(client, title="RAG primer", body=RAG_DOC)
        ingest_text(client, title="Postgres and pgvector", body=PG_DOC)

    def test_semantic_query_finds_the_right_document(self) -> None:
        hits = self.client.post("/api/search", json={"query": "how do we keep answers verifiable"}).json()[
            "hits"
        ]
        assert hits, "semantic search returned nothing for an in-corpus question"
        assert hits[0]["title"] == "RAG primer"

    def test_exact_identifier_works_through_the_keyword_arm(self) -> None:
        """Embeddings smear rare identifiers; full text must still find them."""
        payload = self.client.post("/api/search", json={"query": "ERR-4021", "hybrid": True}).json()
        assert payload["hits"], "exact error code not found by hybrid search"
        assert "ERR-4021" in payload["hits"][0]["snippet"], "keyword arm must surface the identifier"
        assert "keyword" in payload["hits"][0]["matched_by"]

    def test_get_form_and_filters(self) -> None:
        listed = self.client.get("/api/search", params={"q": "HNSW index", "top_k": 5}).json()
        assert listed["hits"]
        doc_id = listed["hits"][0]["document_id"]
        scoped = self.client.post("/api/search", json={"query": "HNSW index", "documents": [doc_id]}).json()
        assert {hit["document_id"] for hit in scoped["hits"]} == {doc_id}, "document filter leaked other docs"

    def test_search_reports_diagnostics(self) -> None:
        """`strategy` / `timing_ms` / `notes` are what the UI shows and what makes
        a bad answer debuggable, so they are part of the contract."""
        payload = self.client.post("/api/search", json={"query": "vector index", "top_k": 3}).json()
        assert payload["strategy"] in {"vector", "keyword", "hybrid"}
        assert payload["timing_ms"]["total_ms"] >= 0
        assert payload["count"] == len(payload["hits"])
        assert isinstance(payload["notes"], list)

    def test_include_content_and_min_similarity(self) -> None:
        # hits carry a snippet, never the whole chunk (payload size), while the
        # content is available on the document preview endpoint instead.
        hit = self.client.post("/api/search", json={"query": "vector index"}).json()["hits"][0]
        assert set(hit) >= {
            "chunk_id",
            "document_id",
            "title",
            "url",
            "snippet",
            "similarity",
            "fused_score",
            "matched_by",
        }
        assert "content" not in hit
        # Vector arm only: a chunk matched by full text is deliberately exempt from
        # the cosine floor (an exact identifier can score 0.10 and still be the right
        # passage), so the threshold is asserted where it is the only signal.
        strict = self.client.post(
            "/api/search", json={"query": "vector index", "hybrid": False, "min_similarity": 0.999}
        ).json()
        assert strict["hits"] == [], "an explicit min_similarity must be honoured, not degraded"
        assert "no candidate met the requested similarity threshold" in " ".join(strict["notes"])
        # The same query with the default threshold still returns something.
        loose = self.client.post("/api/search", json={"query": "vector index", "hybrid": False}).json()
        assert loose["hits"]

    def test_document_listing_search_and_sort(self) -> None:
        found = self.client.get("/api/documents", params={"q": "pgvector", "sort": "newest"}).json()
        assert found["total"] >= 1
        assert found["counts"]["completed"] >= 1
        by_title = self.client.get("/api/documents", params={"sort": "title"}).json()["items"]
        assert [d["title"] for d in by_title] == sorted((d["title"] for d in by_title), key=str.lower)
        # Unknown sort values are rejected by the route's pattern, not ignored.
        assert self.client.get("/api/documents", params={"sort": "-created_at"}).status_code == 422
        assert self.client.get("/api/documents", params={"status": "completed"}).json()["total"] >= 1


# --------------------------------------------------------------------------- #
# chat, conversations, streaming
# --------------------------------------------------------------------------- #


class TestChatAndConversations:
    @pytest.fixture(autouse=True)
    def _corpus(self, client, _empty_tables) -> None:
        self.client = client
        self.doc_id, _ = ingest_text(client, title="RAG primer", body=RAG_DOC)
        ingest_text(client, title="Postgres and pgvector", body=PG_DOC)

    def test_answer_is_grounded_and_persisted(self) -> None:
        conversation = self.client.post("/api/conversations", json={"title": "Grounding test"}).json()
        response = self.client.post(
            "/api/chat",
            json={
                "message": "why are answers verifiable with retrieval?",
                "conversation_id": conversation["id"],
                "include_debug": True,
            },
        )
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload["answer"]
        assert payload["sources"], "an answer from retrieved context must cite its sources"
        assert payload["model"], "the answer must report which model produced it"
        assert payload["latency_ms"] >= 0
        assert payload["conversation_id"] == conversation["id"]
        assert payload["grounded"] is True
        assert payload["user_message_id"] and payload["assistant_message_id"]
        # retrieval diagnostics power the "why this answer" disclosure
        assert payload["retrieval"].get("strategy") in {"vector", "hybrid", "keyword", None}
        assert payload["retrieval"].get("timing_ms") is not None

        messages = self.client.get(f"/api/conversations/{conversation['id']}/messages").json()["items"]
        assert [m["role"] for m in messages] == ["user", "assistant"]
        assert messages[1]["sources"], "persisted assistant message must keep its citations"

        # A new turn must see the thread (the id is returned for exactly this).
        follow_up = self.client.post(
            "/api/chat", json={"message": "and what about chunk size?", "conversation_id": conversation["id"]}
        )
        assert follow_up.status_code == 200
        assert len(self.client.get(f"/api/conversations/{conversation['id']}/messages").json()["items"]) == 4

    def test_streaming_delivers_sources_before_tokens(self) -> None:
        with self.client.stream(
            "POST",
            "/api/chat/stream",
            json={"message": "how does hybrid retrieval work?", "include_sources": True},
        ) as response:
            assert response.status_code == 200
            assert response.headers["content-type"].startswith("text/event-stream")
            events = []
            for line in response.iter_lines():
                if line.startswith("data:"):
                    events.append(json.loads(line[5:].strip()))
        types = [event["type"] for event in events]
        assert "sources" in types, f"no sources event: {types}"
        assert types.index("sources") < types.index("done")
        assert types[-1] == "done"
        assert any(event["type"] == "token" for event in events), "no answer tokens streamed"
        sources = next(event for event in events if event["type"] == "sources")["sources"]
        assert sources and {"citation", "title", "url", "snippet", "matched_by"} <= set(sources[0].keys())
        assert sources[0]["citation"] == 1
        answer = "".join(event["content"] for event in events if event["type"] == "token")
        assert len(answer) > 20

    def test_streaming_get_variant(self) -> None:
        with self.client.stream(
            "GET", "/api/chat/stream", params={"message": "what is pgvector"}
        ) as response:
            assert response.status_code == 200
            body = "".join(response.iter_lines())
        assert "event: done" in body or '"type": "done"' in body

    def test_unanswerable_question_says_so(self) -> None:
        """The no-context path must be honest, not creative - and it costs no tokens."""
        # min_similarity is raised per request so the assertion tests the *guard*,
        # not the local test embeddings' lexical ranking.
        payload = self.client.post(
            "/api/chat",
            json={"message": "What is the best recipe for lasagna?", "retrieval": {"min_similarity": 0.6}},
        ).json()
        assert (
            "could not find" in payload["answer"].lower()
            or "not enough information" in payload["answer"].lower()
        )
        assert payload["sources"] == [], "an unsupported answer must not pretend to cite"

    def test_retrieval_preview_avoids_the_model_call(self) -> None:
        payload = self.client.post(
            "/api/chat/preview", json={"message": "how does hybrid retrieval work?"}
        ).json()
        assert payload["count"] > 0 and payload["hits"], "preview should show what retrieval would return"
        assert payload["context_chars"] > 0
        assert "answer" not in payload, "preview must not spend model tokens"

    def test_preview_can_be_scoped_to_exact_chunks(self) -> None:
        """Selecting a passage must use *exactly* that passage, bypassing ranking."""
        preview = self.client.get(f"/api/documents/{self.doc_id}/preview").json()
        chunks = preview["chunks"]
        assert len(chunks) >= 2
        chosen = chunks[1]

        payload = self.client.post(
            "/api/chat/preview",
            json={"message": "anything at all", "chunk_ids": [chosen["id"]]},
        ).json()

        assert payload["strategy"] == "selected"
        assert payload["count"] == 1
        assert payload["hits"][0]["chunk_index"] == chosen["chunk_index"]
        assert payload["hits"][0]["matched_by"] == ["selected"]
        assert chosen["content"][:40] in payload["context_preview"]

    def test_per_question_retrieval_overrides_reach_retrieve(self) -> None:
        """
        ChatRequest.retrieval is spelled ``hybrid``/``rerank``/``rewrite_query``
        (the frontend sends exactly those), while conversations store
        ``enable_hybrid_search``/``enable_reranking``. Both used to be merged raw
        into one bag, so the per-question controls silently no-op'd - the answer
        kept a hybrid strategy even when the request asked for vector-only.
        """
        hybrid = self.client.post(
            "/api/chat",
            json={"message": "ERR-4021 identifier", "retrieval": {"hybrid": True}, "include_debug": True},
        ).json()
        assert hybrid["retrieval"]["strategy"].startswith("hybrid")

        vector = self.client.post(
            "/api/chat",
            json={"message": "ERR-4021 identifier", "retrieval": {"hybrid": False}, "include_debug": True},
        ).json()
        assert vector["retrieval"]["strategy"] == "vector", (
            "retrieval.hybrid=false must switch the answer to vector-only retrieval"
        )

        # top_k flows through the same bag and must cap the hit count.
        capped = self.client.post(
            "/api/chat",
            json={
                "message": "how does hybrid retrieval work?",
                "retrieval": {"top_k": 1},
                "include_debug": True,
            },
        ).json()
        assert capped["retrieval"]["hit_count"] <= 1
        assert len(capped["sources"]) <= 1

        # Same contract through the conversation-scoped route.
        conversation = self.client.post("/api/conversations", json={"title": "Scoped overrides"}).json()
        scoped = self.client.post(
            f"/api/conversations/{conversation['id']}/chat",
            json={"message": "ERR-4021 identifier", "retrieval": {"hybrid": False}, "include_debug": True},
        ).json()
        assert scoped["retrieval"]["strategy"] == "vector"

        # And the stored (conversation) spelling still works: pin vector-only on
        # the thread, then ask *without* a per-request bag.
        self.client.patch(
            f"/api/conversations/{conversation['id']}",
            json={"retrieval_overrides": {"enable_hybrid_search": False}},
        )
        pinned = self.client.post(
            f"/api/conversations/{conversation['id']}/chat",
            json={"message": "how does hybrid retrieval work?", "include_debug": True},
        ).json()
        assert pinned["retrieval"]["strategy"] == "vector"

    def test_conversation_settings_and_history_management(self) -> None:
        conversation = self.client.post("/api/conversations", json={"title": "Settings"}).json()
        conversation_id = conversation["id"]
        self.client.post("/api/chat", json={"message": "what is RAG?", "conversation_id": conversation_id})

        patched = self.client.patch(
            f"/api/conversations/{conversation_id}",
            json={
                "title": "Renamed",
                "pinned": True,
                "temperature": 0.2,
                "retrieval_overrides": {"top_k": 2},
            },
        ).json()
        assert patched["title"] == "Renamed"
        assert patched["pinned"] is True
        assert patched["temperature"] == pytest.approx(0.2)
        assert patched["retrieval_overrides"]["top_k"] == 2

        listed = self.client.get("/api/conversations", params={"q": "Renamed"}).json()
        assert any(item["id"] == conversation_id for item in listed["items"])

        # A user's manual title must survive continuing the thread - the
        # auto-titler only ever runs on an untitled conversation.
        self.client.post(
            "/api/chat", json={"message": "and what about pgvector?", "conversation_id": conversation_id}
        )
        assert self.client.get(f"/api/conversations/{conversation_id}").json()["title"] == "Renamed"

        exported_md = self.client.get(
            f"/api/conversations/{conversation_id}/export", params={"format": "markdown"}
        )
        assert exported_md.status_code == 200
        assert "# Renamed" in exported_md.text
        exported_json = self.client.get(
            f"/api/conversations/{conversation_id}/export", params={"format": "json"}
        ).json()
        assert exported_json["messages"][0]["role"] == "user"
        assert exported_json["conversation"]["title"] == "Renamed"

        titled = self.client.post(f"/api/conversations/{conversation_id}/title").json()
        assert titled.get("title"), "explicit regeneration must still return a title"

        # 2 turns = 4 messages; deleting the first leaves 3 (order preserved).
        messages = self.client.get(f"/api/conversations/{conversation_id}/messages").json()["items"]
        assert len(messages) == 4
        assert (
            self.client.delete(
                f"/api/conversations/{conversation_id}/messages/{messages[0]['id']}"
            ).status_code
            == 204
        )
        remaining = self.client.get(f"/api/conversations/{conversation_id}/messages").json()["items"]
        assert len(remaining) == 3
        assert [m["id"] for m in remaining] == [m["id"] for m in messages[1:]]
        assert self.client.delete(f"/api/conversations/{conversation_id}/messages").status_code in (200, 204)
        assert self.client.get(f"/api/conversations/{conversation_id}/messages").json()["items"] == []

        assert self.client.delete(f"/api/conversations/{conversation_id}").status_code == 204
        assert self.client.get(f"/api/conversations/{conversation_id}").status_code == 404

    def test_chat_within_a_conversation_route(self) -> None:
        conversation = self.client.post("/api/conversations", json={"title": "Scoped"}).json()
        response = self.client.post(
            f"/api/conversations/{conversation['id']}/chat", json={"message": "what is RAG?"}
        )
        assert response.status_code == 200
        assert response.json()["conversation_id"] == conversation["id"]

    def test_unknown_conversation_is_404_not_500(self) -> None:
        assert self.client.get(f"/api/conversations/{uuid.uuid4()}").status_code == 404
        assert self.client.post(
            "/api/chat", json={"message": "hi", "conversation_id": str(uuid.uuid4())}
        ).status_code in (200, 404, 422)

    def test_chat_requires_a_message(self) -> None:
        assert self.client.post("/api/chat", json={"message": ""}).status_code == 422
        assert self.client.post("/api/chat", json={}).status_code == 422


# --------------------------------------------------------------------------- #
# library management
# --------------------------------------------------------------------------- #


class TestLibrary:
    def test_tags_filter_update_and_bulk_delete(self, client) -> None:
        first, _ = ingest_text(client, title="Tagged one", body=RAG_DOC, tags=["alpha"])
        second, _ = ingest_text(client, title="Tagged two", body=PG_DOC, tags=["beta"])

        by_tag = client.get("/api/documents", params={"tags": "alpha"}).json()
        assert {item["id"] for item in by_tag["items"]} == {first}
        # Containment, not substring: "alph" must not match the tag "alpha".
        assert client.get("/api/documents", params={"tags": "alph"}).json()["total"] == 0
        # AND semantics across repeated params and commas alike.
        assert client.get("/api/documents", params={"tags": ["alpha", "beta"]}).json()["total"] == 0
        assert client.get("/api/documents", params={"tags": "alpha,beta"}).json()["total"] == 0

        patched = client.patch(f"/api/documents/{first}", json={"tags": ["alpha", "gamma"]}).json()
        assert set(patched["tags"]) == {"alpha", "gamma"}

        deleted = client.post("/api/documents/delete", json={"ids": [first, second, first]}).json()
        assert deleted["count"] == 2, "the same id twice must not double-count"
        assert {str(x) for x in deleted["deleted"]} == {first, second}
        assert client.get("/api/documents").json()["total"] == 0

    def test_document_summary_endpoint(self, client) -> None:
        ingest_text(client, title="Stats doc", body=RAG_DOC)
        summary = client.get("/api/documents/stats/summary").json()
        assert summary["documents"] == 1
        assert summary["by_status"] == {"completed": 1}
        assert summary["chunks_embedded"] == summary["chunks"] > 0
