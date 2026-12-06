"""F-UX-03/04/05/08/09/10/11 backend tests: collections, saved views, stars,
answer feedback, suggested follow-ups, single-answer export, file dropzone."""

from __future__ import annotations

import pytest

from app.api.routers.ingest import decode_upload


def _ingest_text(client, title: str, text: str) -> str:
    response = client.post("/api/ingest/text", json={"text": text, "title": title})
    assert response.status_code == 202, response.text
    return response.json()["document_id"]


def _seed_thread(engine):
    """One conversation with a user question + a sourced assistant answer."""
    from sqlalchemy.orm import Session

    from app.models import Conversation, Message

    with Session(engine) as session:
        conversation = Conversation(title="Chunking question")
        session.add(conversation)
        session.flush()
        user = Message(
            conversation_id=conversation.id,
            role="user",
            content="How should I choose a chunk size?",
        )
        assistant = Message(
            conversation_id=conversation.id,
            role="assistant",
            content="Split on headings first, then cap the size [1].",
            model="test-model",
            sources=[
                {
                    "citation": 1,
                    "document_id": "d1",
                    "chunk_id": "c1",
                    "chunk_index": 0,
                    "title": "Chunking strategies",
                    "url": "https://example.com/chunking",
                    "heading_path": "Guides > Chunking",
                    "snippet": "A 15 percent overlap keeps sentences intact.",
                }
            ],
        )
        session.add_all([user, assistant])
        session.commit()
        return conversation.id, user.id, assistant.id


# --------------------------------------------------------------------------- #
# F-UX-03 collections + F-UX-10 star
# --------------------------------------------------------------------------- #


def test_collection_crud_and_duplicate_conflict(client, clean_tables):
    created = client.post("/api/collections", json={"name": "Research"})
    assert created.status_code == 201, created.text
    collection_id = created.json()["id"]

    duplicate = client.post("/api/collections", json={"name": "research"})
    assert duplicate.status_code == 409

    renamed = client.patch(f"/api/collections/{collection_id}", json={"name": "Deep research"})
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Deep research"

    listed = client.get("/api/collections").json()
    assert listed["count"] == 1
    assert listed["items"][0]["document_count"] == 0


def test_star_and_collection_assignment_are_filterable(client, clean_tables):
    alpha = _ingest_text(client, "Alpha doc", "Alpha body text about chunking strategies and overlap settings.")
    beta = _ingest_text(client, "Beta doc", "Beta body text about embedding models and rerankers in practice.")

    collection_id = client.post("/api/collections", json={"name": "Reading"}).json()["id"]

    starred = client.patch(f"/api/documents/{alpha}", json={"starred": True})
    assert starred.status_code == 200 and starred.json()["starred"] is True

    filed = client.patch(f"/api/documents/{alpha}", json={"collection_id": collection_id})
    assert filed.json()["collection_id"] == collection_id

    only_starred = client.get("/api/documents", params={"starred": "true"}).json()
    assert [item["id"] for item in only_starred["items"]] == [alpha]

    in_collection = client.get("/api/documents", params={"collection_id": collection_id}).json()
    assert [item["id"] for item in in_collection["items"]] == [alpha]

    unfiled = client.get("/api/documents", params={"unfiled": "true"}).json()
    assert [item["id"] for item in unfiled["items"]] == [beta]

    # sort=starred puts the starred document first even though beta is newer.
    sorted_first = client.get("/api/documents", params={"sort": "starred"}).json()
    assert sorted_first["items"][0]["id"] == alpha

    # Clearing with an explicit null (not omitting the field) unfiles it.
    cleared = client.patch(f"/api/documents/{alpha}", json={"collection_id": None})
    assert cleared.json()["collection_id"] is None


def test_deleting_a_collection_unfiles_but_keeps_documents(client, clean_tables):
    doc_id = _ingest_text(client, "Keep me", "This document must survive its collection being deleted.")
    collection_id = client.post("/api/collections", json={"name": "Temporary"}).json()["id"]
    client.patch(f"/api/documents/{doc_id}", json={"collection_id": collection_id})

    deleted = client.delete(f"/api/collections/{collection_id}")
    assert deleted.status_code == 204

    fetched = client.get(f"/api/documents/{doc_id}")
    assert fetched.status_code == 200
    assert fetched.json()["collection_id"] is None


def test_patch_with_unknown_collection_is_404(client, clean_tables):
    import uuid

    doc_id = _ingest_text(client, "Nowhere", "Body text that belongs nowhere in particular at all.")
    missing = client.patch(f"/api/documents/{doc_id}", json={"collection_id": str(uuid.uuid4())})
    assert missing.status_code == 404


# --------------------------------------------------------------------------- #
# F-UX-04 saved views
# --------------------------------------------------------------------------- #


def test_saved_views_round_trip(client, clean_tables):
    created = client.post(
        "/api/saved-views",
        json={"name": "Starred research", "params": {"starred": True, "q": "chunking", "sort": "starred"}},
    )
    assert created.status_code == 201, created.text
    view = created.json()
    assert view["params"]["starred"] is True

    listed = client.get("/api/saved-views").json()
    assert [item["name"] for item in listed["items"]] == ["Starred research"]

    assert client.delete(f"/api/saved-views/{view['id']}").status_code == 204
    assert client.get("/api/saved-views").json()["count"] == 0
    assert client.delete(f"/api/saved-views/{view['id']}").status_code == 404


# --------------------------------------------------------------------------- #
# F-UX-08 feedback, F-UX-09 suggestions, F-UX-11 export
# --------------------------------------------------------------------------- #


def test_answer_feedback_lifecycle(client, engine, clean_tables):
    conversation_id, user_id, assistant_id = _seed_thread(engine)
    base = f"/api/conversations/{conversation_id}/messages"

    up = client.post(f"{base}/{assistant_id}/feedback", json={"rating": "up"})
    assert up.status_code == 200, up.text
    assert up.json()["feedback"] == "up"
    assert up.json()["feedback_at"]

    flagged = client.post(f"{base}/{assistant_id}/feedback", json={"rating": "wrong_citation", "note": "[1] is off"})
    assert flagged.json()["feedback"] == "wrong_citation"
    assert flagged.json()["feedback_note"] == "[1] is off"

    legacy = client.post(f"{base}/{assistant_id}/feedback", json={"rating": -1})
    assert legacy.json()["feedback"] == "down"

    cleared = client.post(f"{base}/{assistant_id}/feedback", json={"rating": None})
    assert cleared.json()["feedback"] is None
    assert cleared.json()["feedback_at"] is None

    # A user message cannot be rated, and another thread's message is invisible.
    assert client.post(f"{base}/{user_id}/feedback", json={"rating": "up"}).status_code == 422
    assert client.post(f"{base}/00000000-0000-0000-0000-000000000000/feedback", json={"rating": "up"}).status_code == 404


def test_suggested_followups_come_from_the_answers_sources(client, engine, clean_tables):
    conversation_id, _user_id, assistant_id = _seed_thread(engine)
    response = client.get(f"/api/conversations/{conversation_id}/messages/{assistant_id}/suggestions")
    assert response.status_code == 200, response.text
    suggestions = response.json()["suggestions"]
    assert 1 <= len(suggestions) <= 3
    assert any("Chunking strategies" in item for item in suggestions)
    assert any("Guides > Chunking" in item for item in suggestions)


def test_single_answer_export_markdown_and_json(client, engine, clean_tables):
    conversation_id, _user_id, assistant_id = _seed_thread(engine)

    markdown = client.get(f"/api/conversations/{conversation_id}/messages/{assistant_id}/export")
    assert markdown.status_code == 200, markdown.text
    assert "attachment" in markdown.headers.get("content-disposition", "")
    body = markdown.text
    assert "How should I choose a chunk size?" in body
    assert "Split on headings first" in body
    assert "Chunking strategies" in body
    assert "15 percent overlap" in body

    payload = client.get(
        f"/api/conversations/{conversation_id}/messages/{assistant_id}/export", params={"format": "json"}
    ).json()
    assert payload["question"].startswith("How should I choose")
    assert payload["message"]["content"].startswith("Split on headings")


# --------------------------------------------------------------------------- #
# F-UX-05 file dropzone
# --------------------------------------------------------------------------- #


def test_decode_upload_classifies_text_and_html():
    kind, text = decode_upload("notes.md", b"# Title\n\nSome readable markdown body text here.")
    assert kind == "text" and "markdown body" in text

    kind, _html = decode_upload("page.html", b"<html><body><p>Hi there</p></body></html>")
    assert kind == "html"

    # HTML is sniffed from content even with a misleading extension.
    kind, _sniffed = decode_upload("blob.txt", b"<!doctype html><html><body>x</body></html>")
    assert kind == "html"


def test_decode_upload_rejects_unsupported_types():
    with pytest.raises(ValueError, match="Unsupported file type"):
        decode_upload("archive.zip", b"PK\x03\x04not really a zip")


