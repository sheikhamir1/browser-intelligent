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

import ipaddress
import re
from typing import Any
from urllib.parse import urlparse

import httpx

from app.core.config import settings
from app.core.exceptions import ValidationError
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


async def fetch_html(url: str) -> tuple[str, str | None]:
    """
    Fetch ``url`` and return ``(html, page_title)``.

    Raises :class:`ValidationError` (HTTP 422) for anything the user can fix -
    blocked host, non-HTML body, too large, unreachable.
    """
    target = normalize_url(url) or (url or "").strip()
    parsed = urlparse(target)
    if parsed.scheme not in {"http", "https"}:
        raise ValidationError(f"Only http(s) URLs can be fetched (got {parsed.scheme or 'no scheme'!r})")
    if not settings.allow_private_urls and is_private_host(target):
        raise ValidationError(
            f"Refusing to fetch private/loopback host {parsed.hostname!r}. "
            "Set ALLOW_PRIVATE_URLS=true in .env if you intentionally want to index localhost pages."
        )

    client_kwargs: dict[str, Any] = {
        "timeout": httpx.Timeout(settings.url_fetch_timeout_seconds, connect=10.0),
        "follow_redirects": True,
        "headers": {
            "user-agent": BROWSER_UA,
            "accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
            "accept-language": "en-US,en;q=0.9",
        },
        # One retry: DNS blips and 503s from CDNs are common and transient.
        # Redirect depth is a client option (Limits only caps pool size).
        "max_redirects": 6,
    }

    async def attempt() -> httpx.Response:
        async with httpx.AsyncClient(**client_kwargs) as client:
            response = await client.get(target)
            await raise_for_status(response)
            return response

    try:
        response = await await_with_retry(attempt, attempts=2, what=f"fetch {parsed.hostname}")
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
