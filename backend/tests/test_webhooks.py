"""F-DEV-07 webhook tests: CRUD/validation, signed delivery to a real local
receiver, test-delivery endpoint, and event firing from the ingestion pipe.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest


class _Receiver:
    def __init__(self) -> None:
        self.hits: list[dict] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                outer.hits.append(
                    {"path": self.path, "headers": dict(self.headers), "body": body}
                )
                self.send_response(204)
                self.end_headers()

            def log_message(self, *args):  # silence
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/hook"

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def wait_for(self, event: str, timeout: float = 10.0) -> dict | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for hit in self.hits:
                if json.loads(hit["body"])["event"] == event:
                    return hit
            time.sleep(0.1)
        return None


@pytest.fixture()
def receiver():
    r = _Receiver()
    yield r
    r.stop()


def _header(hit: dict, name: str) -> str | None:
    for key, value in hit["headers"].items():
        if key.lower() == name.lower():
            return value
    return None


def _expected_signature(secret: str, body: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def test_webhook_crud_and_validation(client, clean_tables, receiver):
    created = client.post(
        "/api/webhooks",
        json={"url": receiver.url, "events": ["embedding.completed", "document.saved"], "secret": "s3cret"},
    )
    assert created.status_code == 201, created.text
    row = created.json()
    assert row["events"] == ["document.saved", "embedding.completed"]  # canonical order
    assert row["secret"] == "s3cret" and row["enabled"] is True

    bad_url = client.post("/api/webhooks", json={"url": "ftp://x/hook", "events": ["document.saved"]})
    assert bad_url.status_code == 422

    bad_event = client.post("/api/webhooks", json={"url": receiver.url, "events": ["everything"]})
    assert bad_event.status_code == 422

    no_events = client.post("/api/webhooks", json={"url": receiver.url, "events": []})
    assert no_events.status_code == 422

    auto = client.post("/api/webhooks", json={"url": receiver.url, "events": ["document.deleted"]})
    assert auto.status_code == 201 and auto.json()["secret"]  # auto-generated

    listed = client.get("/api/webhooks").json()
    assert listed["count"] == 2
    assert "document.saved" in listed["event_types"]

    patched = client.patch(f"/api/webhooks/{row['id']}", json={"enabled": False})
    assert patched.json()["enabled"] is False

    assert client.delete(f"/api/webhooks/{row['id']}").status_code == 204
    assert client.delete(f"/api/webhooks/{row['id']}").status_code == 404


def test_webhook_test_delivery_is_signed(client, clean_tables, receiver):
    created = client.post(
        "/api/webhooks",
        json={"url": receiver.url, "events": ["document.saved"], "secret": "topsecret"},
    ).json()

    result = client.post(f"/api/webhooks/{created['id']}/test")
    assert result.status_code == 200, result.text
    assert result.json()["ok"] is True

    hit = receiver.wait_for("webhook.test", timeout=3)
    assert hit is not None
    assert _header(hit, "X-BI-Event") == "webhook.test"
    assert _header(hit, "X-BI-Signature") == _expected_signature("topsecret", hit["body"])
    payload = json.loads(hit["body"])
    assert payload["data"]["message"].startswith("This is a test delivery")


def test_ingest_fires_saved_and_embedding_events(client, clean_tables, receiver):
    client.post(
        "/api/webhooks",
        json={
            "url": receiver.url,
            "events": ["document.saved", "embedding.completed"],
            "secret": "hook-secret",
        },
    )

    response = client.post(
        "/api/ingest/text",
        json={"title": "Webhook probe", "text": "Readable body text for the webhook probe document. " * 4},
    )
    assert response.status_code == 202, response.text

    saved = receiver.wait_for("document.saved", timeout=10)
    assert saved is not None
    assert _header(saved, "X-BI-Signature") == _expected_signature("hook-secret", saved["body"])
    data = json.loads(saved["body"])["data"]
    assert data["title"] == "Webhook probe"
    assert b"Readable body text" not in saved["body"]  # payloads never carry page text

    done = receiver.wait_for("embedding.completed", timeout=15)
    assert done is not None
    assert json.loads(done["body"])["data"]["status"] == "completed"


def test_disabled_subscription_receives_nothing(client, clean_tables, receiver):
    created = client.post(
        "/api/webhooks",
        json={"url": receiver.url, "events": ["document.saved"]},
    ).json()
    client.patch(f"/api/webhooks/{created['id']}", json={"enabled": False})

    response = client.post(
        "/api/ingest/text",
        json={"title": "Quiet probe", "text": "Body text that should trigger no webhook at all. " * 4},
    )
    assert response.status_code == 202
    time.sleep(1.5)
    assert receiver.hits == []