def test_file_ingest_indexes_a_dropped_text_file(client, clean_tables):
    files = [("files", ("meeting-notes.txt", b"## Decision\n\nWe keep top_k at six because recall matters more here.", "text/plain"))]
    response = client.post("/api/ingest/file", files=files, data={"tags": "notes"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["count"] == 1
    assert body["rejected"] == []
    assert body["accepted"][0]["filename"] == "meeting-notes.txt"

    found = client.get("/api/documents", params={"q": "meeting-notes"}).json()
    assert found["total"] == 1


def test_file_ingest_reports_bad_files_without_failing_the_drop(client, clean_tables):
    files = [
        ("files", ("good.txt", b"A perfectly ordinary text file with enough readable words inside it.", "text/plain")),
        ("files", ("evil.exe", b"MZ this is not a text file at all, honestly.", "application/octet-stream")),
    ]
    response = client.post("/api/ingest/file", files=files)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["count"] == 1
    assert body["rejected"][0]["filename"] == "evil.exe"
    assert "Unsupported" in body["rejected"][0]["error"]


# --------------------------------------------------------------------------- #
# F-UX-03 move/copy: many-to-many memberships
# --------------------------------------------------------------------------- #


def _make_collection(client, name: str) -> str:
    response = client.post("/api/collections", json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def test_copy_keeps_document_in_both_collections(client, clean_tables):
    doc_id = _ingest_text(client, "Shared doc", "A document that belongs to two collections at once please.")
    first = _make_collection(client, "First")
    second = _make_collection(client, "Second")

    filed = client.patch(f"/api/documents/{doc_id}", json={"collection_id": first})
    assert filed.json()["collection_ids"] == [first]

    copied = client.post(f"/api/documents/{doc_id}/collections/{second}")
    assert copied.status_code == 200, copied.text
    assert set(copied.json()["collection_ids"]) == {first, second}
    # The legacy primary pointer stays on the first collection.
    assert copied.json()["collection_id"] == first

    for cid in (first, second):
        listed = client.get("/api/documents", params={"collection_id": cid}).json()
        assert [item["id"] for item in listed["items"]] == [doc_id]

    counts = {item["name"]: item["document_count"] for item in client.get("/api/collections").json()["items"]}
    assert counts == {"First": 1, "Second": 1}

    unfiled = client.get("/api/documents", params={"unfiled": "true"}).json()
    assert unfiled["total"] == 0


def test_move_leaves_every_other_collection(client, clean_tables):
    doc_id = _ingest_text(client, "Moving doc", "This document moves so only the new collection keeps it.")
    first = _make_collection(client, "Origin")
    second = _make_collection(client, "Destination")
    third = _make_collection(client, "Bystander")
    client.patch(f"/api/documents/{doc_id}", json={"collection_ids": [first, second]})

    moved = client.post(f"/api/documents/{doc_id}/move-collection", json={"collection_id": third})
    assert moved.status_code == 200, moved.text
    assert moved.json()["collection_ids"] == [third]
    assert moved.json()["collection_id"] == third

    for cid in (first, second):
        assert client.get("/api/documents", params={"collection_id": cid}).json()["total"] == 0
    assert client.get("/api/documents", params={"collection_id": third}).json()["total"] == 1


def test_remove_one_membership_and_patch_replaces_set(client, clean_tables):
    doc_id = _ingest_text(client, "Patch me", "Memberships replaced wholesale through the patch endpoint.")
    first = _make_collection(client, "Alpha")
    second = _make_collection(client, "Beta")
    client.patch(f"/api/documents/{doc_id}", json={"collection_ids": [first, second]})

    removed = client.request("DELETE", f"/api/documents/{doc_id}/collections/{first}")
    assert removed.status_code == 200, removed.text
    assert removed.json()["collection_ids"] == [second]
    assert removed.json()["collection_id"] == second

    replaced = client.patch(f"/api/documents/{doc_id}", json={"collection_ids": []})
    assert replaced.json()["collection_ids"] == []
    assert replaced.json()["collection_id"] is None
    assert client.get("/api/documents", params={"unfiled": "true"}).json()["total"] == 1

    missing = client.post(f"/api/documents/{doc_id}/collections/00000000-0000-0000-0000-000000000000")
    assert missing.status_code == 404


def test_deleting_a_collection_drops_only_its_membership(client, clean_tables):
    doc_id = _ingest_text(client, "Survivor", "Deleting one collection must not unfile the other one.")
    first = _make_collection(client, "Doomed")
    second = _make_collection(client, "Keeper")
    client.patch(f"/api/documents/{doc_id}", json={"collection_ids": [first, second]})

    assert client.delete(f"/api/collections/{first}").status_code == 204

    fetched = client.get(f"/api/documents/{doc_id}").json()
    assert fetched["collection_ids"] == [second]
    assert client.get("/api/documents", params={"collection_id": second}).json()["total"] == 1
