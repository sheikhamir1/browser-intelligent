"""Sample/demo dataset (F-USR-06): a handful of readable starter documents so
a fresh install is explorable (search/chat/retrieval) before saving anything
real. Every sample carries ``source="sample"`` and a ``sample://`` URL so it
can be removed cleanly and reloaded idempotently (URL upsert refreshes).
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from app.models import Document

SAMPLE_SOURCE = "sample"

SAMPLE_DOCS: list[dict[str, Any]] = [
    {
        "slug": "local-first-guide",
        "title": "Getting started with local-first search",
        "tags": ["sample", "guide"],
        "text": """# Getting started with local-first search

Local-first means your documents, questions and answers stay on your own
computer. Nothing is uploaded to a shared server, so your library keeps
working offline and stays private by default.

## How saving works

When you save a page, the app cleans the clutter, splits the text into
chunks, and turns each chunk into numbers called embeddings. Those numbers
let the app find passages by meaning, not just by keywords, so a question
like "how do I keep my data private?" can find text that never uses the
word privacy.

## Good first steps

Save a few pages you actually care about, then ask a question that spans
two of them. Watch which passages the answer cites — every claim should
trace back to a source you can open and check.
""",
    },
    {
        "slug": "chunking-explained",
        "title": "Chunking, explained with kitchen analogies",
        "tags": ["sample", "concepts"],
        "text": """# Chunking, explained with kitchen analogies

Imagine you cook from a huge cookbook but can only carry one recipe card
into the kitchen at a time. Chunking is deciding how big each card should
be and where to tear the pages.

## Too small tears sentences apart

Cards with a single sentence lose the context that makes the sentence
meaningful. The cook keeps asking for neighbouring cards.

## Too big overwhelms the cook

A card with the whole chapter buries the useful step under everything
else, and the cook takes longer to find it every single time.

## Headings are the natural tear lines

Real text already has structure: titles, sections, paragraphs. Tearing at
those boundaries and overlapping slightly at the edges keeps recipes
whole while still fitting on a card. That is exactly what this app's
chunker does with your saved pages.
""",
    },
    {
        "slug": "embeddings-plain-words",
        "title": "Embeddings in plain words",
        "tags": ["sample", "concepts"],
        "text": """# Embeddings in plain words

An embedding is a list of numbers that captures what a piece of text is
about. Texts with similar meaning get similar numbers, even when they use
completely different words. "Puppy" and "young dog" end up close together;
"puppy" and "accounting spreadsheet" end up far apart.

## Why you cannot mix models

If you change the embedding model, every number changes meaning — like
switching from Celsius to Fahrenheit mid-measurement. That is why the app
tracks which model and dimension produced your vectors, and asks you to
re-index (recompute them) after a switch.

## Keyword search still matters

Meaning-based search is brilliant at paraphrases and hopeless at exact
codes, names and error strings. This app runs both — meaning and keywords
— and merges the results, which is why a search for a function name still
finds the exact passage.
""",
    },
    {
        "slug": "meeting-notes",
        "title": "Sample meeting notes — library redesign",
        "tags": ["sample", "notes"],
        "text": """# Sample meeting notes — library redesign

Attendees: Ana, Marco, Priya. Duration: 40 minutes.

## Decisions

- Keep the two-pane library: documents on the left, collections and tags
  on the right. Dragging to resize must never collapse the rail by itself.
- Every destructive action needs Undo or a confirmation that names the
  exact scope ("all 18 documents", not "everything").
- Citations in answers are clickable and traceable to the exact chunk.

## Open questions

- Should collections nest? Marco argues flat is enough for a personal
  library; revisit after move/copy ships.
- Glossary tooltips for newcomers: Ana to draft definitions for embedding,
  chunk, vector space and reranker before the next release.
""",
    },
    {
        "slug": "reading-list",
        "title": "Sample reading list — autumn",
        "tags": ["sample", "reading"],
        "text": """# Sample reading list — autumn

A short shelf of things worth saving and searching later:

- "Local-first software" — the essay that named the movement: your data on
  your device, synced on your terms.
- "The unreasonable effectiveness of retrieval" — why searching your own
  messy notes beats expecting perfect organisation.
- Classic essays on personal knowledge management, from card catalogues
  to Zettelkasten, and what each got right about finding things again.

## Why a reading list belongs in a knowledge base

Lists like this are where questions come from. Save the essays, then ask
"which of these actually changed how I take notes?" — the answer is only
as good as the passages behind it.
""",
    },
    {
        "slug": "travel-notes-kyoto",
        "title": "Sample travel notes — Kyoto in November",
        "tags": ["sample", "personal"],
        "text": """# Sample travel notes — Kyoto in November

## Places that earned a second visit

- The canal path north of the hostel at dawn, before the tour groups.
- The tiny bookshop near the station selling only maps and essays —
  bought three, regretted none.
- Breakfast at the market: tamagoyaki still warm, and whatever the
  stallholder insists is in season that week.

## Practical notes

Kansai trains accept the same IC card as Tokyo. November crowds thin out
after mid-month; book the shrine-adjacent ryokan early or accept a
twenty-minute walk. Cash still wins at small shrines and food stalls.
""",
    },
]


def sample_url(slug: str) -> str:
    return f"sample://{slug}"


def load_sample_docs() -> list[dict[str, Any]]:
    """Prepare (chunk + persist) every sample document; returns load report rows."""
    from app.services.ingestion import pipeline

    loaded: list[dict[str, Any]] = []
    for doc in SAMPLE_DOCS:
        prepared = pipeline.prepare_document(
            url=sample_url(doc["slug"]),
            title=doc["title"],
            text=doc["text"],
            source=SAMPLE_SOURCE,
            tags=doc["tags"],
            enforce_never_save=False,
        )
        loaded.append(
            {
                "slug": doc["slug"],
                "title": doc["title"],
                "document_id": prepared.document_id,
                "job_id": prepared.job_id,
                "chunk_count": prepared.chunk_count,
            }
        )
    return loaded


def remove_sample_docs(session: Any) -> int:
    """Permanently delete every sample document (chunks/jobs cascade)."""
    from app.services.documents import cascade_safe_delete

    ids = list(session.scalars(select(Document.id).where(Document.source == SAMPLE_SOURCE)).all())
    if not ids:
        return 0
    # Children ordered before the parent row: this is the exact statement that
    # deadlocked against a finishing sample embedding job in CI.
    cascade_safe_delete(session, ids)
    session.commit()
    return len(ids)


def sample_count(session: Any) -> int:
    from sqlalchemy import func

    return int(session.scalar(select(func.count(Document.id)).where(Document.source == SAMPLE_SOURCE)) or 0)


def sample_document_ids(session: Any) -> list[uuid.UUID]:
    """
    Ids of every sample document - the set a removal must quiesce first.

    Separate from :func:`remove_sample_docs` because the route needs the ids
    *before* it deletes: it hands them to ``pipeline.await_document_jobs`` so no
    embedding job is still writing ``ingestion_jobs`` rows when the cascade runs
    (that race is the Postgres ``DeadlockDetected`` the sample load/remove test
    used to hit).
    """
    return list(session.scalars(select(Document.id).where(Document.source == SAMPLE_SOURCE)).all())


def schedule_sample_embeddings(loaded: list[dict[str, Any]]) -> list[uuid.UUID]:
    from app.services.ingestion import pipeline

    job_ids: list[uuid.UUID] = []
    for entry in loaded:
        if entry.get("job_id"):
            pipeline.schedule_embedding_job(entry["job_id"], entry["document_id"])
            job_ids.append(uuid.UUID(entry["job_id"]))
    return job_ids
