"""
Server-side page fetcher for ``POST /api/ingest/url``.

Lets the app save a page with nothing but a link - useful from the dashboard, and
it means the browser extension is a convenience, not a requirement.

Guards:
* only ``http``/``https`` (``file:``/``gopher:``/``http://169.254.169.254`` style
  metadata endpoints are rejected unless ALLOW_PRIVATE_URLS=true is set explicitly)
* a hard byte cap and a content-type check, so a PDF or a 2 GB ISO does not become
  a "page"
* redirects are followed but re-validated (SSRF via redirect is the classic bypass)
* a real browser UA, because many sites 403 the default ``python-httpx`` one and
  the failure would otherwise look like "no content found"
"""

from __future__ import annotations

import asyncio
import html as _html
import ipaddress
import json
import re
import socket
from typing import Any
from urllib.parse import parse_qs, urljoin, urlparse

import httpx

from app.core.config import settings
from app.core.exceptions import ProviderError, ValidationError
from app.core.logging import get_logger, log_data
from app.core.retry import await_with_retry, raise_for_status
from app.core.sanitize import sanitize_text
from app.utils.url import is_private_host, normalize_url

logger = get_logger(__name__)

BROWSER_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
)
#: Content types we are willing to parse as a page.
ACCEPTABLE_TYPES = ("text/html", "application/xhtml+xml", "text/plain", "text/markdown")

_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)
_OG_TITLE_RE = re.compile(r"<meta[^>]+property=[\"']og:title[\"'][^>]+content=[\"'](.*?)[\"']", re.I | re.S)


class FetchError(ValidationError):
    pass


_SCRIPT_RE = re.compile(r"<script\b[^>]*>(.*?)</script>", re.I | re.S)
_STYLE_RE = re.compile(r"<style\b[^>]*>(.*?)</style>", re.I | re.S)
_TAG_RE = re.compile(r"<[^>]+>")
_YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtube-nocookie.com"}
_YOUTUBE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
_CAPTION_TRACKS_RE = re.compile(r'"captionTracks"\s*:\s*(\[.*?\])', re.S)


def _visible_text_estimate(page_html: str) -> int:
    """Rough visible-text length: scripts/styles/tags stripped, entities decoded."""
    without_code = _STYLE_RE.sub(" ", _SCRIPT_RE.sub(" ", page_html or ""))
    text = _html.unescape(_TAG_RE.sub(" ", without_code))
    return len(" ".join(text.split()))


def visible_text_estimate(page_html: str) -> int:
    """Public alias: the pipeline's size guard measures readable text, not markup."""
    return _visible_text_estimate(page_html)


def looks_js_shell(page_html: str) -> bool:
    """
    Heuristic for a JS app shell (U-ING-02): almost no static visible text but
    script/root markers present. The threshold is deliberately tiny — a short
    real page (a note, a redirect notice) still ingests normally; only shells
    that would index as nearly-empty get the render/error path.
    """
    if _visible_text_estimate(page_html) >= 200:
        return False
    lowered = (page_html or "").lower()
    return "<script" in lowered or 'id="root"' in lowered or 'id="app"' in lowered or "id='root'" in lowered


async def _fetch_rendered_html(url: str) -> str:
    """
    Render ``url`` in headless Chromium and return the post-JS HTML.

    Playwright is an optional install (see requirements.txt comment): importing
    it here keeps the dependency out of the default install, and the failure
    message says exactly how to enable it.
    """
    try:
        from playwright.async_api import async_playwright
    except ImportError as exc:
        raise FetchError(
            "This page needs JavaScript rendering (INGEST_RENDER_JS is on) but Playwright is not installed. "
            "Run: pip install playwright && playwright install chromium — or save the page with the browser extension."
        ) from exc
    try:
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch()
            try:
                page = await browser.new_page(user_agent=BROWSER_UA)
                # domcontentloaded + a settle wait, not networkidle: SPAs hold
                # websockets/analytics beacons open indefinitely, so
                # networkidle may never fire even though content is rendered.
                await page.goto(
                    url,
                    wait_until="domcontentloaded",
                    timeout=settings.ingest_render_timeout_seconds * 1000,
                )
                await page.wait_for_timeout(3000)
                return await page.content()
            finally:
                await browser.close()
    except FetchError:
        raise
    except Exception as exc:  # noqa: BLE001 - browser failures become a clear ingest error
        raise FetchError(f"Headless render of {url} failed: {exc}") from exc


