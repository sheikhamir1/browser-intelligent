"""
Content-block extraction: cleaned HTML -> an ordered list of typed blocks.

Why not ``get_text()``?

Flattening a page to one string destroys exactly the signals that make retrieval
and citation readable: which section a fact came from (``heading_path``), that a
fence was code (keep it whole, never sentence-split it), that a list was a list.
So we walk the DOM and emit *typed* blocks, then chunk per block.

Blocks are emitted in document order with a live heading breadcrumb, e.g.::

    Block(heading="Guide > Install", type="paragraph", text="Run docker compose up")

which is what lets the answer prompt say "source: Guide > Install" and lets the
UI jump to the right part of the page.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any

from bs4 import BeautifulSoup, Tag
from bs4.element import NavigableString

from app.utils.text import clean_text, count_words, normalize_whitespace

# Block-level tags we treat as content units. Anything else is unwrapped/inlined.
BLOCK_TAGS: frozenset[str] = frozenset(
    {
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "p",
        "pre",
        "ul",
        "ol",
        "dl",
        "blockquote",
        "table",
        "figure",
        "figcaption",
        "address",
        "section",
        "article",
        "div",
    }
)
#: Containers we recurse into rather than emitting as a single block.
CONTAINER_TAGS: frozenset[str] = frozenset(
    {"html", "body", "main", "article", "section", "div", "figure", "td", "th"}
)
#: Text-level tags we keep inline inside a block.
INLINE_SKIP: frozenset[str] = frozenset(
    {"script", "style", "noscript", "template", "button", "nav", "header", "footer", "aside", "form"}
)

_SHORT_BOILERPLATE = re.compile(
    r"^\s*(share|copy link|copied|close|expand|menu|more|load more|show more|toggle|"
    r"\d+ (comments?|shares?|replies?)|advertisement|sponsored|ad|continue reading|"
    r"read more|was this helpful\??[^\n]*|table of contents|jump to|back to top)\s*$",
    re.I,
)


@dataclass
class ContentBlock:
    """One typed unit of real content."""

    text: str
    block_type: str = "paragraph"  # heading|paragraph|list|code|quote|table|figure
    heading_path: str | None = None  # "Guide > Install"
    heading_level: int | None = None  # for headings only
    word_count: int = 0
    char_count: int = 0
    #: 0-based index of the block within the document (stable, useful for UI).
    index: int = 0

    def __post_init__(self) -> None:
        self.word_count = self.word_count or count_words(self.text)
        self.char_count = self.char_count or len(self.text)

    def to_markdown(self) -> str:
        """Render for the LLM prompt / preview (structure-preserving)."""
        if self.block_type == "code":
            return f"```\n{self.text}\n```"
        if self.block_type == "heading" and self.heading_level:
            return f"{'#' * self.heading_level} {self.text}"
        if self.block_type == "quote":
            return "\n".join(f"> {line}" for line in self.text.splitlines()) or f"> {self.text}"
        return self.text

    def as_dict(self) -> dict[str, Any]:
        return {
            "index": self.index,
            "type": self.block_type,
            "heading_path": self.heading_path,
            "heading_level": self.heading_level,
            "word_count": self.word_count,
            "char_count": self.char_count,
            "text": self.text,
        }


@dataclass
class ExtractResult:
    blocks: list[ContentBlock] = field(default_factory=list)
    stats: dict[str, Any] = field(default_factory=dict)

    @property
    def text(self) -> str:
        """All blocks joined - the plain-text view of the page."""
        return "\n\n".join(b.text for b in self.blocks)

    @property
    def markdown(self) -> str:
        return "\n\n".join(b.to_markdown() for b in self.blocks)


class TextExtractor:
    """Turns cleaned HTML into deduplicated, typed, heading-annotated blocks."""

    #: Blocks with fewer words than this are merged into the previous block when
    #: possible, else dropped (stray captions, "1 min read", icon labels).
    MIN_WORDS = 4

    #: Breadcrumb of enclosing headings, maintained in *document order* while walking.
    #: It has to live on the instance (not in the recursion) because a heading and the
    #: paragraphs that follow it are usually siblings, e.g. ``<h2>T</h2><p>body</p>``:
    #: a purely top-down parameter would give every sibling the parent's (empty) path
    #: and the structure of the page would be lost.
    _headings: list[tuple[int, str]]

    def __init__(self, *, max_block_chars: int = 8000, dedupe: bool = True) -> None:
        self.max_block_chars = max_block_chars
        self.dedupe = dedupe

    # ------------------------------------------------------------------ public
    def extract_html(self, html: str) -> ExtractResult:
        soup = BeautifulSoup(html or "", "lxml")
        return self.extract(soup)

    def extract(self, soup: BeautifulSoup | Tag) -> ExtractResult:
        self._headings = []
        root = self._find_root(soup)
        raw_blocks: list[ContentBlock] = []
        dropped: dict[str, int] = {"boilerplate": 0, "too_short": 0, "duplicate": 0, "no_text": 0}
        seen: set[str] = set()

        for element, heading_path in self._walk(root):
            block = self._make_block(element, heading_path)
            if block is None:
                dropped["no_text"] += 1
                continue
            if block.block_type != "code" and self._is_boilerplate(block.text):
                dropped["boilerplate"] += 1
                continue
            # Headings are exempt from MIN_WORDS: "Chunking" is one word and is the
            # most valuable structure in the document - dropping it loses both the
            # heading text and the breadcrumb for every paragraph under it.
            if (
                block.block_type not in {"code", "table", "list", "heading"}
                and block.word_count < self.MIN_WORDS
            ):
                dropped["too_short"] += 1
                continue
            key = re.sub(r"\W+", " ", block.text.lower())[:400]
            if self.dedupe and key in seen:
                dropped["duplicate"] += 1
                continue
            seen.add(key)
            block.index = len(raw_blocks)
            raw_blocks.append(block)

        blocks = self._merge_runners(raw_blocks)
        total_chars = sum(b.char_count for b in blocks)
        return ExtractResult(
            blocks=blocks,
            stats={
                "blocks": len(blocks),
                "chars": total_chars,
                "words": sum(b.word_count for b in blocks),
                "by_type": _count_types(blocks),
                "dropped": dropped,
            },
        )

    # --------------------------------------------------------------- traversal
    def _find_root(self, soup: BeautifulSoup | Tag) -> Tag:
        """Prefer article/main/body, mirroring the cleaner's priorities."""
        for selector in ("article", "main", "[role='main']", "body"):
            found = soup.select_one(selector) if hasattr(soup, "select_one") else None
            if found is not None:
                return found
        return soup  # type: ignore[return-value]

    def _walk(
        self, node: Tag | NavigableString, headings: tuple[tuple[int, str], ...] = ()
    ) -> Iterator[tuple[Tag, str | None]]:
        """
        Depth-first walk yielding ``(block_element, heading_path)``.

        ``self._headings`` is the live breadcrumb of enclosing headings, updated in
        document order so that content *following* a heading - including its own
        siblings - inherits it. The ``headings`` argument only exists to seed a
        sub-tree (e.g. when a caller wants a fixed path) and is otherwise ignored.
        """
        if isinstance(node, NavigableString) or not isinstance(node, Tag):
            return
        if headings and not self._headings:
            self._headings = list(headings)
        name = (node.name or "").lower()
        if name in INLINE_SKIP:
            return

        # --- headings update the breadcrumb for everything that comes after them ---
        if name in {"h1", "h2", "h3", "h4", "h5", "h6"}:
            level = int(name[1])
            text = normalize_whitespace(node.get_text(" ", strip=True))
            # Shallower headings stay (they are still enclosing us); deeper or equal
            # ones are replaced, which is what a real outline looks like.
            trimmed = [(lvl, txt) for lvl, txt in self._headings if lvl < level]
            if text:
                trimmed.append((level, text[:120]))
                self._headings = trimmed
            path = " > ".join(txt for _, txt in trimmed) if trimmed else None
            yield node, path
            # Descend for nested content (rare, but valid: <h2><a>..</a></h2>)
            for child in node.children:
                if isinstance(child, Tag) and child.name in BLOCK_TAGS:
                    yield from self._walk(child, tuple(trimmed))
            return

        heading_path = " > ".join(txt for _, txt in self._headings) if self._headings else None

        is_leaf_block = name in BLOCK_TAGS and name not in CONTAINER_TAGS
        children = [c for c in node.children if isinstance(c, Tag) and c.name not in INLINE_SKIP]

        if is_leaf_block and not any(c.name in BLOCK_TAGS for c in children):
            yield node, heading_path
            return

        if children:
            # No new_list here: recursion mutates self._headings, so the next
            # sibling automatically sees a heading yielded by the previous one.
            for child in children:
                yield from self._walk(child, headings)
            return

        # Container with no block children but real text (e.g. <div>plain prose</div>)
        if name in CONTAINER_TAGS:
            text = normalize_whitespace(node.get_text(" ", strip=True))
            if text:
                yield node, heading_path
            return

        if getattr(node, "string", None) or (name and name not in INLINE_SKIP):
            text = normalize_whitespace(node.get_text(" ", strip=True))
            if text:
                yield node, heading_path

    # ------------------------------------------------------------- block maker
    def _make_block(self, element: Tag, heading_path: str | None) -> ContentBlock | None:
        name = (element.name or "").lower()

        if name in {"h1", "h2", "h3", "h4", "h5", "h6"}:
            text = normalize_whitespace(element.get_text(" ", strip=True))
            if not text:
                return None
            return ContentBlock(
                text=text, block_type="heading", heading_path=heading_path, heading_level=int(name[1])
            )

        if name == "pre":
            code = re.sub(r"\n{3,}", "\n\n", (element.get_text("\n") or "").strip("\n"))
            code = _dedent(code)
            if not code.strip():
                return None
            return ContentBlock(
                text=code[: self.max_block_chars], block_type="code", heading_path=heading_path
            )

        if name in {"ul", "ol", "dl"}:
            items = _list_items(element)
            if not items:
                return None
            marker = "-" if name == "ul" else "1."
            text = "\n".join(f"{marker} {item}" for item in items)[: self.max_block_chars]
            return ContentBlock(text=text, block_type="list", heading_path=heading_path)

        if name == "blockquote":
            text = clean_text(element.get_text(" ", strip=True))
            if not text:
                return None
            return ContentBlock(
                text=text[: self.max_block_chars], block_type="quote", heading_path=heading_path
            )

        if name == "table":
            text = _table_to_rows(element)[: self.max_block_chars]
            if not text.strip():
                return None
            return ContentBlock(text=text, block_type="table", heading_path=heading_path)

        if name in {"figure", "figcaption", "address"}:
            text = normalize_whitespace(element.get_text(" ", strip=True))
            if not text:
                return None
            return ContentBlock(
                text=text[: self.max_block_chars], block_type="figure", heading_path=heading_path
            )

        # paragraph / div / anything with inline content
        text = normalize_whitespace(element.get_text(" ", strip=True))
        if not text:
            return None
        return ContentBlock(
            text=text[: self.max_block_chars], block_type="paragraph", heading_path=heading_path
        )

    # ----------------------------------------------------------------- filters
    def _is_boilerplate(self, text: str) -> bool:
        stripped = text.strip()
        if len(stripped) < 3:
            return True
        if _SHORT_BOILERPLATE.match(stripped):
            return True
        # "12 shares · 3 comments · Published 2 days ago" style meta lines.
        if len(stripped) < 90 and re.search(
            r"(published|updated|min read|\bshares?\b|\bcomments?\b)", stripped, re.I
        ):
            return not re.search(r"[.!?]$", stripped)
        return False

    def _merge_runners(self, blocks: list[ContentBlock]) -> list[ContentBlock]:
        """
        Re-attach tiny blocks to their neighbour.

        Fragmented pages produce runs of 3-word "blocks" (spans per line). Joining
        them into the previous block restores paragraph-level cohesion, which is
        what embedding models actually want to see.
        """
        merged: list[ContentBlock] = []
        for block in blocks:
            previous = merged[-1] if merged else None
            if (
                previous is not None
                and block.word_count < self.MIN_WORDS
                and previous.block_type == block.block_type == "paragraph"
                and previous.heading_path == block.heading_path
                and previous.char_count + block.char_count < self.max_block_chars
            ):
                previous.text = f"{previous.text} {block.text}".strip()
                previous.char_count = len(previous.text)
                previous.word_count = count_words(previous.text)
                continue
            merged.append(block)
        for index, block in enumerate(merged):
            block.index = index
        return merged


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #


