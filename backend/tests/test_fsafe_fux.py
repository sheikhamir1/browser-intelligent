"""F-SAFE-01/02/04/05 + F-UX-15 backend tests: local-only config flag, never-save
list + enforcement, encrypted export/import round-trip, env security findings,
and the unified activity timeline."""

from __future__ import annotations

import json

import pytest

from app.core.config import Settings, is_loopback_host
from app.services import corpus_crypto
from app.services.never_save import host_of_url, matches, normalize_pattern


def _ingest_text(client, title: str, text: str) -> str:
    response = client.post("/api/ingest/text", json={"text": text, "title": title})
    assert response.status_code == 202, response.text
    return response.json()["document_id"]


# --------------------------------------------------------------------------- #
# F-SAFE-02 never-save: pattern semantics (mirrors the extension matcher)
# --------------------------------------------------------------------------- #


def test_never_save_pattern_semantics():
    assert normalize_pattern("https://www.Bank.Example.com/login?x=1") == "bank.example.com"
    assert normalize_pattern("*.Internal.Example.com/path") == "*.internal.example.com"
    assert normalize_pattern("  ") == ""
    assert normalize_pattern("*") == ""

    patterns = ["bank.example.com", "*.internal.example.com"]
    assert matches(host_of_url("https://bank.example.com/login"), patterns) == "bank.example.com"
    assert matches(host_of_url("https://app.internal.example.com/x"), patterns) == "*.internal.example.com"
    assert matches(host_of_url("https://internal.example.com/x"), patterns) == "*.internal.example.com"
    assert matches(host_of_url("https://example.com/x"), patterns) is None
    assert matches("", patterns) is None


def test_never_save_crud_and_check(client, clean_tables):
    created = client.post("/api/never-save", json={"pattern": "https://www.Bank.Example.com/login"})
    assert created.status_code == 201, created.text
    assert created.json()["pattern"] == "bank.example.com"
    rule_id = created.json()["id"]

    duplicate = client.post("/api/never-save", json={"pattern": "bank.example.com"})
    assert duplicate.status_code == 409

    blank = client.post("/api/never-save", json={"pattern": "https://"})
    assert blank.status_code in (400, 422)

    listed = client.get("/api/never-save").json()
    assert [item["pattern"] for item in listed["items"]] == ["bank.example.com"]

    blocked = client.post("/api/never-save/check", json={"url": "https://bank.example.com/login"}).json()
    assert blocked["blocked"] is True and blocked["pattern"] == "bank.example.com"

    allowed = client.post("/api/never-save/check", json={"url": "https://example.com/post"}).json()
    assert allowed["blocked"] is False

    assert client.delete(f"/api/never-save/{rule_id}").status_code == 204
    assert client.get("/api/never-save").json()["count"] == 0
    assert client.delete(f"/api/never-save/{rule_id}").status_code == 404


def test_never_save_blocks_ingest_but_import_restores(client, clean_tables):
    assert client.post("/api/never-save", json={"pattern": "blocked.example.com"}).status_code == 201

    blocked = client.post(
        "/api/ingest",
        json={
            "url": "https://blocked.example.com/article",
            "title": "Blocked page",
            "html_content": "<html><body><article>" + ("Readable body text. " * 30) + "</article></body></html>",
        },
    )
    assert blocked.status_code == 422, blocked.text
    assert "do-not-save list" in blocked.text

    # Corpus import is a restore, not a save: it bypasses the list on purpose.
    restored = client.post(
        "/api/documents/import",
        json={
            "version": 1,
            "documents": [
                {
                    "url": "https://blocked.example.com/article",
                    "title": "Restored page",
                    "chunks": [{"chunk_index": 0, "content": "Restored chunk text about local-first knowledge tools."}],
                }
            ],
        },
    )
    assert restored.status_code == 200, restored.text
    assert restored.json()["imported"] == 1


def test_never_save_blocks_url_fetch_before_network(client, clean_tables):
    """POST /ingest/url (and pipeline.ingest_url) refuse BEFORE any fetch."""
    import asyncio

    from app.core.exceptions import ValidationError
    from app.services.ingestion import pipeline

    assert client.post("/api/never-save", json={"pattern": "blocked.example.com"}).status_code == 201

    with pytest.raises(ValidationError, match="do-not-save list"):
        asyncio.run(pipeline.ingest_url("https://blocked.example.com/article"))

    response = client.post("/api/ingest/url", json={"url": "https://blocked.example.com/article"})
    assert response.status_code == 422, response.text
    assert "do-not-save list" in response.text


