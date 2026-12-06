"""Local-guard regression tests (U-TEST-01).

Pins the guards the local-only design depends on: Host/Origin allowlist,
central body-size cap, and HTML sanitization on ingest. (Loopback bind
defaults and SSRF fetcher rules are covered in test_security_data_arch.py
and test_fetcher.py.)
"""

import time

from app.core.config import settings


def _wait_job(client, job_id: str) -> dict:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        payload = client.get(f"/api/ingest/status/{job_id}").json()
        if payload.get("status") in {"completed", "partial", "failed"}:
            return payload
        time.sleep(0.1)
    raise AssertionError(f"job {job_id} did not finish")


def test_host_guard_rejects_foreign_host(client):
    response = client.get("/api/health", headers={"Host": "evil.example.com"})
    assert response.status_code == 403


def test_size_cap_rejects_oversized_body(client, monkeypatch):
    monkeypatch.setattr(settings, "max_upload_mb", 1)
    response = client.post(
        "/api/ingest/text",
        json={"text": "x" * 1_200_000, "title": "Too Big", "tags": []},
    )
    assert response.status_code == 413


def test_ingested_html_is_sanitized(client, clean_tables, sample_page_html):
    response = client.post(
        "/api/ingest",
        json={
            "url": "https://example.com/sanitized",
            "html_content": sample_page_html,
            "title": "Sanitized Page",
        },
    )
    assert response.status_code in (200, 202), response.text
    body = response.json()
    assert _wait_job(client, body["job_id"])["status"] in {"completed", "partial"}

    preview = client.get(f"/api/documents/{body['document_id']}/preview").json()
    text = "\n".join(chunk["content"] for chunk in preview["chunks"])
    assert "<script" not in text
    assert "dataLayer" not in text
    assert "hidden modal" not in text
    assert "Understanding RAG" in text
