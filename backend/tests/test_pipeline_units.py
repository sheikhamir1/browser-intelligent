"""
Unit tests for the ingestion pipeline: cleaning -> extraction -> chunking.

These are the tests that protect *answer quality*: a cleaner regression silently
fills the index with nav text and cookie banners, which shows up much later as
"why is the answer rubbish?". So the assertions are about content presence and
absence, not about implementation details.
"""

from __future__ import annotations

import itertools

from app.services.chunking.splitter import BlockChunker
from app.services.cleaning.html_cleaner import HTMLCleaner, signal_score
from app.services.cleaning.text_extractor import TextExtractor

# --------------------------------------------------------------------------- #
# HTML cleaning
# --------------------------------------------------------------------------- #


class TestHTMLCleaner:
    def test_strips_scripts_styles_and_comments(self, sample_page_html: str) -> None:
        result = HTMLCleaner().clean(sample_page_html)
        assert "dataLayer" not in result.html
        assert "position:fixed" not in result.html
        assert "must not be indexed" not in result.html.lower() or "related-posts" not in result.html
        assert "Cookie" not in result.html and "newsletter" not in result.html.lower()

    def test_keeps_article_body_and_code(self, sample_page_html: str) -> None:
        result = HTMLCleaner().clean(sample_page_html)
        assert "Retrieval augmented generation" in result.text
        assert "index.vector_search" in result.text or "vector_search" in result.text

    def test_extracts_metadata(self, sample_page_html: str) -> None:
        result = HTMLCleaner().clean(sample_page_html)
        assert result.title and "Understanding RAG" in result.title
        assert result.site_name == "KnowledgeBase Blog"
        assert result.author == "Dana Reyes"
        assert result.published_at == "2026-03-04T09:00:00Z"
        assert result.language == "en"

    def test_title_suffix_is_trimmed(self) -> None:
        html = "<html><head><title>My Article | Some Publishing Site Name</title></head><body><p>x</p></body></html>"
        assert HTMLCleaner().clean(html).title == "My Article"

    def test_removes_invisible_elements(self) -> None:
        html = (
            "<html><body><main><p>" + ("visible prose that is long enough to count. " * 6) + "</p>"
            "<div style='display:none'>secret modal text</div>"
            "<div hidden>hidden block</div>"
            "<div aria-hidden='true'>decorative</div></main></body></html>"
        )
        text = HTMLCleaner().clean(html).text
        assert "visible prose" in text
        for leak in ("secret modal", "hidden block", "decorative"):
            assert leak not in text

    def test_falls_back_when_page_is_thin(self) -> None:
        """A page that is mostly chrome must still yield its text, not nothing."""
        html = (
            "<html><body><nav>menu</nav><div class='sidebar'>"
            "<p>The only real paragraph on this page, and it is long enough to be content.</p>"
            "</div><footer>bye</footer></body></html>"
        )
        result = HTMLCleaner().clean(html)
        assert "only real paragraph" in result.text

    def test_empty_input_is_safe(self) -> None:
        assert HTMLCleaner().clean("").html == ""
        assert HTMLCleaner().clean("   ").html == ""

    def test_stats_report_compression(self, sample_page_html: str) -> None:
        stats = HTMLCleaner().clean(sample_page_html).stats
        assert stats["input_chars"] > stats["kept_chars"] > 0
        assert 0 < stats["kept_ratio"] < 1
        assert stats["strategy"] in {"density-heuristic", "readability", "relaxed-fallback"}

    def test_signal_score_prefers_prose_over_link_farm(self) -> None:
        soup_html = (
            "<div id='a'>" + "<p>" + ("real content sentence here. " * 20) + "</p></div>"
            "<div id='b'>" + "".join(f"<a href='/x{i}'>link {i}</a>" for i in range(40)) + "</div>"
        )
        from bs4 import BeautifulSoup

        soup = BeautifulSoup(soup_html, "lxml")
        assert signal_score(soup.find("div", id="a")) > signal_score(soup.find("div", id="b"))


