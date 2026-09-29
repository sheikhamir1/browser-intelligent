"""
Shared schema base + small reusable types.

Naming decision: the API speaks **snake_case** end to end (spec's frontend used
camelCase types). One convention across FastAPI + React removes an entire class of
"undefined is not a field" bugs, and Pydantic's ``serialization_alias`` machinery is
not needed. If you prefer camelCase, flip ``populate_by_name`` + an alias
generator here and nothing else changes.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class ApiModel(BaseModel):
    """Base for every request/response model."""

    model_config = ConfigDict(
        # Ignore unexpected keys rather than 422-ing: the extension may send more
        # fields after an update while the backend is older.
        extra="ignore",
        from_attributes=True,  # allow `Model.model_validate(orm_obj)`
        populate_by_name=True,
        str_strip_whitespace=True,
        json_schema_extra={"example": {"note": "see endpoint examples for concrete payloads"}},
    )


class ResponseModel(ApiModel):
    """Response models: ORM-serialisable, JSON-safe."""

    model_config = ConfigDict(from_attributes=True, populate_by_name=True, extra="ignore")


class TimestampedResponse(ResponseModel):
    created_at: datetime | None = None
    updated_at: datetime | None = None


class IdResponse(ResponseModel):
    id: uuid.UUID


class HealthResponse(ResponseModel):
    status: str = Field(description="``ok`` when the API can serve traffic")
    version: str
    environment: str
    time: datetime
    checks: dict[str, Any] = Field(default_factory=dict)


def as_list(value: Any) -> list[Any]:
    """Treat ``None``/scalar as a list - keeps optional array inputs forgiving."""
    if value is None:
        return []
    if isinstance(value, (list, tuple, set)):
        return list(value)
    return [value]


def validate_uuid(value: Any, *, field: str = "id") -> str:
    """Coerce/validate a UUID path param with an error the UI can display."""
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError) as exc:
        raise ValueError(f"{field} must be a UUID, got {value!r}") from exc


class TagList(list):
    """List of validated tags (used by ingest + document PATCH)."""


def clean_tags(values: Any, *, limit: int = 12, max_len: int = 48) -> list[str]:
    """Dedupe, trim, lower-case, and bound the number/length of tags."""
    out: list[str] = []
    for value in as_list(values):
        tag = str(value).strip().strip("#").lower()[:max_len]
        tag = "".join(ch for ch in tag if ch.isalnum() or ch in " -_/")
        tag = tag.strip()
        if tag and tag not in out:
            out.append(tag)
        if len(out) >= limit:
            break
    return out