def youtube_video_id(url: str) -> str | None:
    """Video id for watch/shorts/embed/live/youtu.be URLs, else None."""
    parsed = urlparse(url or "")
    host = (parsed.hostname or "").lower()
    if host not in _YOUTUBE_HOSTS:
        return None
    parts = [part for part in parsed.path.split("/") if part]
    candidate: str | None = None
    if host == "youtu.be" and parts:
        candidate = parts[0]
    elif parts[:1] == ["watch"]:
        candidate = (parse_qs(parsed.query).get("v") or [None])[0]
    elif len(parts) >= 2 and parts[0] in {"shorts", "embed", "live", "v"}:
        candidate = parts[1]
    return candidate if candidate and _YOUTUBE_ID_RE.match(candidate) else None


def extract_caption_url(page_html: str) -> str | None:
    """
    Best caption track URL from a watch page: manual English first, then any
    English (incl. ASR), then the first track with a baseUrl.
    """
    match = _CAPTION_TRACKS_RE.search(page_html or "")
    if not match:
        return None
    try:
        tracks = json.loads(match.group(1))
    except (ValueError, TypeError):
        return None
    usable = [t for t in tracks if isinstance(t, dict) and t.get("baseUrl")]
    if not usable:
        return None

    def rank(track: dict[str, Any]) -> tuple[int, int]:
        language = str(track.get("languageCode") or "")
        is_asr = str(track.get("kind") or "") == "asr"
        english = language.startswith("en")
        return (0 if english and not is_asr else 1 if english else 2 if not is_asr else 3, 0)

    best = min(usable, key=rank)
    base_url = str(best["baseUrl"])
    if "fmt=" not in base_url:
        base_url += ("&" if "?" in base_url else "?") + "fmt=json3"
    return base_url


def transcript_text(payload: Any) -> str:
    """Join a timedtext ``json3`` payload into lines of plain transcript text."""
    lines: list[str] = []
    for event in (payload or {}).get("events") or []:
        segments = "".join(
            str(seg.get("utf8") or "") for seg in (event.get("segs") or []) if isinstance(seg, dict)
        )
        cleaned = " ".join(segments.split())
        if cleaned:
            lines.append(cleaned)
    return "\n".join(lines)


def _segments_to_text(segments: Any) -> str:
    """Join youtube-transcript-api segments (dicts or objects) into lines."""
    lines: list[str] = []
    for segment in segments or []:
        text = segment.get("text") if isinstance(segment, dict) else getattr(segment, "text", "")
        cleaned = " ".join(str(text or "").split())
        if cleaned:
            lines.append(cleaned)
    return "\n".join(lines)


def _pick_transcript(available: Any) -> Any:
    """Prefer a manually created caption track, else the first available one."""
    tracks = list(available or [])
    if not tracks:
        return None
    return next((t for t in tracks if not getattr(t, "is_generated", False)), tracks[0])


def _fetch_transcript_sync(video_id: str) -> Any:
    """Library fetch (sync, run in a thread): English first, any track second."""
    from youtube_transcript_api import YouTubeTranscriptApi

    api = YouTubeTranscriptApi()
    try:
        return api.fetch(video_id, languages=["en", "en-US", "en-GB"])
    except Exception:
        listing = api.list(video_id)
        chosen = _pick_transcript(list(listing))
        if chosen is None:
            raise
        return chosen.fetch()


async def _fetch_youtube_transcript(video_id: str) -> tuple[str, str | None]:
    """
    Transcript-as-HTML for a YouTube video (U-ING-03).

    Prefers ``youtube-transcript-api`` (Innertube-based; the timedtext
    endpoint returns empty bodies without its pot-token flow) and falls back
    to the direct caption-track scrape when the library is unavailable.
    """
    try:
        from youtube_transcript_api import YouTubeTranscriptApi
    except ImportError:
        return await _fetch_youtube_transcript_scrape(video_id)

    try:
        fetched = await asyncio.to_thread(_fetch_transcript_sync, video_id)
    except Exception as exc:  # noqa: BLE001 - disabled/no-transcript/blocked all read the same to a user
        raise FetchError(
            f"No transcript available for YouTube video {video_id} ({exc}). "
            "Only videos with captions can be saved as transcripts."
        ) from exc

    raw = fetched.to_raw_data() if hasattr(fetched, "to_raw_data") else fetched
    text = _segments_to_text(raw)
    if not text:
        raise FetchError(f"Transcript for YouTube video {video_id} contained no text.")

    title = f"YouTube video {video_id}"
    try:
        timeout = httpx.Timeout(settings.url_fetch_timeout_seconds, connect=10.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True, headers={"user-agent": BROWSER_UA}) as client:
            page_resp = await client.get(f"https://www.youtube.com/watch?v={video_id}")
            title = _extract_title(page_resp.text) or title
    except Exception:  # noqa: BLE001 - title is cosmetic; transcript already in hand
        pass

    paragraphs = "".join(f"<p>{_html.escape(line)}</p>" for line in text.splitlines())
    built = (
        f"<html><head><title>{_html.escape(title)}</title></head>"
        f"<body><article><h1>{_html.escape(title)}</h1>{paragraphs}</article></body></html>"
    )
    logger.info("youtube transcript fetched", extra=log_data(video_id=video_id, chars=len(text), source="youtube-transcript-api"))
    return built, title


