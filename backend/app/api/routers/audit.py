"""
``GET /api/audit`` - recent corpus actions, newest first (U-OPS-02).

Rows are written by the destructive/mutating document routes in the same
transaction as the action itself (see ``document_repo.record_audit``), so the
feed is durable across restarts and safe to show as "what changed and when".
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query
from sqlalchemy import select

from app.api.deps import SessionDep
from app.models import AuditEvent

router = APIRouter(prefix="/audit", tags=["audit"])


@router.get("", summary="Recent corpus actions (newest first)")
def list_audit(
    session: SessionDep,
    limit: int = Query(50, ge=1, le=200),
) -> dict[str, Any]:
    rows = session.scalars(
        select(AuditEvent).order_by(AuditEvent.created_at.desc(), AuditEvent.id.desc()).limit(limit)
    ).all()
    return {
        "items": [
            {
                "id": str(row.id),
                "action": row.action,
                "target_type": row.target_type,
                "target_id": row.target_id,
                "detail": row.detail or {},
                "created_at": row.created_at.isoformat() if row.created_at else None,
            }
            for row in rows
        ],
        "count": len(rows),
    }
