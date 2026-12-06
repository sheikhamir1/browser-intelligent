"""F-USR-05 bookmark import + F-USR-06 sample dataset backend tests."""

from __future__ import annotations

from app.services.bookmarks import parse_bookmarks
from app.services.sample_data import SAMPLE_DOCS

BOOKMARKS_HTML = b"""<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE><H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1">Work_Projects</H3>
    <DL><p>
        <DT><A HREF="https://example.com/alpha" ADD_DATE="1">Alpha page</A>
        <DT><H3 ADD_DATE="1">Research</H3>
        <DL><p>
            <DT><A HREF="https://example.com/beta" ADD_DATE="1">Beta page</A>
            <DT><A HREF="https://example.com/alpha" ADD_DATE="1">Alpha duplicate</A>
        </DL><p>
    </DL><p>
    <DT><A HREF="https://blocked.example.net/secret" ADD_DATE="1">Blocked</A>
    <DT><A HREF="javascript:void(0)">Not a page</A>
</DL><p>
"""


def test_parse_bookmarks_nested_folders_tags_and_dedupe():
    items = parse_bookmarks(BOOKMARKS_HTML)
    urls = [item["url"] for item in items]
    # duplicate alpha collapsed; javascript: filtered
    assert urls == [
        "https://example.com/alpha",
        "https://example.com/beta",
        "https://blocked.example.net/secret",
    ]
    by_url = {item["url"]: item for item in items}
    assert by_url["https://example.com/alpha"]["tags"] == ["work-projects"]
    assert by_url["https://example.com/beta"]["tags"] == ["work-projects", "research"]
    assert by_url["https://example.com/beta"]["title"] == "Beta page"
    assert by_url["https://blocked.example.net/secret"]["folders"] == []


def test_bookmarks_endpoint_filters_blocked_and_queues_rest(client, clean_tables):
    assert client.post("/api/never-save", json={"pattern": "blocked.example.net"}).status_code == 201

    response = client.post(
        "/api/ingest/bookmarks",
        files={"file": ("bookmarks.html", BOOKMARKS_HTML, "text/html")},
    )
    assert response.status_code == 202, response.text
    body = response.json()
    assert body["queued"] == 2
    assert body["blocked"] == ["https://blocked.example.net/secret"]
    assert body["total"] == 3


def test_bookmarks_endpoint_rejects_file_without_bookmarks(client, clean_tables):
    response = client.post(
        "/api/ingest/bookmarks",
        files={"file": ("empty.html", b"<html><body>nothing here</body></html>", "text/html")},
    )
    assert response.status_code == 422
    assert "No bookmarks found" in response.text


def test_sample_dataset_load_status_and_remove(client, clean_tables):
    status = client.get("/api/sample").json()
    assert status == {"loaded": 0, "available": len(SAMPLE_DOCS)}

    loaded = client.post("/api/sample/load")
    assert loaded.status_code == 200, loaded.text
    assert loaded.json()["loaded"] == len(SAMPLE_DOCS)

    status = client.get("/api/sample").json()
    assert status["loaded"] == len(SAMPLE_DOCS)

    found = client.get("/api/documents", params={"q": "local-first search"}).json()
    assert found["total"] >= 1
    assert found["items"][0]["source"] == "sample"

    # Reloading refreshes in place instead of duplicating.
    reloaded = client.post("/api/sample/load")
    assert reloaded.json()["loaded"] == len(SAMPLE_DOCS)
    assert client.get("/api/sample").json()["loaded"] == len(SAMPLE_DOCS)

    removed = client.post("/api/sample/remove")
    assert removed.json()["removed"] == len(SAMPLE_DOCS)
    assert client.get("/api/sample").json()["loaded"] == 0
