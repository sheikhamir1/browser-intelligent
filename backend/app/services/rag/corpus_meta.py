"""
Corpus-metadata Q&A: answer questions ABOUT the library, not about its content.

Why this exists
---------------
RAG here searches and ranks *page text*. So "what did I save about X?" is a
perfect RAG question, but "how many pages do I have / which ones came from a URL
source / what did I save last" are questions about the **document table** (counts,
provenance, status, recency) - facts that are simply not written inside the pages.
Before this module those questions returned "not enough information" because no
retrieved passage ever states them. This module detects them deterministically (no
model call, no retrieval) and answers straight from the DB, so the reply is exact,
instant and free.

It is deliberately *conservative*: when a question could be about page content it
falls through to the normal retrieve/answer path. A wrong metadata answer is worse
than a correct RAG one, so detection only fires on clearly-metadata questions.

Classification is pure/regex so it can be unit-tested and never calls a provider.
"""
from __future__ import annotations

import re
from datetime import datetime

from app.core.logging import get_logger
from app.services import documents as document_repo

logger = get_logger(__name__)

#: Label reported as the answering "model" for these replies (badge in the UI), so a
#: deterministic library answer is never misattributed to a chat model.
CORPUS_META_MODEL = "library-metadata"

#: What to call each source bucket in prose.
_KIND_LABEL = {"web": "web URL", "local": "local file", "note": "pasted note / other"}

#: Content signals that VETO a metadata read: these mean the user wants the pages'
#: *meaning*, which is a RAG job. Checked before the metadata patterns.
_CONTENT_VETO = (
    r"\bwhat .*\b(did|does|says?|say)\b.*\b(say|mean|explain)\b",
    r"\baccording to\b",
    r"\bsummar(is|ize|se)\b",
    r"\bexplain\b",
    r"\bdescribe\b",
    r"\btell me about\b",
    r"\bwhat .*\babout\b",
    r"\bwhat is .*\babout\b",
    r"\b(in|on|from) the .*\b(page|document|article|section|post|repo|repository|readme|file)\b",
)

#: Clearly-metadata phrasings about the library itself.
_META_PATTERNS = (
    # counting the library or its sources
    r"\bhow many\b.*\b(documents?|pages?|files?|items?|notes?|chunks?|saved (?:pages?|docs?(?:uments)?|items?)|sources?)\b",
    r"\bhow many\b.*\b(come|came|comes|are|is)\b.*\b(url|http|https|websites?|web|domains?|sources?|local|files?)\b",
    r"\bhow many\b.*\bfrom (a |the )?(url|website|web|http|https|url source)\b",
    r"\bhow many\b.*\b(url|source|website|web)\b",
    # listing / identifying which
    r"\b(list|show|display|enumerate|give)\b.*\b(my|the|all)\b.*\b(documents?|pages?|files?|items?|notes?|saves?|sources?)\b",
    r"\bwhich\b.*\b(one|ones|document|page|file|item|source|sources)\b",
    r"\bwhich\b.*\b(are|is|that|come|came|from|source)\b.*\b(url|http|https|websites?|web|domains?|sources?)\b",
    r"\bwhich\b.*\b(url|http|https|websites?|domains?|url sources?)\b",
    # recent / last saved
    r"\b(what|which)\b.*\b(did|have)\b.*\bi\b.*\b(save|saved|bookmark|bookmarked|add|added)\b.*\b(recently|lately|last|most recently|today|yesterday)\b",
    r"\b(recently|last|latest|newest|most recent|earliest)\s+(saved|added|bookmarked|pages?|documents?|items?|saves)\b",
    r"\bmost recent\b.*\b(save|saved|added|page|document|item)\b",
    # corpus status / overview
    r"\b(ingestion|processing|embedding) status\b",
    r"\b(still )?(processing|pending|ingesting|failed to (ingest|process))\b",
    r"\b(breakdown|summary|overview) of (my|the)?\s*(library|knowledge ?base|documents?|pages?|saved pages?)\b",
    r"\bwhere\b.*\b(my|the)\b.*\b(documents?|pages?|saves?|data|items?)\b.*\b(stored|saved|come from|from)\b",
    r"\ball (of )?my (sources|documents|pages|saved pages)\b",
)


