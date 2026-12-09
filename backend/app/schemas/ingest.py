"""Ingestion request/response schemas (``/api/ingest*``)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import Field, field_validator, model_validator

from app.schemas.common import ApiModel, ResponseModel, clean_tags


class IngestRequest(ApiModel):
    """
    Inline page payload from the Chrome extension.

    Send ``html_content`` for a normal page, or ``text`` when the extension could
    only recover visible text (PDF viewers, canvas-rendered docs).
    """

    url: str = Field(min_length=4, max_length=4096, description="Absolute URL of the saved page")
    title: str | None = Field(default=None, max_length=1024)
    html_content: str | None = Field(default=None, description="document.documentElement.outerHTML")
    text: str | None = Field(default=None, description="Fallback: already-extracted visible text")
    source: Literal["extension", "manual", "upload", "url_fetch"] = "extension"
    tags: list[str] | None = Field(default=None, max_length=12)
    collection_id: uuid.UUID | None = Field(
        default=None,
        description="File this document into this collection (the Library's selected collection)",
    )
    metadata: dict[str, Any] | None = Field(
        default=None, description="Free-form extras (selection, tab index, ...)"
    )

    @model_validator(mode="after")
    def _require_payload(self) -> IngestRequest:
        if not (self.html_content and self.html_content.strip()) and not (self.text and self.text.strip()):
            raise ValueError("html_content or text is required")
        return self

    @field_validator("tags")
    @classmethod
    def _tags(cls, value: Any) -> list[str] | None:
        return clean_tags(value) if value is not None else None


class IngestUrlRequest(ApiModel):
    """Ask the backend to fetch a page itself (no extension needed)."""

    url: str = Field(min_length=8, max_length=4096, description="http(s) URL to fetch and index")
    tags: list[str] | None = Field(default=None, max_length=12)
    title: str | None = Field(default=None, max_length=1024)
    collection_id: uuid.UUID | None = Field(
        default=None, description="File this document into this collection (the Library's selected collection)"
    )

    @field_validator("url")
    @classmethod
    def _scheme(cls, value: str) -> str:
        value = value.strip()
        if not value.lower().startswith(("http://", "https://")):
            value = "https://" + value.lstrip("/")
        return value

    @field_validator("tags")
    @classmethod
    def _tags(cls, value: Any) -> list[str] | None:
        return clean_tags(value) if value is not None else None


class IngestTextRequest(ApiModel):
    """Raw text/markdown note - the "quick capture" path."""

    text: str = Field(min_length=20, description="Note body (markdown welcome)")
    title: str | None = Field(default=None, max_length=1024)
    url: str | None = Field(default=None, max_length=4096, description="Optional source link")
    tags: list[str] | None = Field(default=None, max_length=12)
    collection_id: uuid.UUID | None = Field(
        default=None, description="File this note into this collection (the Library's selected collection)"
    )

    @field_validator("tags")
    @classmethod
    def _tags(cls, value: Any) -> list[str] | None:
        return clean_tags(value) if value is not None else None


class IngestResponse(ResponseModel):
    """Returned immediately; embeddings progress asynchronously."""

    document_id: uuid.UUID
    job_id: uuid.UUID | None = None
    status: Literal["queued", "processing", "completed", "partial", "failed"]
    chunk_count: int = 0
    created: bool = True
    duplicate_of: str | None = None
    warnings: list[str] = Field(default_factory=list)
    stats: dict[str, Any] = Field(default_factory=dict)
    poll_url: str | None = Field(default=None, description="Convenience link for progress polling")


class JobProgress(ResponseModel):
    total: int = 0
    embedded: int = 0
    failed: int = 0
    percent: float = 0.0
    eta_seconds: float | None = Field(default=None, description="Rough estimate from observed chunk rate")


class IngestStatusResponse(ResponseModel):
    job_id: uuid.UUID
    document_id: uuid.UUID
    status: Literal["pending", "running", "completed", "partial", "failed", "cancelled"]
    progress: JobProgress
    started_at: datetime | None = None
    finished_at: datetime | None = None
    duration_ms: int | None = None
    error_message: str | None = None
    error_details: list[dict[str, Any]] = Field(default_factory=list)
    options: dict[str, Any] = Field(default_factory=dict)


class BulkIngestItem(ApiModel):
    """One tab in a batch save.

    ``html_content``/``text`` are the scraped page (the extension sends them when
    ``fetch`` is false); with ``fetch=true`` only the URL is needed and the server
    downloads the page itself.
    """

    url: str = Field(min_length=4, max_length=4096)
    title: str | None = Field(default=None, max_length=1024)
    html_content: str | None = Field(default=None, description="OuterHTML captured by the extension")
    text: str | None = Field(default=None, description="Fallback visible text")
    tags: list[str] | None = Field(default=None, max_length=12)

    @field_validator("tags")
    @classmethod
    def _tags(cls, value: Any) -> list[str] | None:
        return clean_tags(value) if value is not None else None


class BulkIngestRequest(ApiModel):
    """Batch save (the extension's "save all tabs" button)."""

    items: list[BulkIngestItem] = Field(min_length=1, max_length=50)
    fetch: bool = Field(default=False, description="Fetch each URL server-side instead of using inline HTML")
    collection_id: uuid.UUID | None = Field(
        default=None, description="File every accepted item into this collection"
    )


class BulkIngestResponse(ResponseModel):
    accepted: list[dict[str, Any]] = Field(default_factory=list)
    rejected: list[dict[str, Any]] = Field(default_factory=list)
    count: int = 0