# --------------------------------------------------------------------------- #
# F-SAFE-04 encrypted export/import
# --------------------------------------------------------------------------- #


def test_encrypted_export_round_trip_and_wrong_passphrase(client, clean_tables):
    _ingest_text(client, "Secret santa", "A document destined for the encrypted export round trip test.")

    exported = client.post("/api/documents/export/encrypted", json={"passphrase": "correct-horse-9"})
    assert exported.status_code == 200, exported.text
    envelope = exported.json()
    assert envelope["format"] == "birag-encrypted"
    assert envelope["documents"] == 1
    assert "correct-horse" not in json.dumps(envelope)

    plaintext = corpus_crypto.decrypt_export("correct-horse-9", envelope)
    data = json.loads(plaintext)
    assert data["documents"][0]["title"] == "Secret santa"

    with pytest.raises(corpus_crypto.DecryptError):
        corpus_crypto.decrypt_export("wrong-passphrase-1", envelope)

    wrong = client.post(
        "/api/documents/import/encrypted",
        json={"passphrase": "wrong-passphrase-1", "envelope": envelope},
    )
    assert wrong.status_code == 422

    imported = client.post(
        "/api/documents/import/encrypted",
        json={"passphrase": "correct-horse-9", "envelope": envelope},
    )
    assert imported.status_code == 200, imported.text
    assert imported.json()["imported"] == 1


def test_encrypted_export_rejects_short_passphrase(client, clean_tables):
    response = client.post("/api/documents/export/encrypted", json={"passphrase": "short"})
    assert response.status_code == 422


# --------------------------------------------------------------------------- #
# F-SAFE-01 + F-SAFE-05: local-only flag and env findings
# --------------------------------------------------------------------------- #


def test_config_reports_local_only_security_block(client, clean_tables):
    config = client.get("/api/config").json()
    from app.core.config import settings

    assert config["security"]["local_only"] == settings.local_only
    assert config["security"]["backend_host"] == settings.backend_host


def test_env_findings_flag_defaults_and_exposure():
    default_ids = {f["id"] for f in Settings(postgres_password="postgres").env_security_findings()}
    assert "postgres_password_default" in default_ids

    strong_ids = {f["id"] for f in Settings(postgres_password="a-long-random-secret-42").env_security_findings()}
    assert "postgres_password_default" not in strong_ids
    assert "postgres_password_short" not in strong_ids

    exposed_ids = {
        f["id"] for f in Settings(postgres_password="a-long-random-secret-42", backend_host="0.0.0.0").env_security_findings()
    }
    assert "backend_host_exposed" in exposed_ids

    assert is_loopback_host("127.0.0.1") and is_loopback_host("localhost") and is_loopback_host("::1")
    assert not is_loopback_host("0.0.0.0")


def test_local_only_override_silences_container_bind_false_positive():
    # The Docker stack binds 0.0.0.0 *inside* the container but publishes only
    # loopback on the host; LOCAL_ONLY_OVERRIDE=true must report local-only and
    # drop the exposure finding (the "Network-exposed" badge false positive).
    cfg = Settings(
        postgres_password="a-long-random-secret-42",
        backend_host="0.0.0.0",
        local_only_override=True,
    )
    assert cfg.local_only is True
    assert "backend_host_exposed" not in {f["id"] for f in cfg.env_security_findings()}


def test_env_missing_not_reported_when_env_supplied(tmp_path, monkeypatch):
    # Docker injects config as environment variables (compose env_file), so the
    # image has no .env file yet is fully configured — "No .env file found" is a
    # false positive there.
    from app.core import config as config_mod

    monkeypatch.setattr(config_mod, "ENV_FILE", tmp_path / ".env")
    monkeypatch.setattr(config_mod, "REPO_ROOT", tmp_path)
    monkeypatch.setenv("POSTGRES_PASSWORD", "a-long-random-secret-42")

    ids = {f["id"] for f in Settings(postgres_password="a-long-random-secret-42").env_security_findings()}
    assert "env_missing" not in ids


def test_env_missing_reported_when_nothing_supplied(tmp_path, monkeypatch):
    from app.core import config as config_mod

    monkeypatch.setattr(config_mod, "ENV_FILE", tmp_path / ".env")
    monkeypatch.setattr(config_mod, "REPO_ROOT", tmp_path)
    for key in (
        "POSTGRES_PASSWORD",
        "POSTGRES_USER",
        "LLM_PROVIDER",
        "EMBEDDING_PROVIDER",
        "GOOGLE_API_KEY",
        "NVIDIA_API_KEY",
    ):
        monkeypatch.delenv(key, raising=False)

    ids = {f["id"] for f in Settings(postgres_password="a-long-random-secret-42").env_security_findings()}
    assert "env_missing" in ids


