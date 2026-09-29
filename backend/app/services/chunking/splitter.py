"""
Semantic chunking: content blocks -> embedding-ready chunks.

This is a genuine LangChain component: :class:`BlockChunker` subclasses
``langchain_text_splitters.TextSplitter``, so ``split_text()`` plugs into any
LangChain pipeline, while :meth:`BlockChunker.chunk_blocks` is the
structure-aware entry point the ingestion path uses.

Why not just ``RecursiveCharacterTextSplitter(size=2400)``?

* **Words, not characters** - a 2400-character limit produces 120-word chunks for
  English prose and 400-word chunks for CJK; sizing in words keeps the semantic
  payload constant across languages.
* **Code blocks stay whole** - a split ``function() {`` destroys both the embedding
  and the citation. Oversized code splits on *line* boundaries instead.
* **Overlap is sentence-aligned** - character-slice overlap cuts mid-sentence and
  produces fragments that embed badly; we overlap by whole sentences.
* **Heading breadcrumb per chunk** - chunks inherit ``heading_path``, and the text
  fed to the embedding model is prefixed with it. This is the single cheapest
  retrieval-quality win available: "Install > Docker" tells the model *and* the
  reader where the fact lives.
* **Tiny fragments are merged** - otherwise nav leftovers become high-similarity
  noise chunks that pollute top-k.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

from langchain_text_splitters import TextSplitter

from app.core.config import settings
from app.services.cleaning.text_extractor import ContentBlock
from app.utils.text import estimate_tokens, normalize_whitespace, split_into_sentences


@dataclass
class Chunk:
    """One embedding unit. ``content`` is stored; ``embed_text`` is vectorised."""

    content: str
    chunk_index: int = 0
    heading_path: str | None = None
    block_type: str = "paragraph"
    start_block: int = 0
    end_block: int = 0
    document_title: str | None = None
    document_url: str | None = None
    token_estimate: int = 0
    char_count: int = 0
    meta: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.char_count = self.char_count or len(self.content)
        self.token_estimate = self.token_estimate or estimate_tokens(self.embed_text)

    @property
    def heading_label(self) -> str | None:
        """Breadcrumb minus the document title (which is repeated on every chunk)."""
        return self.heading_path

    @property
    def embed_text(self) -> str:
        """
        Text handed to the embedding model.

        Prefixes the title + section so a chunk that starts mid-list is still
        self-describing ("React Guide > Hooks > useEffect" beats an orphan
        sentence), and matches how Google's ``RETRIEVAL_DOCUMENT`` task_type with
        a title hint behaves.
        """
        prefix_bits = [bit for bit in (self.document_title, self.heading_path) if bit]
        if not prefix_bits:
            return self.content
        return "\n".join(prefix_bits) + "\n\n" + self.content

    @property
    def retrieval_text(self) -> str:
        """Text shown in prompts/source cards (structure preserved)."""
        return self.content

    def as_dict(self) -> dict[str, Any]:
        return {
            "chunk_index": self.chunk_index,
            "content": self.content,
            "heading_path": self.heading_path,
            "block_type": self.block_type,
            "token_estimate": self.token_estimate,
            "char_count": self.char_count,
            "start_block": self.start_block,
            "end_block": self.end_block,
            "meta": self.meta,
        }


class BlockChunker(TextSplitter):
    """
    Word-budgeted, code-aware, heading-annotated chunker.

    Args:
        chunk_size_words: target words per chunk (default from settings).
        chunk_overlap_words: how many trailing *sentences* to carry over.
        min_words: chunks smaller than this are merged into the previous chunk.
        max_chars: hard ceiling, protects against pathological single blocks.
    """

    def __init__(
        self,
        chunk_size_words: int | None = None,
        chunk_overlap_words: int | None = None,
        *,
        min_words: int | None = None,
        max_chars: int | None = None,
        separators: list[str] | None = None,
        length_function: Any = None,
        **kwargs: Any,
    ) -> None:
        self.chunk_size_words = chunk_size_words or settings.chunk_size_words
        self.chunk_overlap_words = (
            chunk_overlap_words if chunk_overlap_words is not None else settings.chunk_overlap_words
        )
        self.min_words = min_words if min_words is not None else settings.chunk_min_words
        self.max_chars = max_chars or settings.chunk_max_chars
        # Overlap must stay well below the chunk size or chunks become ~duplicates.
        if self.chunk_overlap_words >= self.chunk_size_words:
            self.chunk_overlap_words = max(0, self.chunk_size_words // 5)
        # ``TextSplitter`` only accepts a char budget (+ options); we keep those
        # consistent with the word budget so the inherited helpers
        # (``create_documents``, ``split_documents``) behave sanely. Note that the
        # base class has *no* ``separators`` argument - that is a
        # RecursiveCharacterTextSplitter feature - so ``separators`` is accepted for
        # API compatibility and remembered for callers that inspect us.
        chars = self.chunk_size_words * 6
        self.separators = list(separators or ["\n\n", "\n", ". ", " ", ""])
        super().__init__(
            chunk_size=chars,
            chunk_overlap=self.chunk_overlap_words * 6,
            length_function=length_function or len,
            keep_separator=True,
            **kwargs,
        )

    # ------------------------------------------------------------------ public
    def chunk_blocks(
        self,
        blocks: Iterable[ContentBlock],
        *,
        document_title: str | None = None,
        document_url: str | None = None,
    ) -> list[Chunk]:
        """Structure-aware entry point used by the ingestion pipeline."""
        chunks: list[Chunk] = []
        # Buffer of (block, text) pairs that are being packed into the next chunk.
        buffer: list[ContentBlock] = []
        buffer_words = 0

        def flush(force: bool = False) -> None:
            nonlocal buffer, buffer_words
            if not buffer:
                return
            self._emit(chunks, buffer, document_title, document_url)
            # Overlap: keep the tail sentences of what we just emitted so a
            # question spanning a boundary still matches one chunk.
            if force:
                buffer, buffer_words = [], 0
                return
            buffer, buffer_words = self._overlap_seed(chunks[-1] if chunks else None)

        for block in blocks:
            if block.block_type == "code":
                # Code is atomic: finish prose first so it never shares a chunk.
                flush(force=True)
                self._emit_code(chunks, block, document_title, document_url)
                buffer, buffer_words = [], 0
                continue

            words = block.word_count or 1
            if buffer and buffer_words + words > self.chunk_size_words:
                flush()
            if words > self.chunk_size_words:
                # Single oversized paragraph: sentence-pack it into full chunks.
                flush(force=True)
                self._emit_long_prose(chunks, block, document_title, document_url)
                buffer, buffer_words = [], 0
                continue
            buffer.append(block)
            buffer_words += words

        flush(force=True)
        chunks = self._merge_tiny(chunks)
        for index, chunk in enumerate(chunks):
            chunk.chunk_index = index
        return chunks

    def split_text(self, text: str) -> list[str]:  # TextSplitter API
        """Plain-text entry point (LangChain compatibility, used by tests/tools)."""
        blocks = [
            ContentBlock(text=para.strip(), block_type="paragraph")
            for para in re.split(r"\n\s*\n", text or "")
            if para.strip()
        ]
        if not blocks:
            return []
        return [c.content for c in self.chunk_blocks(blocks)]

    # --------------------------------------------------------------- emitters
    def _emit(
        self,
        chunks: list[Chunk],
        blocks: list[ContentBlock],
        title: str | None,
        url: str | None,
    ) -> None:
        content = "\n\n".join(b.to_markdown() for b in blocks).strip()
        if not content:
            return
        chunks.append(
            Chunk(
                content=content[: self.max_chars],
                chunk_index=len(chunks),
                heading_path=_common_heading(blocks) or (title or None),
                block_type=_dominant_type(blocks),
                start_block=blocks[0].index,
                end_block=blocks[-1].index,
                document_title=title,
                document_url=url,
                meta={"blocks": len(blocks)},
            )
        )

    def _emit_code(
        self, chunks: list[Chunk], block: ContentBlock, title: str | None, url: str | None
    ) -> None:
        """Emit a code block whole, or split on line boundaries with a marker."""
        text = block.text
        if len(text) <= self.max_chars and estimate_tokens(text) <= self.chunk_size_words * 2:
            chunks.append(
                Chunk(
                    content=text,
                    chunk_index=len(chunks),
                    heading_path=block.heading_path,
                    block_type="code",
                    start_block=block.index,
                    end_block=block.index,
                    document_title=title,
                    document_url=url,
                    meta={"language_hint": _guess_language(text)},
                )
            )
            return
        lines, part = [], []
        size = 0
        for line in text.splitlines():
            if size + len(line) > self.max_chars and part:
                chunks.append(
                    Chunk(
                        content="\n".join(part),
                        chunk_index=len(chunks),
                        heading_path=block.heading_path,
                        block_type="code",
                        start_block=block.index,
                        end_block=block.index,
                        document_title=title,
                        document_url=url,
                        meta={"code_part": len(lines), "continued": True},
                    )
                )
                part, size = [], 0
            part.append(line)
            size += len(line) + 1
        if part:
            chunks.append(
                Chunk(
                    content="\n".join(part),
                    chunk_index=len(chunks),
                    heading_path=block.heading_path,
                    block_type="code",
                    start_block=block.index,
                    end_block=block.index,
                    document_title=title,
                    document_url=url,
                    meta={"code_part": len(lines)},
                )
            )

    def _emit_long_prose(
        self, chunks: list[Chunk], block: ContentBlock, title: str | None, url: str | None
    ) -> None:
        """
        Sentence-pack a single oversized block, overlapping by sentences.

        Run-on text without sentence terminators (OCR dumps, transcripts, CSV-ish
        paste, some CJK) yields exactly *one* "sentence", which would otherwise be
        emitted as a single monster chunk - that blows the token budget and makes a
        poor embedding, so oversized sentences fall back to a word window.
        """
        sentences = split_into_sentences(block.text)
        sized: list[str] = []
        for sentence in sentences:
            if len(re.findall(r"\S+", sentence)) > self.chunk_size_words * 2:
                sized.extend(_word_window_split(sentence, self.chunk_size_words))
            else:
                sized.append(sentence)
        sentences = sized
        group: list[str] = []
        words = 0
        for sentence in sentences:
            count = len(re.findall(r"\S+", sentence))
            if group and words + count > self.chunk_size_words:
                chunks.append(
                    Chunk(
                        content=" ".join(group).strip(),
                        chunk_index=len(chunks),
                        heading_path=block.heading_path,
                        block_type=block.block_type,
                        start_block=block.index,
                        end_block=block.index,
                        document_title=title,
                        document_url=url,
                        meta={"split_from_block": True},
                    )
                )
                tail = _tail_sentences(group, self.chunk_overlap_words)
                group, words = tail, sum(len(re.findall(r"\S+", t)) for t in tail)
            group.append(sentence)
            words += count
        if group:
            chunks.append(
                Chunk(
                    content=" ".join(group).strip(),
                    chunk_index=len(chunks),
                    heading_path=block.heading_path,
                    block_type=block.block_type,
                    start_block=block.index,
                    end_block=block.index,
                    document_title=title,
                    document_url=url,
                    meta={"split_from_block": True},
                )
            )

    # ------------------------------------------------------------------ tailoring
    def _overlap_seed(self, previous: Chunk | None) -> tuple[list[ContentBlock], int]:
        """
        Rebuild a small leading buffer from the tail of the chunk just emitted.

        We re-parse the previous chunk's last sentences into a synthetic
        paragraph block, which keeps overlap sentence-aligned instead of slicing
        characters mid-word.
        """
        if previous is None or self.chunk_overlap_words <= 0 or previous.block_type == "code":
            return [], 0
        tail = _tail_sentences(split_into_sentences(previous.content), self.chunk_overlap_words)
        if not tail:
            return [], 0
        text = normalize_whitespace(" ".join(tail))
        # `_tail_sentences` can only cut at sentence boundaries, so run-on text (no
        # terminators) comes back as one giant "sentence". Unbounded overlap is not a
        # style problem: each chunk would inherit the whole previous one and sizes
        # snowball (162, 324, 486 ...), duplicating vectors and wrecking retrieval.
        budget = max(1, int(self.chunk_overlap_words * 1.5))
        words = text.split()
        if len(words) > budget:
            text = " ".join(words[-budget:])  # keep the end: that is what touches the next chunk
            if not text:
                return [], 0
        if previous.content.strip() and text == previous.content.strip():
            return [], 0  # nothing to gain from 100% overlap
        block = ContentBlock(
            text=text,
            block_type="paragraph",
            heading_path=previous.heading_path,
            index=previous.end_block,
        )
        return [block], block.word_count

    def _merge_tiny(self, chunks: list[Chunk]) -> list[Chunk]:
        """Fold sub-``min_words`` chunks into their predecessor to avoid noise units."""
        merged: list[Chunk] = []
        for chunk in chunks:
            if merged and chunk.block_type != "code" and merged[-1].block_type != "code":
                words = len(re.findall(r"\S+", chunk.content))
                if words < self.min_words:
                    previous = merged[-1]
                    combined_len = previous.char_count + chunk.char_count + 2
                    if combined_len <= self.max_chars:
                        previous.content = f"{previous.content}\n\n{chunk.content}".strip()
                        previous.end_block = chunk.end_block
                        previous.char_count = len(previous.content)
                        previous.token_estimate = estimate_tokens(previous.embed_text)
                        previous.meta["merged_tail"] = previous.meta.get("merged_tail", 0) + 1
                        continue
            merged.append(chunk)
        return merged


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #


def _tail_sentences(sentences: list[str], word_budget: int) -> list[str]:
    """Last N words worth of whole sentences (for overlap seeding)."""
    out: list[str] = []
    words = 0
    for sentence in reversed(sentences or []):
        count = len(re.findall(r"\S+", sentence))
        if out and words + count > word_budget:
            break
        out.append(sentence)
        words += count
        if words >= word_budget:
            break
    return list(reversed(out))


def _word_window_split(text: str, size_words: int, *, overlap: int = 0) -> list[str]:
    """Split run-on text into ~``size_words`` word runs (last resort for unbreakable text)."""
    words = text.split()
    if size_words <= 0 or len(words) <= size_words:
        return [text]
    step = max(1, size_words - max(0, overlap))
    out: list[str] = []
    for start in range(0, len(words), step):
        piece = " ".join(words[start : start + size_words])
        if piece:
            out.append(piece)
        if start + size_words >= len(words):
            break
    return out


def _common_heading(blocks: list[ContentBlock]) -> str | None:
    """Heading path shared by all blocks in the chunk (else the first one's)."""
    paths = [normalize_whitespace(b.heading_path or "") for b in blocks]
    paths = [p for p in paths if p]
    if not paths:
        return None
    if len(set(paths)) == 1:
        return paths[0]
    # Mixed sections: keep the first (the chunk started there) and note the rest.
    return paths[0]


def _dominant_type(blocks: list[ContentBlock]) -> str:
    counts: dict[str, int] = {}
    for block in blocks:
        counts[block.block_type] = counts.get(block.block_type, 0) + block.char_count
    return max(counts, key=counts.get) if counts else "paragraph"  # type: ignore[arg-type]


_LANG_HINTS = (
    (re.compile(r"\bdef \w+\(|import \w+|print\("), "python"),
    (re.compile(r"\bfunction\b|=>|const \w+ =|require\("), "javascript"),
    (re.compile(r"\bfunc \w+\(|package main|fmt\."), "go"),
    (re.compile(r"\bfn main\b|let mut |println!"), "rust"),
    (re.compile(r"<\?php|echo \x27"), "php"),
    (re.compile(r"SELECT \*|CREATE TABLE|INSERT INTO"), "sql"),
)


def _guess_language(code: str) -> str | None:
    """Cheap language hint stored in metadata; only used to label the UI."""
    for pattern, name in _LANG_HINTS:
        if pattern.search(code):
            return name
    return None
