"""
Collection-scoped ingestion + bulk move (F-COLL-01).

Two behaviours the Library's collection panel promised and did not keep:

1. **Ingestion follows the selection.** Whatever the user adds while a
   collection is selected - a dropped file, a URL, a note, a bulk save, a
   bookmark import, a corpus restore - is filed into THAT collection, in the same
   transaction as the document, and never lands unfiled. Re-saving the same
   document refreshes the membership too.
2. **A selection (or everything) can be moved in one action.** The row menu's
   move only ever moved one document; the bulk endpoint covers a checkbox
   selection and the whole corpus, and each moved document leaves every other
   collection.
"""

from __future__ import annotations

import io
import uuid

import pytest

from app.services.sample_data import SAMPLE_DOCS
from tests.test_api_integration import ingest_text  # noqa: F401 - shared ingest helper

pytestmark = pytest.mark.usefixtures("clean_tables")


def make_collection(client, name: str) -> str:
    response = client.post("/api/collections", json={"name": name})
    assert response.status_code in (200, 201), response.text
    return response.json()["id"]


def collection_ids_of(client, document_id: str) -> list[str]:
    response = client.get(f"/api/documents/{document_id}")
    assert response.status_code == 200, response.text
    return list(response.json().get("collection_ids") or [])


def test_text_ingest_files_into_the_selected_collection(client) -> None:
    collection_id = make_collection(client, "scoped-ingest")

    response = client.post(
        "/api/ingest/text",
        json={
            "text": "A note filed into a collection the moment it is saved. " + uuid.uuid4().hex,
            "title": "Scoped note",
            "collection_id": collection_id,
        },
    )
    assert response.status_code in (200, 202), response.text
    document_id = response.json()["document_id"]

    assert collection_ids_of(client, document_id) == [collection_id]
    listing = client.get("/api/documents", params={"collection_id": collection_id}).json()
    assert any(item["id"] == document_id for item in listing["items"])


def test_url_and_bulk_ingest_file_into_the_selected_collection(client, monkeypatch) -> None:
    collection_id = make_collection(client, "scoped-url")

    # A monkeypatched fetch keeps this test about the COLLECTION, not about the
    # network: a real URL would make it fail on example.com's JS shell (or on an
    # offline machine) for reasons that have nothing to do with the behaviour.
    static = "<html><body><h1>Fetched page</h1><p>" + ("static text paragraph. " * 12) + "</p></body></html>"

    async def fake_fetch(url: str):
        return static, "Fetched page"

    monkeypatch.setattr("app.services.ingestion.pipeline.fetcher.fetch_html", fake_fetch)

    response = client.post(
        "/api/ingest/url",
        json={"url": "https://example.com/article", "collection_id": collection_id},
    )
    assert response.status_code in (200, 202), response.text
    document_id = response.json()["document_id"]
    assert collection_ids_of(client, document_id) == [collection_id]

    bulk = client.post(
        "/api/ingest/bulk",
        json={
            "items": [{"url": "https://example.com/article", "text": "inline body " + uuid.uuid4().hex}],
            "fetch": False,
            "collection_id": collection_id,
        },
    )
    assert bulk.status_code in (200, 202), bulk.text
    assert bulk.json()["count"] == 1
    bulk_document_id = bulk.json()["accepted"][0]["document_id"]
    assert collection_ids_of(client, bulk_document_id) == [collection_id]


def test_dropped_file_files_into_the_selected_collection(client) -> None:
    collection_id = make_collection(client, "scoped-drop")

    response = client.post(
        "/api/ingest/file",
        files={"files": ("note.md", b"# Dropped into a collection\n\n" + uuid.uuid4().hex.encode() * 4, "text/markdown")},
        data={"collection_id": collection_id},
    )
    assert response.status_code == 200, response.text
    accepted = response.json()["accepted"]
    assert len(accepted) == 1
    assert collection_ids_of(client, accepted[0]["document_id"]) == [collection_id]


def test_corpus_import_files_into_the_selected_collection(client) -> None:
    collection_id = make_collection(client, "scoped-import")
    document_id, _ = ingest_text(client, title="Export me", body="A document that will be exported and re-imported " + uuid.uuid4().hex)

    exported = client.get("/api/documents/export").json()
    assert exported["version"] == 1

    response = client.post("/api/documents/import", json={**exported, "collection_id": collection_id})
    assert response.status_code == 200, response.text
    assert response.json()["imported"] >= 1
    assert collection_ids_of(client, document_id) == [collection_id]


def test_re_saving_refreshes_the_membership_not_duplicates_it(client) -> None:
    collection_id = make_collection(client, "scoped-resave")
    url = f"https://example.com/resave-{uuid.uuid4().hex[:8]}"

    first = client.post("/api/ingest/text", json={"text": "Resaved note body " + uuid.uuid4().hex, "url": url, "collection_id": collection_id})
    document_id = first.json()["document_id"]

    second = client.post("/api/ingest/text", json={"text": "Resaved note body " + uuid.uuid4().hex, "url": url, "collection_id": collection_id})
    assert second.json()["document_id"] == document_id, "same URL must upsert, not duplicate"
    assert collection_ids_of(client, document_id) == [collection_id]


def test_bulk_move_moves_a_selection_and_leaves_others_alone(client) -> None:
    source = make_collection(client, "from-here")
    target = make_collection(client, "to-here")
    keep = make_collection(client, "keep-here")

    moved_ids = []
    for index in range(2):
        document_id, _ = ingest_text(client, title=f"Move me {index}", body=f"bulk move body {index} " + uuid.uuid4().hex)
        client.post(f"/api/documents/{document_id}/collections/{source}")
        client.post(f"/api/documents/{document_id}/collections/{keep}")
        moved_ids.append(document_id)
    bystander, _ = ingest_text(client, title="Stay put", body="bystander body " + uuid.uuid4().hex)

    response = client.post("/api/documents/move-collection", json={"ids": moved_ids, "collection_id": target})
    assert response.status_code == 200, response.text
    assert response.json()["moved"] == len(moved_ids)
    assert response.json()["name"] == "to-here"

    for document_id in moved_ids:
        assert collection_ids_of(client, document_id) == [target], "a move must leave every other collection"
    assert collection_ids_of(client, bystander) == [], "documents outside the selection are untouched"


def test_bulk_move_all_moves_every_live_document(client) -> None:
    target = make_collection(client, "everything-here")
    ids = [
        ingest_text(client, title=f"All me {index}", body=f"all move body {index} " + uuid.uuid4().hex)[0]
        for index in range(3)
    ]

    response = client.post("/api/documents/move-collection", json={"all": True, "collection_id": target})
    assert response.status_code == 200, response.text
    assert response.json()["moved"] >= 3

    for document_id in ids:
        assert collection_ids_of(client, document_id) == [target]
    # Nothing is left unfiled in the live corpus.
    unfiled = client.get("/api/documents", params={"unfiled": "true"}).json()
    assert unfiled["total"] == 0


def test_bulk_move_rejects_a_request_with_no_target_scope(client) -> None:
    collection_id = make_collection(client, "reject-here")
    assert client.post("/api/documents/move-collection", json={"collection_id": collection_id}).status_code == 422
    assert client.post("/api/documents/move-collection", json={"ids": []}).status_code == 422


def test_bulk_move_reports_an_unknown_collection(client) -> None:
    document_id, _ = ingest_text(client, title="Orphan", body="orphan body " + uuid.uuid4().hex)
    response = client.post(
        "/api/documents/move-collection",
        json={"ids": [document_id], "collection_id": str(uuid.uuid4())},
    )
    assert response.status_code == 404
    assert collection_ids_of(client, document_id) == []