def test_env_check_endpoint_shape(client, clean_tables):
    response = client.get("/api/security/env-check")
    assert response.status_code == 200, response.text
    body = response.json()
    assert "findings" in body and "summary" in body
    assert body["summary"]["total"] == len(body["findings"])
    for finding in body["findings"]:
        assert set(finding) >= {"id", "severity", "title", "detail", "fix"}


def test_version_endpoint_reports_app_identity(client, clean_tables):
    from app.core.config import settings

    response = client.get("/api/version")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["name"] == settings.app_name
    assert body["version"] == settings.app_version
    assert body["environment"] == settings.environment
    assert body["api_prefix"] == "/api"
    assert body["docs_enabled"] == settings.enable_api_docs
    assert body["docs_url"] == ("/docs" if settings.enable_api_docs else None)


# --------------------------------------------------------------------------- #
# F-UX-15 unified activity timeline
# --------------------------------------------------------------------------- #


def test_activity_merges_saves_questions_answers_and_jobs(client, engine, clean_tables):
    from sqlalchemy.orm import Session

    from app.models import Conversation, Message

    doc_id = _ingest_text(client, "Timeline doc", "A saved document that should show up as a save entry.")
    with Session(engine) as session:
        conversation = Conversation(title="Timeline thread")
        session.add(conversation)
        session.flush()
        session.add_all(
            [
                Message(conversation_id=conversation.id, role="user", content="What is local-first?"),
                Message(
                    conversation_id=conversation.id,
                    role="assistant",
                    content="Local-first means your data stays on your machine [1].",
                    model="test-model",
                    sources=[{"citation": 1, "title": "Local-first", "snippet": "s"}],
                ),
            ]
        )
        session.commit()

    everything = client.get("/api/activity", params={"limit": 50}).json()
    kinds = {item["kind"] for item in everything["items"]}
    assert {"save", "question", "answer"} <= kinds
    assert any(item["meta"].get("document_id") == doc_id for item in everything["items"] if item["kind"] == "save")
    # Newest first.
    stamps = [item["at"] for item in everything["items"] if item["at"]]
    assert stamps == sorted(stamps, reverse=True)

    answers = client.get("/api/activity", params={"kind": "answer"}).json()
    assert answers["items"] and all(item["kind"] == "answer" for item in answers["items"])
    assert answers["items"][0]["meta"]["sources"] == 1

    saves = client.get("/api/activity", params={"kind": "save"}).json()
    assert all(item["kind"] == "save" for item in saves["items"])

    # Jobs are excluded from the unfiltered feed (a save already represents
    # its job) but remain available through their own filter.
    from datetime import UTC, datetime

    from app.models import IngestionJob

    with Session(engine) as session:
        session.add(
            IngestionJob(
                document_id=doc_id,
                status="completed",
                total_chunks=3,
                embedded_chunks=3,
                finished_at=datetime.now(UTC),
            )
        )
        session.commit()

    everything = client.get("/api/activity", params={"limit": 50}).json()
    assert all(item["kind"] != "job" for item in everything["items"])
    jobs = client.get("/api/activity", params={"kind": "job"}).json()
    assert jobs["items"] and all(item["kind"] == "job" for item in jobs["items"])


def test_activity_groups_bulk_import_bursts(client, engine, clean_tables):
    """Per-document import audit rows collapse into one entry per burst."""
    from datetime import UTC, datetime, timedelta

    from sqlalchemy.orm import Session

    from app.models import AuditEvent

    now = datetime.now(UTC)
    with Session(engine) as session:
        for seconds_ago in (0, 10, 20, 300):
            session.add(
                AuditEvent(
                    action="document.import",
                    target_type="document",
                    target_id="t",
                    detail={"url": "https://example.com/a"},
                    created_at=now - timedelta(seconds=seconds_ago),
                )
            )
        session.commit()

    imports = client.get("/api/activity", params={"kind": "import"}).json()
    assert imports["count"] == 2
    assert imports["items"][0]["title"] == "Imported 3 documents"
    assert imports["items"][0]["meta"]["count"] == 3

    bad = client.get("/api/activity", params={"kind": "bogus"})
    assert bad.status_code == 422
