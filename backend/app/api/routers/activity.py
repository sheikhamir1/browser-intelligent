"""``GET /api/activity`` - the unified timeline (F-UX-15).

Merges saves (documents), imports + corpus actions (audit), questions/answers
(messages) and finished embedding jobs into one newest-first feed. The
``kind`` filter repeats (``?kind=save&kind=answer``) or comma-separates.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query

from app.api.deps import SessionDep
from app.core.exceptions import ValidationError
from app.services import activity as activity_service

router = APIRouter(tags=["activity"])


@router.get("/activity", summary="Unified recent activity: saves, imports, Q&A, jobs, actions")
def list_activity(
    session: SessionDep,
    limit: int = Query(50, ge=1, le=200),
    kind: list[str] | None = Query(None, description="Filter kinds (repeatable or comma-separated)"),
) -> dict[str, Any]:
    kinds: list[str] = []
    for raw in kind or []:
        kinds.extend(part.strip() for part in raw.split(",") if part.strip())
    unknown = [k for k in kinds if k not in activity_service.KINDS]
    if unknown:
        raise ValidationError(
            f"Unknown activity kind(s): {', '.join(unknown)} (expected one of {', '.join(activity_service.KINDS)})"
        )
    items = activity_service.list_activity(session, limit=limit, kinds=kinds or None)
    return {"items": items, "count": len(items), "kinds": list(activity_service.KINDS)}
