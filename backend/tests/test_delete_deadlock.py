"""
Regression tests for the delete-vs-embedding deadlock (BUG-15).

CI failed intermittently with ``psycopg.errors.DeadlockDetected ... CONTEXT:
while deleting tuple (0,192) in relation "ingestion_jobs"``: a permanent delete
cascades into ``ingestion_jobs`` at the same moment a background embedding job
is updating those rows, so the two paths lock the same rows in opposite orders.

These tests reproduce the timing exactly - load, then delete with no wait, the
same sequence that deadlocked - and assert the app stays consistent. Note the
window is narrow by nature (local embeddings finish fast), which is precisely
why CI only saw it sometimes: the guard is the ordering + retry in
``documents.cascade_safe_delete`` plus the quiesce in
``pipeline.await_document_jobs``, not a sleep that forces the race.
"""

from __future__ import annotations

import asyncio
import uuid

from app.services.ingestion import pipeline
from app.services.sample_data import SAMPLE_DOCS


def start_ingest(client, title: str, body: str) -> str:
    """POST a document for embedding and return its id WITHOUT waiting for the job."""
    response = client.post(
        "/api/ingest/text",
        json={
            "text": body,
            "title": title,
            "url": f"https://example.com/{uuid.uuid4().hex[:8]}",
        },
    )
    assert response.status_code in (200, 202), response.text
    return response.json()["document_id"]


# --------------------------------------------------------------------------- #
# the exact CI sequence
# --------------------------------------------------------------------------- #


def test_sample_load_then_remove_immediately_no_deadlock(client, clean_tables) -> None:
    """load the sample, then remove it with no wait in between."""
    loaded = client.post("/api/sample/load")
    assert loaded.status_code == 200, loaded.text
    assert loaded.json()["loaded"] == len(SAMPLE_DOCS)

    removed = client.post("/api/sample/remove")
    assert removed.status_code == 200, removed.text
    assert removed.json()["removed"] == len(SAMPLE_DOCS)

    assert client.get("/api/sample").json() == {"loaded": 0, "available": len(SAMPLE_DOCS)}


def test_sample_load_remove_reload_stays_consistent(client, clean_tables) -> None:
    """Back-to-back load/remove cycles must stay idempotent, never half-erased."""
    for _ in range(2):
        assert client.post("/api/sample/load").status_code == 200
        assert client.get("/api/sample").json()["loaded"] == len(SAMPLE_DOCS)
        assert client.post("/api/sample/remove").json()["removed"] == len(SAMPLE_DOCS)
        assert client.get("/api/sample").json()["loaded"] == 0
    # ...and a final load restores the full set after the last erase.
    assert client.post("/api/sample/load").status_code == 200
    assert client.get("/api/sample").json()["loaded"] == len(SAMPLE_DOCS)


# --------------------------------------------------------------------------- #
# the same race through the document routes
# --------------------------------------------------------------------------- #


def test_permanent_delete_while_embedding_job_is_in_flight(client, clean_tables) -> None:
    """Erase a document whose embedding job may still be running."""
    document_id = start_ingest(client, "Delete me while embedding", "deadlock regression " + uuid.uuid4().hex)

    response = client.request("DELETE", f"/api/documents/{document_id}?permanent=true")
    assert response.status_code == 204, response.text

    # Consistent afterwards: gone from the API, and the registry holds no tasks
    # for it (a leak here would mean the next delete waits on a ghost).
    assert client.get(f"/api/documents/{document_id}").status_code == 404
    listing = client.get("/api/documents").json()
    assert all(item["id"] != str(document_id) for item in listing["items"])
    assert str(document_id) not in pipeline._DOCUMENT_TASKS


def test_bulk_permanent_delete_while_jobs_run(client, clean_tables) -> None:
    """The bulk route takes the same path, with several ids at once."""
    ids = [
        start_ingest(client, f"bulk deadlock {index}", f"regression {index} " + uuid.uuid4().hex)
        for index in range(3)
    ]

    response = client.post("/api/documents/delete", json={"ids": [str(i) for i in ids], "permanent": True})
    assert response.status_code == 200, response.text
    assert len(response.json()["deleted"]) == 3

    listing = client.get("/api/documents").json()
    assert {str(i) for i in ids}.isdisjoint({item["id"] for item in listing["items"]})


def test_delete_all_permanent_while_jobs_run(client, clean_tables) -> None:
    """"Erase everything" while a job is in flight - the widest cascade of all."""
    document_id = start_ingest(client, "delete all with me", "corpus erase " + uuid.uuid4().hex)

    response = client.post("/api/documents/delete-all", json={"confirm": True, "permanent": True})
    assert response.status_code == 200, response.text
    assert response.json()["affected"] >= 1

    assert client.get(f"/api/documents/{document_id}").status_code == 404
    assert client.get("/api/health").json()["status"] == "ok"


# --------------------------------------------------------------------------- #
# the drain primitive itself
# --------------------------------------------------------------------------- #


async def test_await_document_jobs_reports_still_running_and_leaks_nothing() -> None:
    """A job that outruns the wait is reported; a finished one leaves no trace."""
    document_id = str(uuid.uuid4())

    async def slow() -> None:
        await asyncio.sleep(0.2)

    task = asyncio.get_running_loop().create_task(slow())
    pipeline._register_document_task(document_id, task)
    try:
        still_running = await pipeline.await_document_jobs([document_id], timeout=0.01)
        assert still_running == [document_id], "an unfinished job must be reported, not silently ignored"

        await task
        assert await pipeline.await_document_jobs([document_id], timeout=0.1) == []
    finally:
        pipeline._discard_document_task(document_id, task)

    assert document_id not in pipeline._DOCUMENT_TASKS, "a finished task must not leak in the registry"
    assert await pipeline.await_document_jobs(["unknown-document"], timeout=0.05) == []


async def test_document_task_registry_tracks_and_discards() -> None:
    """The registry contract the delete paths rely on."""
    document_id = str(uuid.uuid4())

    async def noop() -> None:
        return None

    task = asyncio.get_running_loop().create_task(noop())
    pipeline._register_document_task(document_id, task)
    assert document_id in pipeline._DOCUMENT_TASKS

    await pipeline.await_document_jobs([document_id], timeout=0.1)
    pipeline._discard_document_task(document_id, task)
    assert document_id not in pipeline._DOCUMENT_TASKS

    # Discarding twice, or for an unknown id, is a no-op.
    pipeline._discard_document_task(document_id, task)
    pipeline._discard_document_task("never-seen", task)