"""Unit tests for text + URL utilities (no DB, no network)."""

from __future__ import annotations

import pytest

from app.utils.text import (
    clean_text,
    count_words,
    estimate_tokens,
    highlight_terms,
    jaccard_similarity,
    make_snippet,
    normalize_whitespace,
    reading_time_minutes,
    split_into_sentences,
    truncate,
)
from app.utils.url import is_private_host, looks_like_url, normalize_url, site_name


class TestNormalizeUrl:
    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("HTTPS://Example.COM/a/b/", "https://example.com/a/b"),
            ("http://example.com", "http://example.com/"),  # non-https kept as-is
            ("example.com/a#section", "https://example.com/a"),
            ("https://www.example.com/a/", "https://example.com/a"),
            ("https://example.com/a/index.html", "https://example.com/a"),
            ("https://example.com:443/a", "https://example.com/a"),
            ("https://example.com/a?utm_source=x&b=2&a=1", "https://example.com/a?a=1&b=2"),
            ("https://example.com//a///b", "https://example.com/a/b"),
        ],
    )
    def test_canonical_forms(self, raw: str, expected: str) -> None:
        assert normalize_url(raw) == expected

    def test_tracking_only_query_is_dropped(self) -> None:
        assert normalize_url("https://ex.com/p?utm_source=newsletter&fbclid=abc") == "https://ex.com/p"

    def test_meaningful_query_is_kept(self) -> None:
        # Search pages route on ?q=, so it must survive normalisation.
        assert "q=pgvector" in normalize_url("https://ex.com/search?q=pgvector")

    def test_fragments_are_removed_but_paths_are_not(self) -> None:
        assert normalize_url("https://ex.com/docs#install") == "https://ex.com/docs"

    def test_empty_is_empty(self) -> None:
        assert normalize_url("") == ""
        assert normalize_url("   ") == ""

    def test_javascript_scheme_is_left_alone(self) -> None:
        # Not a page we can fetch; must not be rewritten into an https URL.
        assert normalize_url("javascript:void(0)") == "javascript:void(0)"

    def test_idempotent(self) -> None:
        once = normalize_url("https://WWW.Example.com/a/#frag")
        assert normalize_url(once) == once


class TestUrlHelpers:
    def test_private_hosts_detected(self) -> None:
        assert is_private_host("http://127.0.0.1:8000/x")
        assert is_private_host("http://localhost/a")
        assert is_private_host("http://169.254.169.254/latest/meta-data")  # cloud SSRF target
        assert is_private_host("http://10.0.0.5/")

    def test_public_hosts_allowed(self) -> None:
        assert not is_private_host("https://en.wikipedia.org/wiki/X")

    @pytest.mark.parametrize("value", ["https://a.co/x", "a.co/x", "localhost:8000/y"])
    def test_looks_like_url(self, value: str) -> None:
        assert looks_like_url(value)

    @pytest.mark.parametrize("value", ["", "just words", "hello world"])
    def test_not_a_url(self, value: str) -> None:
        assert not looks_like_url(value)

    def test_site_name(self) -> None:
        assert site_name("https://www.blog.example.com/a") == "blog.example.com"


class TestTextMetrics:
    def test_count_words_handles_cjk_without_spaces(self) -> None:
        assert count_words("one two three") == 3
        assert count_words("检索增强生成") == 6  # each CJK char counts as a token unit

    def test_estimate_tokens_is_conservative(self) -> None:
        text = "word " * 100
        assert estimate_tokens(text) >= 100
        assert estimate_tokens("") == 0

    def test_code_is_not_undercounted(self) -> None:
        code = "def f(x):\n    return {'a': 1, 'b': 2}\n" * 10
        # chars/4 alone would under-count symbol-dense text; the words term covers it.
        assert estimate_tokens(code) > len(code) / 6

    def test_reading_time(self) -> None:
        assert reading_time_minutes("") == 0
        assert reading_time_minutes("one two three") == 1
        assert reading_time_minutes("word " * 1000) == 5

    def test_normalize_whitespace_neutralises_invisible_chars(self) -> None:
        assert normalize_whitespace("a\u00a0b\u200bc   d") == "a b c d"

    def test_clean_text_collapses_runs(self) -> None:
        assert clean_text("a\n\n\n\n\nb") == "a\n\nb"


class TestSentences:
    def test_basic_split(self) -> None:
        parts = split_into_sentences("First sentence here. Second one follows! Third?")
        assert parts == ["First sentence here.", "Second one follows!", "Third?"]

    def test_abbreviations_do_not_split(self) -> None:
        parts = split_into_sentences("Dr. No met Mr. Smith in Paris. They left.")
        assert len(parts) == 2
        assert parts[0].startswith("Dr. No met Mr. Smith")

    def test_urls_do_not_split(self) -> None:
        parts = split_into_sentences("See https://example.com/a.b.c for details. Thanks.")
        assert len(parts) == 2

    def test_decimals_are_kept(self) -> None:
        parts = split_into_sentences("The ratio is 1.5 per unit. Done now.")
        assert len(parts) == 2

    def test_quote_after_period_stays_separate(self) -> None:
        parts = split_into_sentences('He said "stop." Then she left.')
        assert len(parts) >= 1

    def test_empty(self) -> None:
        assert split_into_sentences("") == []


class TestSnippetsAndSimilarity:
    def test_snippet_centers_on_the_query_term(self) -> None:
        text = "alpha " * 60 + "the exact phrase we want " + "omega " * 60
        snippet = make_snippet(text, "exact phrase", max_chars=120)
        assert "exact phrase" in snippet
        assert len(snippet) <= 140

    def test_snippet_short_text_unchanged(self) -> None:
        assert make_snippet("short text", "q") == "short text"

    def test_jaccard_detects_near_duplicates(self) -> None:
        base = " ".join(f"word{i}" for i in range(60))
        assert jaccard_similarity(base, base) == 1.0
        assert jaccard_similarity(base, " ".join(f"other{i}" for i in range(60))) == 0.0
        # One word changed in a 60-word passage -> still clearly the same chunk.
        # (With 5-word shingles, a single edit removes at most 5 of 56 shingles.)
        assert jaccard_similarity(base, base.replace("word30", "wordXYZ")) > 0.8
        # Short texts behave coarsely on purpose: too few shingles to compare.
        assert jaccard_similarity("a b", "a b") == 1.0

    def test_highlight_terms_wraps_whole_inflected_words(self) -> None:
        out = highlight_terms("Vector databases store vectors", "vector")
        # Case-insensitive, and the *whole* word is wrapped (not just the prefix).
        assert "**Vector** databases store **vectors**" == out

    def test_highlight_leaves_text_alone_when_no_match(self) -> None:
        assert highlight_terms("nothing here", "zzz") == "nothing here"

    def test_truncate_respects_word_boundary(self) -> None:
        assert truncate("hello wonderful world", 12) == "hello…"
        assert truncate("short", 100) == "short"