def _count_types(blocks: list[ContentBlock]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for block in blocks:
        counts[block.block_type] = counts.get(block.block_type, 0) + 1
    return counts


def _list_items(element: Tag) -> list[str]:
    """Direct ``<li>`` texts (nested lists flatten; each item stays one line)."""
    items: list[str] = []
    for li in element.find_all("li", recursive=True):
        # Skip items of nested lists to avoid duplication of the same text.
        parent = li.find_parent(["ul", "ol"])
        if parent is not None and parent is not element:
            continue
        text = normalize_whitespace(li.get_text(" ", strip=True))
        if text and not _SHORT_BOILERPLATE.match(text):
            items.append(text[:1200])
    return items


def _table_to_rows(table: Tag) -> str:
    """Render a table as ``Header | Header`` + one line per row (LLM-friendly)."""
    rows: list[str] = []
    header_cells = [normalize_whitespace(c.get_text(" ", strip=True)) for c in table.find_all(["th"])]
    if header_cells:
        rows.append(" | ".join(header_cells))
    for tr in table.find_all("tr"):
        cells = [normalize_whitespace(td.get_text(" ", strip=True)) for td in tr.find_all(["td", "th"])]
        line = " | ".join(c for c in cells if c)
        if line and line not in rows:
            rows.append(line)
    return "\n".join(rows)


def _dedent(text: str) -> str:
    """Strip the common leading whitespace of a code block (keeps relative indent)."""
    lines = text.splitlines()
    indents = [len(line) - len(line.lstrip()) for line in lines if line.strip()]
    if not indents:
        return text
    pad = min(indents)
    return "\n".join(line[pad:] if line[:pad].isspace() else line for line in lines)