def _normalise(question: str) -> str:
    text = (question or "").lower()
    text = re.sub(r"[^a-z0-9\s:/'.?-]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


# --------------------------------------------------------------------------- #
# whole-corpus summary ("summarise everything in my knowledge base")
# --------------------------------------------------------------------------- #

#: Only "whole library" phrasings trigger the broad path - a topic summary
#: ("summarise my saved pages on docker") must stay an ordinary, well-scoped RAG
#: question, so it is deliberately NOT matched here.
_SUMMARY_PATTERNS = (
    r"\bsummar\w*\b[^.]*\b(everything|whole|entire|all|overview|knowledge ?base|library)\b",
    r"\b(everything|whole|entire)\b[^.]*\b(knowledge ?base|library|pages|documents|notes)\b",
    r"\b(overview|summary)\b[^.]*\b(knowledge ?base|library)\b",
)

#: Retrieve broadly so a one-paragraph overview can actually span the library,
#: instead of the 6-passage default that makes the model refuse to cover it.
SUMMARY_TOP_K = 30
SUMMARY_CANDIDATE_K = 70


def is_corpus_summary(question: str) -> bool:
    """True for a whole-corpus overview request (not a topic-specific summary)."""
    q = _normalise(question)
    if not q:
        return False
    return any(re.search(pattern, q) for pattern in _SUMMARY_PATTERNS)


def is_corpus_meta(question: str) -> bool:
    """
    True for a question the *document table* answers, not the page text.

    A content signal vetoes the match first (so "what did I save about docker?"
    still retrieves), then any metadata pattern wins.
    """
    q = _normalise(question)
    if not q:
        return False
    if any(re.search(p, q) for p in _CONTENT_VETO):
        return False
    return any(re.search(p, q) for p in _META_PATTERNS)


def _intents(question: str) -> set[str]:
    q = _normalise(question)
    out: set[str] = set()
    if re.search(r"\b(recent(?:ly)?|last|latest|newest|earliest|today|yesterday)\b", q):
        out.add("recent")
    if re.search(r"\b(status|processing|pending|ingest|failed)\b", q):
        out.add("status")
    if re.search(r"\b(url|http|https|websites?|domains?|source|which|come|came)\b", q):
        out.add("sources")
    if re.search(r"\b(list|show|enumerate|all of my)\b", q):
        out.add("list")
    if re.search(r"\bhow many\b", q):
        out.add("count")
    if not out:
        out.add("count")
    return out


def _kind(doc) -> str:
    """Classify a document's provenance from its URL scheme."""
    url = (doc.url or "").strip().lower()
    if url.startswith("http"):
        return "web"
    if url.startswith("file://"):
        return "local"
    return "note"


def _kind_counts(session) -> dict[str, int]:
    """Exact per-bucket counts, computed in SQL (one pass, no row loading)."""
    from sqlalchemy import String, case, func, select

    from app.models import Document

    lowered = func.lower(Document.url)
    kind = case(
        (lowered.like("http%"), "web"),
        (lowered.like("file://%"), "local"),
        else_="note",
    ).label("kind")
    # Cast the label to a plain string so GROUP BY matches the CASE expression.
    rows = session.execute(
        select(func.cast(kind, String).label("kind"), func.count())
        .where(Document.deleted_at.is_(None))
        .group_by(func.cast(kind, String))
    ).all()
    return {str(row[0]): int(row[1]) for row in rows}


def _fmt_date(value: datetime | None) -> str:
    return value.strftime("%Y-%m-%d") if isinstance(value, datetime) else "?"
    # (created_at is tz-aware; formatting locally keeps the library's own clock.)


EMPTY_CORPUS = (
    "Your library is empty right now - there's nothing to summarise yet.\n\n"
    "Save a page with the browser extension (or Library → Add by URL / paste a note) "
    "and ask again."
)


def build_corpus_meta_answer(session, question: str) -> str:
    """Compose the metadata answer. Runs in a worker thread (sync session)."""
    stats = document_repo.stats(session)
    total = int(stats.get("documents", 0))
    if total == 0:
        return EMPTY_CORPUS

    kind_counts = _kind_counts(session)
    web = kind_counts.get("web", 0)
    local = kind_counts.get("local", 0)
    note = kind_counts.get("note", 0)
    by_status = stats.get("by_status", {})
    chunks = int(stats.get("chunks", 0))
    embedded = int(stats.get("chunks_embedded", 0))

    # A capped newest page drives the lists; counts above are exact regardless.
    page = document_repo.list_documents(session, limit=50, sort="newest")
    docs = sorted(page.items, key=lambda d: d.created_at, reverse=True)
    web_docs = [d for d in docs if _kind(d) == "web"]
    intents = _intents(question)

    parts: list[str] = []
    parts.append(
        f"You have **{total}** saved document{'s' if total != 1 else ''} "
        f"across {chunks} chunk{'s' if chunks != 1 else ''} ({embedded} embedded)."
    )

    show_source_breakdown = "sources" in intents or "count" in intents
    if show_source_breakdown:
        parts.append(_source_breakdown_line(web, local, note))

    if "sources" in intents:
        parts.append(_source_list(web_docs, web, total))

    if "recent" in intents:
        parts.append(_recent_section(docs[:5]))

    if "status" in intents:
        parts.append(_status_section(by_status))

    if "list" in intents and "recent" not in intents and "sources" not in intents:
        parts.append(_recent_section(docs[:8]))

    return "\n\n".join(p for p in parts if p)


def _source_breakdown_line(web: int, local: int, note: int) -> str:
    bits = [f"**{web}** from a web URL"]
    if local:
        bits.append(f"**{local}** local file{'s' if local != 1 else ''}")
    if note:
        bits.append(f"**{note}** pasted note{'s' if note != 1 else ''}")
    return "By source: " + ", ".join(bits) + "."


def _source_list(web_docs: list, web: int, total: int) -> str:
    lines = [
        f"From a web URL source ({web}):",
        *(f"- [{d.title}]({d.url})" for d in web_docs[:15]),
    ]
    if web > len(web_docs[:15]):
        lines.append(f"\n\n_(and {web - len(web_docs[:15])} more)_")
    if web < total:
        other = total - web
        lines.append(
            f"\n\nThe remaining {other} document{'s' if other != 1 else ''} "
            f"{'are' if other != 1 else 'is'} local files / pasted notes, not a URL source."
        )
    return "\n".join(lines)


def _recent_section(docs: list) -> str:
    if not docs:
        return ""
    rows = [f"- {d.title} ({_KIND_LABEL.get(_kind(d), 'other')}) - saved {_fmt_date(d.created_at)}" for d in docs]
    return "Most recently saved:\n" + "\n".join(rows)


def _status_section(by_status: dict) -> str:
    if not by_status:
        return ""
    order = ["completed", "partial", "processing", "queued", "failed"]
    rows = [(s, by_status.get(s, 0)) for s in order if by_status.get(s)]
    for status, count in by_status.items():
        if status not in order and count:
            rows.append((status, count))
    return "By ingestion status: " + ", ".join(f"**{count}** {status}" for status, count in rows) + "."