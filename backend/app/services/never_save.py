"""Do-not-save host list (F-SAFE-02) — server-side twin of the extension list.

Semantics deliberately mirror ``extension/shared/defaults.js``
(``neverSavePatterns`` / ``isNeverSaveHost``) so a pattern means the same
thing in both places: normalized lowercase host, optional ``*.`` wildcard
prefix (which also matches the bare host), scheme/path/www stripped.
"""

from __future__ import annotations

from urllib.parse import urlparse

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import NeverSaveRule

WILDCARD_PREFIX = "*."


def normalize_pattern(raw: str) -> str:
    """One user-typed entry -> stored pattern ("" when nothing usable remains)."""
    value = str(raw or "").strip().lower()
    if not value:
        return ""
    for scheme in ("https://", "http://"):
        if value.startswith(scheme):
            value = value[len(scheme) :]
            break
    value = value.split("/")[0].split("?")[0].split("#")[0].strip()
    if value.startswith(WILDCARD_PREFIX):
        suffix = value[len(WILDCARD_PREFIX) :].lstrip(".")
        return f"*.{suffix}" if suffix else ""
    if value.startswith("www."):
        value = value[4:]
    # A bare "*." or "*" alone blocks nothing meaningful; drop it.
    return "" if value in {"", "*"} else value


def host_of_url(url: str) -> str:
    try:
        host = (urlparse(url or "").hostname or "").lower()
    except ValueError:
        return ""
    return host[4:] if host.startswith("www.") else host


def matches(host: str, patterns: list[str]) -> str | None:
    """Return the first pattern matching ``host`` (already normalized), else None."""
    if not host:
        return None
    for pattern in patterns:
        if pattern.startswith(WILDCARD_PREFIX):
            suffix = pattern[1:]  # ".example.com"
            if host.endswith(suffix) or host == pattern[len(WILDCARD_PREFIX) :]:
                return pattern
        elif host == pattern:
            return pattern
    return None


def matching_pattern(url: str, patterns: list[str]) -> str | None:
    return matches(host_of_url(url), patterns)


def load_patterns(session: Session) -> list[str]:
    return list(session.scalars(select(NeverSaveRule.pattern).order_by(NeverSaveRule.pattern.asc())).all())


def blocked_reason(url: str, patterns: list[str]) -> str | None:
    """Human-readable refusal for a save attempt, or None when allowed."""
    pattern = matching_pattern(url, patterns)
    if not pattern:
        return None
    host = host_of_url(url)
    return (
        f"“{host or url}” is on your do-not-save list (pattern: {pattern}). "
        "Remove it in Settings → Privacy → 'Never save these sites' to save this page."
    )
