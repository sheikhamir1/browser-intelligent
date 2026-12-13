"""Security / data / architecture guards (U-SEC-*, U-DATA-*, U-ARCH-*).

Covers the loopback + CORS + error-envelope guards, the app-lock gate, the
versioned migration runner, corpus export/import, duplicate handling,
delete-all + job retention/resume, and the provider-switch locks. Integration
tests reuse the suite's Postgres test schema via the ``client`` fixture.
"""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import create_engine, inspect, text

REPO_ROOT = Path(__file__).resolve().parents[2]
BODY = (
    "PostgreSQL pgvector HNSW passages about retrieval systems and chunking. " * 12
)


def _ingest(client, *, title: str, body: str = BODY, url: str | None = None) -> tuple[str, str]:
    payload: dict = {"text": body, "title": title, "tags": []}
    if url:
        payload["url"] = url
    response = client.post("/api/ingest/text", json=payload)
    assert response.status_code in (200, 202), response.text
    data = response.json()
    doc_id, job_id = data["document_id"], data["job_id"]
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        status = client.get(f"/api/ingest/status/{job_id}").json()["status"]
        if status in {"completed", "partial", "failed"}:
            break
        time.sleep(0.1)
    return doc_id, job_id


# --------------------------------------------------------------------------- #
# Security guards
# --------------------------------------------------------------------------- #


def test_loopback_defaults_and_compose_bindings():
    from app.core.config import settings

    assert settings.backend_host in {"127.0.0.1", "localhost", "::1", "[::1]"}
    # Consolidated layout: docker-compose.yml is production (web published on
    # loopback; dev-profile services publish api/frontend on loopback too).
    compose = (REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    assert "127.0.0.1:${WEB_PORT" in compose
    # Dev-profile API publishes on API_DEV_PORT (host :8004) so it can run
    # alongside the native backend on :8003; prod api stays expose-only.
    assert "127.0.0.1:${API_DEV_PORT" in compose
    assert "127.0.0.1:${FRONTEND_PORT" in compose
    assert "0.0.0.0:" not in compose
    # The ephemeral testing stack binds loopback only as well.
    e2e = (REPO_ROOT / "docker-compose.e2e.yml").read_text(encoding="utf-8")
    assert "127.0.0.1:${E2E_API_PORT" in e2e
    assert "127.0.0.1:${E2E_WEB_PORT" in e2e
    assert "0.0.0.0:" not in e2e


def test_weak_postgres_password_detection():
    from app.core.config import Settings

    assert Settings(postgres_password="postgres").postgres_password_is_weak is True
    assert Settings(postgres_password="short").postgres_password_is_weak is True
    assert Settings(postgres_password="a-long-random-secret-42").postgres_password_is_weak is False


def test_extension_cors_wildcard_flag(monkeypatch):
    from app.core.config import settings
    from app.core.middleware import cors_middleware_kwargs

    monkeypatch.setattr(settings, "cors_allow_chrome_extensions", True)
    assert cors_middleware_kwargs()["allow_origin_regex"] == r"chrome-extension://.*"
    monkeypatch.setattr(settings, "cors_allow_chrome_extensions", False)
    assert "allow_origin_regex" not in cors_middleware_kwargs()


def test_error_envelope_never_leaks_traceback(client):
    response = client.get("/api/documents/not-a-uuid")
    assert response.status_code in (400, 404, 422)
    assert "Traceback" not in response.text
    assert "error" in response.json()


def test_app_lock_blocks_then_unlocks(client, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "app_lock_passphrase", "correct horse battery")
    try:
        blocked = client.get("/api/documents")
        assert blocked.status_code == 401
        assert blocked.json()["error"]["code"] == "app_locked"
        assert client.get("/api/health").status_code == 200

        wrong = client.post("/api/auth/unlock", json={"passphrase": "nope"})
        assert wrong.status_code == 401

        unlocked = client.post("/api/auth/unlock", json={"passphrase": "correct horse battery"})
        assert unlocked.status_code == 200
        token = unlocked.json()["token"]
        assert token
        assert client.get("/api/documents", headers={"X-App-Lock": token}).status_code == 200
    finally:
        monkeypatch.setattr(settings, "app_lock_passphrase", "")


# --------------------------------------------------------------------------- #
# Migrations (U-DATA-01)
# --------------------------------------------------------------------------- #


def test_migration_runner_adds_soft_delete_column_once():
    from app.db.init_db import run_migrations

    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE documents (id INTEGER PRIMARY KEY, title TEXT)"))
        conn.execute(text("INSERT INTO documents (id, title) VALUES (1, 'legacy')"))

    assert run_migrations(engine) == [1, 2, 3, 4, 5, 6]
    columns = {col["name"] for col in inspect(engine).get_columns("documents")}
    assert "deleted_at" in columns
    # Step 3 (F-UX-03/08/10): organisation columns ride along on the same upgrade.
    assert {"starred", "collection_id"} <= columns
    with engine.connect() as conn:
        versions = [row[0] for row in conn.execute(text("SELECT version FROM schema_migrations"))]
        title = conn.execute(text("SELECT title FROM documents WHERE id = 1")).scalar()
    assert versions == [1, 2, 3, 4, 5, 6]
    assert title == "legacy"
    assert run_migrations(engine) == []  # idempotent


# --------------------------------------------------------------------------- #
# Data lifecycle (U-DATA-04/06/07/08) + architecture (U-ARCH-02/03/04)
# --------------------------------------------------------------------------- #


def test_export_import_roundtrip_and_dedupe(client, clean_tables):
    doc_id, _ = _ingest(client, title="Exportable Doc", url="https://example.com/exportable")

    exported = client.get("/api/documents/export")
    assert exported.status_code == 200, exported.text
    payload = exported.json()
    mine = [d for d in payload["documents"] if d["url"] == "https://example.com/exportable"]
    assert len(mine) == 1 and mine[0]["chunks"], payload

    # Re-importing the same export refreshes in place (no duplicate row).
    imported = client.post("/api/documents/import", json=payload)
    assert imported.status_code == 200, imported.text
    assert imported.json()["imported"] == 1, imported.json()
    listed = client.get("/api/documents", params={"q": "Exportable Doc"}).json()
    assert listed["total"] == 1, listed


def test_duplicate_url_and_hash_dedupe(client, clean_tables):
    first_id, _ = _ingest(client, title="Dupe Doc", url="https://example.com/dup")
    second_id, _ = _ingest(client, title="Dupe Doc", url="https://example.com/dup")
    assert second_id == first_id
    # Same content under a different URL dedupes by content hash too.
    third_id, _ = _ingest(client, title="Dupe Doc Mirror", url="https://example.org/dup-mirror")
    assert third_id == first_id
    assert client.get("/api/documents", params={"q": "Dupe Doc"}).json()["total"] == 1


def test_delete_all_requires_confirm_and_soft_default(client, clean_tables):
    _ingest(client, title="Delete All A", body=BODY + " alphaunique")
    _ingest(client, title="Delete All B", body=BODY + " betaunique")
    thread = client.post("/api/conversations", json={"title": "Erase me too"}).json()

    refused = client.post("/api/documents/delete-all", json={})
    assert refused.status_code == 422

    done = client.post("/api/documents/delete-all", json={"confirm": True})
    assert done.status_code == 200, done.text
    assert done.json()["affected"] == 2
    assert client.get("/api/documents").json()["total"] == 0
    assert client.get("/api/documents", params={"deleted": "true"}).json()["total"] == 2
    # Soft delete is about documents: chat history is untouched.
    assert any(item["id"] == thread["id"] for item in client.get("/api/conversations").json()["items"])

    erased = client.post("/api/documents/delete-all", json={"confirm": True, "permanent": True})
    body = erased.json()
    assert body["affected"] == 2
    # "Erase everything" leaves no user content behind: chat threads go too.
    assert body["conversations"] == 1
    assert client.get("/api/documents", params={"deleted": "true"}).json()["total"] == 0
    assert client.get("/api/conversations").json()["items"] == []


def test_interrupted_jobs_resume_and_retention(engine, clean_tables):
    from sqlalchemy import select, update
    from sqlalchemy.orm import Session

    from app.db.init_db import cleanup_expired_jobs, find_resumable_jobs, reconcile_orphan_jobs, requeue_running_jobs
    from app.models import DocumentChunk, IngestionJob

    # A completed doc whose job we fake as interrupted mid-embedding.
    with Session(engine) as session:
        from app.models import Document

        doc = Document(url="https://example.com/resume", normalized_url="https://example.com/resume", title="Resume Doc")
        session.add(doc)
        session.flush()
        session.add(
            DocumentChunk(
                document_id=doc.id,
                chunk_index=0,
                content=" resumable chunk text ".strip(),
                heading_path=None,
                block_type="paragraph",
                token_estimate=5,
                char_count=24,
                embedding=None,
            )
        )
        job = IngestionJob(document_id=doc.id, status="running", total_chunks=1, embedded_chunks=0, failed_chunks=0)
        session.add(job)
        session.commit()
        job_id, doc_id = str(job.id), str(doc.id)

    failed = reconcile_orphan_jobs(engine)
    assert failed == 0
    assert (job_id, doc_id) in find_resumable_jobs(engine)

    # Shutdown requeue: running -> queued (resumable), never stranded.
    with Session(engine) as session:
        session.execute(update(IngestionJob).where(IngestionJob.id == job.id).values(status="running"))
        session.commit()
    assert requeue_running_jobs(engine) == 1

    # Retention: an old terminal job is pruned, the queued one is not.
    with Session(engine) as session:
        old = IngestionJob(
            document_id=doc_id,
            status="completed",
            total_chunks=1,
            embedded_chunks=1,
            finished_at=datetime.now(UTC) - timedelta(days=120),
        )
        session.add(old)
        session.commit()
        old_id = str(old.id)
    assert cleanup_expired_jobs(engine, retention_days=90) == 1
    with Session(engine) as session:
        assert session.get(IngestionJob, old_id) is None
        assert session.get(IngestionJob, job_id) is not None


def test_provider_switch_lock_and_singleton_reset_safety():
    import asyncio

    from app.api.routers.providers import _switch_lock
    from app.services.embedding.service import get_embedding_provider, reset_embedding_provider

    assert isinstance(_switch_lock, asyncio.Lock)

    async def scenario():
        reset_embedding_provider()
        first = await get_embedding_provider()
        many = await asyncio.gather(*[get_embedding_provider() for _ in range(8)])
        assert all(item is first for item in many)
        reset_embedding_provider()
        second = await get_embedding_provider()
        assert second is not first

    asyncio.run(scenario())


def test_audit_feed_records_soft_delete(client, clean_tables):
    doc_id, _ = _ingest(client, title="Audit Doc", body=BODY + " auditprobe")
    assert client.request("DELETE", f"/api/documents/{doc_id}").status_code == 204
    feed = client.get("/api/audit", params={"limit": 10}).json()
    actions = [(row["action"], row["target_id"]) for row in feed["items"]]
    assert ("document.soft_delete", doc_id) in actions


def test_metrics_endpoint_exposition(client, clean_tables):
    _ingest(client, title="Metrics Doc", body=BODY + " metricsprobe")
    response = client.get("/api/metrics")
    assert response.status_code == 200, response.text
    assert "# HELP browser_intelligence_documents_total" in response.text
    assert "browser_intelligence_documents_total 1" in response.text
    assert "browser_intelligence_chunks_embedded" in response.text