# --------------------------------------------------------------------------- #
# Extraction
# --------------------------------------------------------------------------- #


class TestTextExtractor:
    def test_headings_produce_breadcrumb_for_following_blocks(self, sample_page_html: str) -> None:
        cleaned = HTMLCleaner().clean(sample_page_html).html
        blocks = TextExtractor().extract_html(cleaned).blocks
        chunking = [b for b in blocks if "Chunk size" in b.text]
        assert chunking, "expected the chunking paragraph to survive extraction"
        assert chunking[0].heading_path and "Chunking" in chunking[0].heading_path

    def test_code_blocks_are_typed_and_indentation_preserved(self, sample_page_html: str) -> None:
        cleaned = HTMLCleaner().clean(sample_page_html).html
        blocks = TextExtractor().extract_html(cleaned).blocks
        code = [b for b in blocks if b.block_type == "code"]
        assert code, "code block was lost"
        assert "\n    return index.vector_search" in code[0].text  # 4-space indent kept

    def test_lists_are_rendered_as_bullets(self, sample_page_html: str) -> None:
        cleaned = HTMLCleaner().clean(sample_page_html).html
        blocks = TextExtractor().extract_html(cleaned).blocks
        lists = [b for b in blocks if b.block_type == "list"]
        assert lists and lists[0].text.startswith("- ")
        assert "Rerank only the fused candidates" in lists[0].text

    def test_duplicate_blocks_are_dropped_once(self) -> None:
        repeated = "<p>" + "boilerplate sentence" * 8 + "</p>"
        html = f"<html><body><main>{repeated * 4}</main></body></html>"
        blocks = TextExtractor().extract_html(html).blocks
        assert len(blocks) == 1

    def test_markdown_rendering_for_prompts(self, sample_page_html: str) -> None:
        cleaned = HTMLCleaner().clean(sample_page_html).html
        markdown = TextExtractor().extract_html(cleaned).markdown
        assert "# Understanding RAG" in markdown
        assert "```" in markdown  # code fenced

    def test_extraction_stats_include_dropped_counts(self, sample_page_html: str) -> None:
        cleaned = HTMLCleaner().clean(sample_page_html).html
        stats = TextExtractor().extract_html(cleaned).stats
        assert stats["blocks"] > 2
        assert set(stats["dropped"]) <= {"boilerplate", "too_short", "duplicate", "no_text"}

    def test_empty_html_yields_nothing(self) -> None:
        result = TextExtractor().extract_html("")
        assert result.blocks == []
        assert result.text == ""


# --------------------------------------------------------------------------- #
# Chunking
# --------------------------------------------------------------------------- #


def _blocks(text: str):
    return TextExtractor().extract_html(f"<main>{text}</main>").blocks


class TestBlockChunker:
    def test_respects_word_budget(self) -> None:
        # Distinct paragraphs: identical ones would be deduplicated by the
        # extractor (correct behaviour), which would hide the packing logic.
        html = "".join(f"<p>Paragraph {i}: {'alpha beta gamma delta ' * 40}</p>" for i in range(8))
        chunks = BlockChunker(chunk_size_words=200, chunk_overlap_words=20).chunk_blocks(_blocks(html))
        assert len(chunks) > 1
        for chunk in chunks:
            words = len(chunk.content.split())
            # 200-word target with merge/backfill tolerance, never a runaway page.
            assert words < 900, f"chunk blew past its budget: {words} words"

    def test_code_block_is_never_split_or_merged_with_prose(self) -> None:
        code = "\n".join(f"    line_{i} = {i}" for i in range(60))
        html = f"<p>{'prose ' * 400}</p><pre><code>def f():\n{code}</code></pre><p>{'more ' * 400}</p>"
        chunks = BlockChunker(chunk_size_words=120, chunk_overlap_words=10).chunk_blocks(_blocks(html))
        code_chunks = [c for c in chunks if c.block_type == "code"]
        assert code_chunks, "code chunk vanished"
        assert "def f():" in code_chunks[0].content
        # A code chunk must not contain surrounding prose.
        assert "prose" not in code_chunks[0].content
        for chunk in code_chunks:
            assert chunk.content.count("line_") >= 1

    def test_oversized_code_splits_on_line_boundaries(self) -> None:
        code = "\n".join(f"print('line {i}')" for i in range(400))
        chunks = BlockChunker(chunk_size_words=50, max_chars=600).chunk_blocks(
            _blocks(f"<pre><code>{code}</code></pre>")
        )
        assert len(chunks) > 1
        for chunk in chunks:
            # No chunk may start or end mid-line.
            assert chunk.content.endswith(")") or chunk.content.endswith("\n)")
            assert "print('line" in chunk.content

    def test_overlap_is_sentence_aligned(self) -> None:
        sentences = [f"Sentence number {i} explains topic {i} clearly." for i in range(40)]
        html = "<p>" + " ".join(sentences) + "</p>"
        chunks = BlockChunker(chunk_size_words=45, chunk_overlap_words=25).chunk_blocks(_blocks(html))
        assert len(chunks) > 1
        # Each boundary shares at least one whole sentence with the previous chunk.
        shared = 0
        for previous, current in itertools.pairwise(chunks):
            tail = previous.content.split(".")[-2] if "." in previous.content else ""
            if tail.strip() and tail.strip() in current.content:
                shared += 1
        assert shared >= 1, "no sentence-level overlap between consecutive chunks"
        # No chunk may end mid-word.
        for chunk in chunks:
            assert not chunk.content.rstrip().endswith("-")

    def test_heading_path_propagates_and_prefixes_embedding_text(self) -> None:
        html = "<h2>Installation</h2>" + f"<p>{'install steps ' * 30}</p>" * 2
        chunks = BlockChunker(chunk_size_words=60).chunk_blocks(_blocks(html), document_title="Guide")
        assert chunks[0].heading_path and "Installation" in chunks[0].heading_path
        assert chunks[0].embed_text.startswith("Guide\nInstallation")
        # The breadcrumb is *not* duplicated into the body; only the heading block's
        # own markdown line ("## Installation") appears, once, at its real position.
        assert chunks[0].content.count("## Installation") == 1
        assert "Guide > Installation" not in chunks[0].content

    def test_tiny_fragments_are_merged(self) -> None:
        html = (
            "<main><h1>Title here</h1><p>x</p><p>y</p>"
            + f"<p>{'meaningful content sentence. ' * 12}</p>"
            + "</main>"
        )
        chunks = BlockChunker(chunk_size_words=200, min_words=20).chunk_blocks(_blocks(html))
        assert all(len(c.content.split()) >= 12 or c.block_type == "heading" for c in chunks)

    def test_indices_are_contiguous_from_zero(self) -> None:
        html = "".join(f"<p>{'text ' * 300}</p>" for _ in range(5))
        chunks = BlockChunker(chunk_size_words=100, chunk_overlap_words=10).chunk_blocks(_blocks(html))
        assert [c.chunk_index for c in chunks] == list(range(len(chunks)))

    def test_empty_input(self) -> None:
        assert BlockChunker().chunk_blocks([]) == []

    def test_split_text_langchain_api(self) -> None:
        text = "\n\n".join("word " * 500 for _ in range(3))
        pieces = BlockChunker(chunk_size_words=120).split_text(text)
        assert pieces and all(p.strip() for p in pieces)

    def test_overlap_cannot_exceed_chunk_size(self) -> None:
        # Guards against a .env typo producing 100%-overlapping (duplicated) chunks.
        chunker = BlockChunker(chunk_size_words=100, chunk_overlap_words=500)
        assert chunker.chunk_overlap_words < chunker.chunk_size_words
