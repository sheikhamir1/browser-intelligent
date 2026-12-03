"""Server-side text sanitization for *stored* fields (U-SEC-06).

Defence in depth. The UI already renders every string as escaped React text and any
markdown through ``rehype-sanitize``, so a hostile title cannot execute there. But a
title is also stored, embedded, shown in the conversations list/job rows and copied
into thread titles - so it should be clean plain text at the source, independent of
whatever the renderer happens to do.

This is deliberately NOT a full HTML sanitizer (we do not keep raw HTML). It removes
tags, decodes entities to readable text, drops control characters and caps length -
the right tool for turning a scraped ``<title>`` or a user-supplied note title into
safe plain text.
"""
from __future__ import annotations

import html as _html
import re

_TAG_RE = re.compile(r"<[^>]+>")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def sanitize_text(raw: object, *, limit: int = 300) -> str:
    """Return ``raw`` as safe, compact plain text (no HTML tags, no control chars)."""
    if raw is None:
        return ""
    text = _TAG_RE.sub(" ", str(raw))  # strip any embedded markup
    text = _html.unescape(text)  # decode & < ' ... to readable text
    text = _CONTROL_RE.sub("", text)  # drop control characters
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit]