"""Browser bookmark export parser (F-USR-05).

Parses the Netscape bookmark file every browser exports (Chrome/Firefox/
Edge/Safari ``bookmarks.html``): nested ``<DL>`` folder lists with ``<H3>``
folder headings and ``<DT><A HREF=...>title</A>`` links. Folder paths become
tags so an import lands organized instead of flat. Pure parsing — fetching
and ingestion live in the ingest router.
"""

from __future__ import annotations

import re
from html.parser import HTMLParser
from typing import Any

_SLUG_RE = re.compile(r"[^a-z0-9]+")


def _slug(text: str) -> str:
    return _SLUG_RE.sub("-", text.lower()).strip("-")[:40]


class _BookmarkParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.items: list[dict[str, Any]] = []
        self._folder_stack: list[str | None] = []
        self._pending_folder: str | None = None
        self._capture: str | None = None  # "h3" | "a"
        self._buf: list[str] = []
        self._current_href: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if tag == "dl":
            self._folder_stack.append(self._pending_folder)
            self._pending_folder = None
        elif tag == "h3":
            self._capture = "h3"
            self._buf = []
        elif tag == "a":
            href = dict(attrs).get("href") or ""
            if href.startswith(("http://", "https://")):
                self._capture = "a"
                self._buf = []
                self._current_href = href

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag == "dl" and self._folder_stack:
            self._folder_stack.pop()
        elif tag == "h3" and self._capture == "h3":
            self._pending_folder = "".join(self._buf).strip() or None
            self._capture = None
        elif tag == "a" and self._capture == "a" and self._current_href:
            title = "".join(self._buf).strip()
            folders = [name for name in self._folder_stack if name]
            tags = [slug for name in folders if (slug := _slug(name))]
            self.items.append(
                {
                    "url": self._current_href,
                    "title": title or self._current_href,
                    "tags": tags[:6],
                    "folders": folders,
                }
            )
            self._capture = None
            self._current_href = None

    def handle_data(self, data: str) -> None:
        if self._capture:
            self._buf.append(data)


def parse_bookmarks(data: bytes) -> list[dict[str, Any]]:
    """Bookmark dicts (url/title/tags/folders), de-duplicated by URL, in file order."""
    parser = _BookmarkParser()
    parser.feed(data.decode("utf-8", errors="replace"))
    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for item in parser.items:
        if item["url"] in seen:
            continue
        seen.add(item["url"])
        unique.append(item)
    return unique