async def _fetch_youtube_transcript_scrape(video_id: str) -> tuple[str, str | None]:
    """
    Fallback transcript path (U-ING-03): watch page -> caption track ->
    timedtext JSON -> a minimal article the normal cleaner ingests. Used when
    ``youtube-transcript-api`` is not installed; YouTube's timedtext endpoint
    increasingly answers empty without the library's Innertube flow.
    """
    watch_url = f"https://www.youtube.com/watch?v={video_id}"
    timeout = httpx.Timeout(settings.url_fetch_timeout_seconds, connect=10.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True, headers={"user-agent": BROWSER_UA}) as client:
        try:
            page_resp = await client.get(watch_url)
            await raise_for_status(page_resp)
        except httpx.HTTPError as exc:
            raise FetchError(f"Could not fetch YouTube watch page for video {video_id}: {exc}") from exc
        page_html = page_resp.text
        caption_url = extract_caption_url(page_html)
        if not caption_url:
            raise FetchError(
                f"No captions available for YouTube video {video_id} - transcripts can only be saved when captions exist."
            )
        try:
            caption_resp = await client.get(caption_url)
            await raise_for_status(caption_resp)
            payload = caption_resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise FetchError(f"Could not load captions for YouTube video {video_id}: {exc}") from exc

    text = transcript_text(payload)
    if not text:
        raise FetchError(f"Caption track for YouTube video {video_id} contained no text.")
    title = _extract_title(page_html) or f"YouTube video {video_id}"
    paragraphs = "".join(f"<p>{_html.escape(line)}</p>" for line in text.splitlines())
    built = (
        f"<html><head><title>{_html.escape(title)}</title></head>"
        f"<body><article><h1>{_html.escape(title)}</h1>{paragraphs}</article></body></html>"
    )
    logger.info("youtube transcript fetched", extra=log_data(video_id=video_id, chars=len(text)))
    return built, title


async def _assert_public_target(url: str) -> None:
    """
    SSRF gate for one fetch hop (U-SEC-05): http(s) only, no private/loopback
    hosts, and — for hostnames — every resolved IP must be public. The DNS
    check defeats rebinding-style names that resolve inward; callers run it
    for the initial URL and for every redirect hop.
    """
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"}:
        raise ValidationError(f"Only http(s) URLs can be fetched (got {parsed.scheme or 'no scheme'!r})")
    if settings.allow_private_urls:
        return
    if is_private_host(url):
        raise ValidationError(
            f"Refusing to fetch private/loopback host {parsed.hostname!r}. "
            "Set ALLOW_PRIVATE_URLS=true in .env if you intentionally want to index localhost pages."
        )
    host = parsed.hostname or ""
    try:
        infos = await asyncio.to_thread(socket.getaddrinfo, host, None)
    except (OSError, UnicodeError) as exc:
        raise FetchError(f"Could not resolve host {host!r}: {exc}") from exc
    for info in infos:
        sockaddr = info[4] if len(info) > 4 else ()
        ip_text = str(sockaddr[0]) if sockaddr else ""
        try:
            ip = ipaddress.ip_address(ip_text)
        except ValueError:
            continue
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast or ip.is_unspecified:
            raise ValidationError(
                f"Host {host!r} resolves to a non-public address ({ip_text}); blocked by the SSRF guard."
            )


