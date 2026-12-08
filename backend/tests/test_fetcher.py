"""Unit tests for the ingestion fetcher helpers (U-ING-02/03).

Pure-function coverage only (no network): JS-shell detection, YouTube id /
caption-track extraction, and timedtext joining. The network paths themselves
(Playwright render, watch-page fetch) degrade to clear FetchErrors, verified
live against the configured deployment rather than in CI.
"""

import asyncio
import socket

import pytest

from app.core.config import settings
from app.core.exceptions import ValidationError
from app.services.ingestion import fetcher, pipeline


def test_looks_js_shell_detects_empty_app_bootstrap():
    shell = '<html><body><div id="root"></div><script src="/main.js"></script></body></html>'
    assert fetcher.looks_js_shell(shell) is True


def test_looks_js_shell_ignores_real_articles():
    article = "<html><body><article>" + ("Real paragraph text about photosynthesis. " * 20) + "</article></body></html>"
    assert fetcher.looks_js_shell(article) is False
    assert fetcher._visible_text_estimate(article) >= 200


def test_looks_js_shell_ignores_short_static_pages():
    short = "<html><body><p>Coming soon.</p></body></html>"
    assert fetcher.looks_js_shell(short) is False


def test_youtube_video_id_variants():
    assert fetcher.youtube_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42") == "dQw4w9WgXcQ"
    assert fetcher.youtube_video_id("https://youtu.be/dQw4w9WgXcQ?si=xyz") == "dQw4w9WgXcQ"
    assert fetcher.youtube_video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ") == "dQw4w9WgXcQ"
    assert fetcher.youtube_video_id("https://example.com/watch?v=dQw4w9WgXcQ") is None
    assert fetcher.youtube_video_id("https://www.youtube.com/watch") is None


def test_extract_caption_url_prefers_manual_english():
    page = (
        '{"captionTracks":['
        '{"baseUrl":"https://example.com/timedtext?lang=en&kind=asr","languageCode":"en","kind":"asr"},'
        '{"baseUrl":"https://example.com/timedtext?lang=en","languageCode":"en"},'
        '{"baseUrl":"https://example.com/timedtext?lang=ur","languageCode":"ur"}'
        "]}"
    )
    url = fetcher.extract_caption_url(page)
    assert url is not None
    assert url.startswith("https://example.com/timedtext?lang=en&")
    assert url.endswith("fmt=json3")


def test_extract_caption_url_none_without_tracks():
    assert fetcher.extract_caption_url("<html>no captions here</html>") is None


def test_transcript_text_joins_events():
    payload = {
        "events": [
            {"segs": [{"utf8": "Hello "}, {"utf8": "world"}]},
            {"segs": [{"utf8": "  "}]},
            {"segs": [{"utf8": "Second line"}]},
        ]
    }
    assert fetcher.transcript_text(payload) == "Hello world\nSecond line"


def test_pick_transcript_prefers_manual_then_any():
    class Fake:
        def __init__(self, code, generated):
            self.language_code = code
            self.is_generated = generated

    auto_first = Fake("en", True)
    manual_ur = Fake("ur", False)
    assert fetcher._pick_transcript([auto_first, manual_ur]) is manual_ur
    assert fetcher._pick_transcript([auto_first]) is auto_first
    assert fetcher._pick_transcript([]) is None


def test_ssrf_guard_rejects_private_ip_literal():
    with pytest.raises(ValidationError):
        asyncio.run(fetcher._assert_public_target("http://10.0.0.5/secret"))


def test_ssrf_guard_rejects_hostname_resolving_private(monkeypatch):
    monkeypatch.setattr(
        fetcher.socket,
        "getaddrinfo",
        lambda host, port, *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.10", 0))],
    )
    assert settings.allow_private_urls is False
    with pytest.raises(ValidationError):
        asyncio.run(fetcher._assert_public_target("http://sneaky.example.com/"))


def test_ssrf_guard_allows_public_resolution(monkeypatch):
    monkeypatch.setattr(
        fetcher.socket,
        "getaddrinfo",
        lambda host, port, *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))],
    )
    asyncio.run(fetcher._assert_public_target("http://example.com/"))  # no raise


def test_ssrf_guard_bypassed_when_private_urls_allowed(monkeypatch):
    monkeypatch.setattr(settings, "allow_private_urls", True)
    asyncio.run(fetcher._assert_public_target("http://127.0.0.1:8001/admin"))  # no raise


def test_html_size_guard_measures_readable_text_not_markup(monkeypatch):
    # A markup-heavy page whose readable text is tiny (the Wikipedia case) must
    # pass even though its raw HTML exceeds MAX_HTML_CHARS.
    monkeypatch.setattr(settings, "max_html_chars", 400)
    filler = '<div class="layout-filler-with-a-long-class-name"></div>' * 40
    markup = "<html><body><article>" + filler + "<p>Real article text.</p></article></body></html>"
    assert len(markup) > settings.max_html_chars
    pipeline._assert_html_within_limits(markup)  # no raise


def test_html_size_guard_rejects_oversized_readable_text(monkeypatch):
    monkeypatch.setattr(settings, "max_html_chars", 100)
    long_text = "<html><body><p>" + ("word " * 100) + "</p></body></html>"
    with pytest.raises(ValidationError, match="readable text"):
        pipeline._assert_html_within_limits(long_text)


def test_html_size_guard_rejects_absurd_markup(monkeypatch):
    monkeypatch.setattr(settings, "max_html_chars", 10)
    monkeypatch.setattr(settings, "url_fetch_max_bytes", 50)
    markup = "<a></a>" * 40  # tag-only: ~0 readable text, but far past the hard cap
    with pytest.raises(ValidationError, match="hard cap"):
        pipeline._assert_html_within_limits(markup)
