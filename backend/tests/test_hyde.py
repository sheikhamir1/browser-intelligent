"""HyDE query expansion tests (U-RAG-04).

Covers the opt-in wiring only: failure falls back to the raw question, the
per-request ``hyde`` override maps onto the stored spelling, and the search
lab endpoint accepts ``hyde`` without changing the response shape.
"""

import asyncio
import time

from app.services.rag import chains
from app.services.rag.service import _normalise_overrides

BODY = "PostgreSQL pgvector HNSW passages about retrieval systems and chunking. " * 12


def _ingest(client, *, title: str, body: str) -> None:
    response = client.post(
        "/api/ingest/text",
        json={"text": body, "title": title, "url": f"https://example.com/{title.lower().replace(' ', '-')}", "tags": []},
    )
    assert response.status_code in (200, 202), response.text
    job_id = response.json()["job_id"]
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if client.get(f"/api/ingest/status/{job_id}").json()["status"] in {"completed", "partial", "failed"}:
            break
        time.sleep(0.1)


def test_hyde_falls_back_to_question_on_model_error(monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("no model today")

    monkeypatch.setattr(chains, "get_chat_model", boom)
    assert asyncio.run(chains.hyde_query("what is chunking?")) == "what is chunking?"


def test_hyde_override_alias():
    assert _normalise_overrides({"hyde": True}) == {"enable_query_expansion": True}


def test_search_lab_accepts_hyde_flag(client, clean_tables):
    _ingest(client, title="Hyde Doc", body=BODY + " hydeprobe")
    plain = client.post("/api/search", json={"query": "retrieval chunking", "hyde": False})
    expanded = client.post("/api/search", json={"query": "retrieval chunking", "hyde": True})
    assert plain.status_code == 200, plain.text
    assert expanded.status_code == 200, expanded.text
    assert expanded.json()["count"] >= 1
