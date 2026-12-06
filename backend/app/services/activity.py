"""Unified activity timeline (F-UX-15): saves, imports, Q&A, jobs and corpus
actions merged into one newest-first feed for the Status page.

Each source is queried newest-first with its own limit and merged in memory;
kinds can be filtered server-side so the UI chips stay cheap. Titles are
short, human-readable one-liners (never secrets, never full message bodies —
questions/answers carry a truncated preview only).
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import AuditEvent, Conversation, Document, IngestionJob, Message

KINDS = ("save", "import", "question", "answer", "job", "action")

# Audit actions that get their own unified kind; everything else is "action".
_IMPORT_ACTIONS = {"document.import"}


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _preview(text: str | None, limit: int = 90) -> str:
    cleaned = " ".join(str(text or "").split())
    return cleaned if len(cleaned) <= limit else cleaned[: limit - 1] + "…"


def list_activity(session: Session, *, limit: int = 50, kinds: list[str] | None = None) -> list[dict[str, Any]]:
    # Unfiltered feed excludes jobs: every save already represents its job's
    # outcome, and job rows (one per document, plus imports/re-indexes) would
    # flood the newest-50. The Jobs filter still surfaces them on request.
    wanted = set(kinds) if kinds else set(KINDS) - {"job"}
    items: list[dict[str, Any]] = []

    if "save" in wanted:
        rows = session.scalars(
            select(Document).where(Document.deleted_at.is_(None)).order_by(Document.created_at.desc()).limit(limit)
        ).all()
        for doc in rows:
            items.append(
                {
                    "id": f"save:{doc.id}",
                    "kind": "save",
                    "at": _iso(doc.created_at),
                    "title": f"Saved “{doc.title or doc.url}”",
                    "detail": f"{doc.chunk_count} chunks · {doc.word_count} words",
                    "meta": {"document_id": str(doc.id), "url": doc.url},
                }
            )

    if "import" in wanted or "action" in wanted:
        rows = session.scalars(
            select(AuditEvent).order_by(AuditEvent.created_at.desc(), AuditEvent.id.desc()).limit(limit)
        ).all()
        # Bulk operations write one audit row per document; a 500-page import
        # would flood the newest-50 with 500 near-identical entries. Collapse
        # import rows from the same burst (within a minute of the newest in
        # the group) into a single "Imported N documents" entry.
        groups: list[tuple[AuditEvent, int]] = []  # (newest row, count)
        for row in rows:
            if row.action in _IMPORT_ACTIONS and groups:
                newest, count = groups[-1]
                if (
                    newest.action in _IMPORT_ACTIONS
                    and row.created_at
                    and newest.created_at
                    and (newest.created_at - row.created_at).total_seconds() <= 60
                ):
                    groups[-1] = (newest, count + 1)
                    continue
            groups.append((row, 1))
        for row, count in groups:
            kind = "import" if row.action in _IMPORT_ACTIONS else "action"
            if kind not in wanted:
                continue
            detail = row.detail or {}
            if kind == "import" and count > 1:
                title = f"Imported {count} documents"
                subdetail = str(detail.get("url") or row.action)
            else:
                title = str(detail.get("title") or detail.get("url") or row.action)
                subdetail = row.action
            items.append(
                {
                    "id": f"audit:{row.id}",
                    "kind": kind,
                    "at": _iso(row.created_at),
                    "title": title,
                    "detail": subdetail,
                    "meta": {"action": row.action, "target_id": row.target_id, "count": count},
                }
            )

    if "question" in wanted or "answer" in wanted:
        rows = session.scalars(
            select(Message)
            .where(Message.status == "complete")
            .order_by(Message.created_at.desc())
            .limit(limit)
        ).all()
        for msg in rows:
            if msg.role == "user":
                if "question" not in wanted:
                    continue
                items.append(
                    {
                        "id": f"question:{msg.id}",
                        "kind": "question",
                        "at": _iso(msg.created_at),
                        "title": _preview(msg.content),
                        "detail": "Question asked",
                        "meta": {"conversation_id": str(msg.conversation_id), "message_id": str(msg.id)},
                    }
                )
            elif msg.role == "assistant":
                if "answer" not in wanted:
                    continue
                items.append(
                    {
                        "id": f"answer:{msg.id}",
                        "kind": "answer",
                        "at": _iso(msg.created_at),
                        "title": _preview(msg.content),
                        "detail": f"Answer · {msg.model}" if msg.model else "Answer",
                        "meta": {
                            "conversation_id": str(msg.conversation_id),
                            "message_id": str(msg.id),
                            "model": msg.model,
                            "sources": len(msg.sources or []),
                        },
                    }
                )

    if "job" in wanted:
        rows = session.scalars(
            select(IngestionJob)
            .where(IngestionJob.finished_at.is_not(None))
            .order_by(IngestionJob.finished_at.desc())
            .limit(limit)
        ).all()
        titles = {}
        if rows:
            docs = session.scalars(
                select(Document).where(Document.id.in_({r.document_id for r in rows}))
            ).all()
            titles = {d.id: d.title for d in docs}
        for job in rows:
            items.append(
                {
                    "id": f"job:{job.id}",
                    "kind": "job",
                    "at": _iso(job.finished_at),
                    "title": f"Embedding {job.status}: “{titles.get(job.document_id, 'document')}”",
                    "detail": f"{job.embedded_chunks}/{job.total_chunks} chunks embedded",
                    "meta": {"job_id": str(job.id), "document_id": str(job.document_id), "status": job.status},
                }
            )

    items.sort(key=lambda item: item["at"] or "", reverse=True)
    return items[:limit]


def conversation_title(session: Session, conversation_id: Any) -> str | None:
    row = session.get(Conversation, conversation_id)
    return row.title if row else None