async def fetch_html(url: str) -> tuple[str, str | None]:
    """
    Fetch ``url`` and return ``(html, page_title)``.

    Raises :class:`ValidationError` (HTTP 422) for anything the user can fix -
    blocked host, non-HTML body, too large, unreachable.
    """
    target = normalize_url(url) or (url or "").strip()
    await _assert_public_target(target)
    parsed = urlparse(target)

    # YouTube (U-ING-03): transcripts ingest as articles; the watch page
    # itself is a JS shell with nothing to clean.
    video_id = youtube_video_id(target)
    if video_id:
        return await _fetch_youtube_transcript(video_id)

    client_kwargs: dict[str, Any] = {
        "timeout": httpx.Timeout(settings.url_fetch_timeout_seconds, connect=10.0),
        # Redirects are followed manually below so every hop passes the SSRF
        # gate (scheme + private host + DNS) before it is fetched.
        "follow_redirects": False,
        "headers": {
            "user-agent": BROWSER_UA,
            "accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
            "accept-language": "en-US,en;q=0.9",
        },
    }

    async def attempt() -> httpx.Response:
        current = target
        async with httpx.AsyncClient(**client_kwargs) as client:
            for _hop in range(7):
                await _assert_public_target(current)
                response = await client.get(current)
                if response.status_code in (301, 302, 303, 307, 308):
                    location = response.headers.get("location")
                    if not location:
                        return response
                    current = urljoin(current, location)
                    continue
                await raise_for_status(response)
                return response
        raise FetchError(f"Too many redirects fetching {target}")

    try:
        response = await await_with_retry(
            attempt,
            attempts=3,
            what=f"fetch {parsed.hostname}",
            # A site's own 429 is not the AI provider failing. If it asks us to wait
            # longer than this, stop retrying and tell the user to wait/save via the
            # extension instead of holding the request open.
            max_suggested_wait_s=15.0,
        )
    except ProviderError as exc:
        # The target site answered a transient status (usually 429) for every
        # attempt. Re-raise as a *fetch* error (422) so the UI says "that site is
        # rate-limiting the save" rather than mislabelling it as the AI provider.
        cause = exc.__cause__
        status_code = getattr(cause, "status_code", None) or getattr(cause, "code", None)
        if status_code == 429:
            raise FetchError(
                f"{parsed.hostname} is refusing more requests right now (the site's own "
                "HTTP 429 rate limit, not the AI provider). Wait a minute and try again, "
                "or save the page with the browser extension."
            ) from exc
        raise FetchError(f"Could not fetch {target}: {exc}") from exc
    except httpx.HTTPStatusError as exc:
        code = exc.response.status_code
        raise FetchError(
            f"Server returned HTTP {code} for {target}. "
            + (
                "The page needs a signed-in browser session - save it with the extension instead."
                if code in (401, 403)
                else ""
            )
        ) from exc
    except httpx.TimeoutException as exc:
        raise FetchError(f"Timed out fetching {target} after {settings.url_fetch_timeout_seconds}s") from exc
    except httpx.HTTPError as exc:
        raise FetchError(f"Could not fetch {target}: {exc}") from exc

    content_type = (response.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type and not any(content_type.startswith(kind) for kind in ACCEPTABLE_TYPES):
        raise ValidationError(
            f"{target} is {content_type or 'unknown type'}, not an HTML/text page. "
            "PDFs and images are not supported by /api/ingest/url."
        )

    raw_bytes = response.content[: settings.url_fetch_max_bytes]
    encoding = response.encoding or "utf-8"
    try:
        body = raw_bytes.decode(encoding, errors="replace")
    except LookupError:  # bogus charset header
        body = raw_bytes.decode("utf-8", errors="replace")

    if len(raw_bytes) >= settings.url_fetch_max_bytes:
        logger.warning("truncated fetch", extra=log_data(url=target, limit=settings.url_fetch_max_bytes))

    # Final hop must also be public (redirect-to-localhost is the bypass).
    if not settings.allow_private_urls and response.url and is_private_host(str(response.url)):
        raise ValidationError(
            f"Redirected to a private host ({response.url}); blocked. Set ALLOW_PRIVATE_URLS=true to allow."
        )

    # JS-rendered shell (U-ING-02): static fetch got a bootstrap page, not the
    # article. Render headlessly when enabled; otherwise fail clearly instead
    # of indexing an empty shell.
    if looks_js_shell(body):
        if settings.ingest_render_js:
            rendered = await _fetch_rendered_html(target)
            return rendered, _extract_title(rendered)
        raise FetchError(
            f"{target} appears to be a JavaScript app shell with almost no static text. "
            "Enable INGEST_RENDER_JS=true (needs Playwright) or save it with the browser extension."
        )

    return body, _extract_title(body)


def _extract_title(html: str) -> str | None:
    for pattern in (_OG_TITLE_RE, _TITLE_RE):
        match = pattern.search(html or "")
        if match:
            # The <title>/og:title group is raw HTML fragment text: strip any nested
            # tags/entities so a scraped title can never smuggle markup into storage
            # (U-SEC-06). Sanitising here covers both og:title and <title>.
            title = sanitize_text(match.group(1))
            if title:
                return title[:512]
    return None


def is_public_host(host: str) -> bool:
    """Public API used by tests/config validation."""
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return "." in host and not host.endswith((".local", ".internal"))
    return not (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast)
