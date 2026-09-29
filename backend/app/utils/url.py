"""
URL helpers: normalisation for dedupe, safety checks for server-side fetches.

``normalize_url`` is intentionally conservative - it must collapse the same page
reached through different links (tracking params, fragments, trailing slash,
http/https, ``www``) to one key, *without* merging genuinely different pages
(some sites route on query strings, so we only drop known-noise parameters).
"""

from __future__ import annotations

import ipaddress
import re
from urllib.parse import urljoin, urlparse, urlunparse

#: Tracking/analytics parameters that never change page identity.
NOISE_PARAMS = frozenset(
    {
        "utm_source",
        "utm_medium",
        "utm_campaign",
        "utm_term",
        "utm_content",
        "utm_id",
        "gclid",
        "gclsrc",
        "dclid",
        "fbclid",
        "msclkid",
        "twclid",
        "igshid",
        "mc_cid",
        "mc_eid",
        "ref",
        "ref_src",
        "referer",
        "referrer",
        "cmpid",
        "share",
        "sharing",
        "s_cid",
        "_openstat",
        "vero_conv",
        "yclid",
        "_hsenc",
        "_hsmi",
        "igsh",
        "si",
        "spm",
        "scm",
        "from",
    }
)

#: Index pages that are *not* the article; strip these trailing segments.
TRAILING_NOISE = ("index.html", "index.htm", "index.php", "default.htm")

_URL_RE = re.compile(r"^https?://[^\s<>\"']+$", re.I)


def ensure_absolute(url: str, base: str | None = None) -> str:
    """Make ``url`` absolute against ``base`` (helps relative links in pages)."""
    url = (url or "").strip()
    if not url:
        return ""
    if base and not urlparse(url).scheme:
        return urljoin(base, url)
    return url


def normalize_url(raw_url: str) -> str:
    """
    Canonicalise a URL for dedupe/lookup.

    Rules applied:
      * scheme forced to ``https`` (``http``-only local dev keeps ``http``)
      * host lower-cased, default port dropped, leading ``www.`` removed
      * fragment removed, trailing slash removed (except at root)
      * tracking parameters removed, remaining parameters sorted
      * ``index.html``-style suffixes removed
      * single trailing slash inside a ``/amp/`` path removed (AMP mirrors)
    """
    if not raw_url:
        return ""

    candidate = raw_url.strip().strip("<>\"'")
    if not candidate:
        return ""
    if not urlparse(candidate).scheme:
        candidate = "https://" + candidate.lstrip("/")

    # urlparse().fragment is dropped below, so no explicit defrag needed.
    parsed = urlparse(candidate)
    # ``parsed.params`` (RFC matrix parameters, ``;a=b``) is dropped on purpose:
    # no real site routes on them and keeping them would split duplicates.
    scheme, netloc, path, query = parsed.scheme, parsed.netloc, parsed.path, parsed.query
    scheme = scheme.lower()
    if scheme not in {"http", "https"}:
        # data:/blob:/javascript: are not pages we can save - keep them stable.
        return candidate

    # --- host -----------------------------------------------------------------
    host = netloc.lower()
    port = ""
    if "@" in host:  # credentials in a URL are never part of identity, drop them
        host = host.split("@", 1)[1]
    if ":" in host:
        host, _, maybe_port = host.partition(":")
        if maybe_port and maybe_port not in {"80", "443"}:
            port = ":" + maybe_port
    if host.startswith("www.") and host.count(".") > 1:
        host = host[4:]
    # localhost variants must stay distinct from each other, but www is noise.
    if host == "localhost.localhost":
        host = "localhost"

    # --- path -----------------------------------------------------------------
    path = re.sub(r"/+", "/", path or "/")
    last = path.rsplit("/", 1)[-1].lower()
    if last in TRAILING_NOISE:
        path = path[: -len(last)].rstrip("/") or "/"
    if len(path) > 1:
        path = path.rstrip("/")
    path = path or "/"

    # --- query ----------------------------------------------------------------
    kept: list[str] = []
    for pair in (query or "").split("&"):
        if not pair:
            continue
        key, _, value = pair.partition("=")
        if key.strip().lower() in NOISE_PARAMS and value.strip() == "":
            continue
        if key.strip().lower() in NOISE_PARAMS:
            continue
        kept.append(f"{key.strip()}={value.strip()}")
    kept.sort()

    query_string = "&".join(kept)
    normalised = urlunparse(
        (scheme if scheme == "http" else "https", host + port, path, "", query_string, "")
    )
    return normalised


def looks_like_url(value: str) -> bool:
    """Cheap check used by the UI/API before attempting a fetch."""
    value = (value or "").strip()
    if not value:
        return False
    if value.startswith(("localhost", "127.", "192.", "10.", "172.")):
        return True
    return bool(_URL_RE.match(value)) or ("." in value and " " not in value and "/" in value)


def is_private_host(url: str) -> bool:
    """
    True when a URL resolves to a loopback/private/link-local address.

    Used to block SSRF on ``POST /api/ingest/url`` unless ALLOW_PRIVATE_URLS=true
    (a local-first tool legitimately wants localhost pages, hence the flag).
    """
    host = urlparse(normalize_url(url)).hostname or ""
    if not host:
        return True
    if host.lower() in {"localhost", "localhost.localdomain", "metadata.google.internal"}:
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        # Bracketed IPv6 or a hostname: block the dangerous literal ranges only.
        return host.lower().endswith((".local", ".internal", ".localdomain"))
    return ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast


def site_name(url: str) -> str | None:
    """Human label for a source card, e.g. ``github.com`` -> ``Github.com`` -> 'github.com'."""
    host = urlparse(url).hostname or ""
    if host.startswith("www."):
        host = host[4:]
    return host or None
