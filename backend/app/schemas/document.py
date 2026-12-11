"""Document + chunk schemas (``/api/documents*``)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import Field, field_validator, model_validator

from app.schemas.common import ApiModel, ResponseModel, clean_tags

IngestionStatusValue = Literal["queued", "processing", "completed", "partial", "failed"]


class DocumentResponse(ResponseModel):
    """Library row. Deliberately does NOT include chunk text (see /preview)."""

    id: uuid.UUID
    url: str
    normalized_url: str
    title: str
    description: str | None = None
    site_name: str | None = None
    author: str | None = None
    language: str | None = None
    source: str = "extension"
    ingestion_status: IngestionStatusValue
    error_message: str | None = None
    chunk_count: int = 0
    word_count: int = 0
    char_count: int = 0
    reading_minutes: int = 0
    tags: list[str] = Field(default_factory=list)
    #: F-UX-10 star/favorite + F-UX-03 collection membership(s).
    starred: bool = False
    collection_id: uuid.UUID | None = None
    collection_ids: list[uuid.UUID] = Field(default_factory=list)
    created_at: datetime | None = None
    updated_at: datetime | None = None
    #: Soft-delete marker (U-DATA-03): set only on Trash rows.
    deleted_at: datetime | None = None
    #: Most recent ingestion job status, folded in so the UI needs one request.
    job: JobSummary | None = None

    @field_validator("tags", mode="before")
    @classmethod
    def _from_metadata(cls, value: Any, info: Any) -> list[str]:
        # ``tags`` is not a column: it lives in Document.metadata JSONB. The router
        # passes the ORM object, so pull it out here rather than in every caller.
        if isinstance(value, list):
            return [str(v) for v in value]
        extra = info.data.get("extra_metadata") if hasattr(info, "data") else None
        if isinstance(extra, dict):
            return [str(v) for v in (extra.get("tags") or [])]
        return []


class JobSummary(ResponseModel):
    id: uuid.UUID
    status: Literal["pending", "running", "completed", "partial", "failed", "cancelled"]
    total_chunks: int = 0
    embedded_chunks: int = 0
    failed_chunks: int = 0
    percent: float = 0.0
    error_message: str | None = None


class DocumentListResponse(ResponseModel):
    items: list[DocumentResponse] = Field(default_factory=list)
    total: int = 0
    limit: int = 50
    offset: int = 0
    counts: dict[str, int] = Field(default_factory=dict, description="Rows per ingestion status")


class ChunkResponse(ResponseModel):
    id: uuid.UUID
    chunk_index: int
    content: str
    heading_path: str | None = None
    block_type: str = "paragraph"
    token_estimate: int = 0
    char_count: int = 0
    has_embedding: bool = False


class DocumentPreviewResponse(ResponseModel):
    """Full text (as chunks) for the reader drawer."""

    document: DocumentResponse
    chunks: list[ChunkResponse] = Field(default_factory=list)
    total_chunks: int = 0
    limit: int = 100
    offset: int = 0
    extraction_stats: dict[str, Any] = Field(default_factory=dict)


class DocumentUpdateRequest(ApiModel):
    tags: list[str] | None = Field(default=None, max_length=12)
    #: F-UX-10: set/clear the star. ``null`` (omitted) leaves it unchanged.
    starred: bool | None = None
    #: F-UX-03: move into a collection; explicit ``null`` clears it (the router
    #: reads ``model_fields_set`` so a clear is distinguishable from "omitted").
    collection_id: uuid.UUID | None = None
    #: F-UX-03 move/copy: the full membership set (``[]`` unfiles). Takes
    #: precedence over ``collection_id`` when both are sent.
    collection_ids: list[uuid.UUID] | None = Field(default=None, max_length=50)

    @field_validator("tags")
    @classmethod
    def _tags(cls, value: Any) -> list[str] | None:
        return clean_tags(value) if value is not None else None


class DocumentCollectionRequest(ApiModel):
    """Body for copy/move endpoints: the target collection."""

    collection_id: uuid.UUID


class DocumentBulkMoveRequest(ApiModel):
    """
    Body for the bulk move (a selection, or the whole corpus).

    ``ids`` and ``all`` are mutually exclusive in practice: one names the
    selection, the other every live document. At least one is required, and
    ``collection_id`` is always the destination.
    """

    ids: list[uuid.UUID] | None = Field(default=None, max_length=5000, description="Documents to move")
    all: bool = Field(default=False, description="Move every live document (ignores ids when true)")
    collection_id: uuid.UUID

    @model_validator(mode="after")
    def _require_target(self) -> DocumentBulkMoveRequest:
        if self.all:
            return self
        if not self.ids:
            raise ValueError("send ids (a selection) or all=true (the whole corpus)")
        return self


class DocumentDeleteResponse(ResponseModel):
    deleted: list[uuid.UUID] = Field(default_factory=list)
    count: int = 0
    failed: list[dict[str, Any]] = Field(default_factory=list)


class DocumentBulkMoveResponse(ResponseModel):
    """Result of moving a selection (or everything) into one collection."""

    moved: int = 0
    collection_id: uuid.UUID
    name: str = ""
    skipped: list[str] = Field(default_factory=list)


class DocumentRestoreResponse(ResponseModel):
    restored: list[uuid.UUID] = Field(default_factory=list)
    count: int = 0
    failed: list[dict[str, Any]] = Field(default_factory=list)


class BulkReindexRequest(ApiModel):
    """Body for POST /api/documents/reindex.

    ``ids=None`` (or no body) means the whole corpus (the fast re-embed path);
    an explicit list means exactly those documents (the re-chunk + re-embed
    path, one job each). An empty list schedules nothing.
    """

    ids: list[uuid.UUID] | None = Field(default=None, max_length=1000)


class DocumentExportChunk(ApiModel):
    chunk_index: int
    heading_path: str | None = None
    block_type: str = "paragraph"
    content: str
    token_estimate: int = 0


class DocumentExportItem(ApiModel):
    url: str
    title: str | None = None
    description: str | None = None
    site_name: str | None = None
    author: str | None = None
    language: str | None = None
    source: str = "import"
    tags: list[str] = Field(default_factory=list)
    chunks: list[DocumentExportChunk] = Field(default_factory=list)


class CorpusExportResponse(ResponseModel):
    version: int = 1
    exported_at: datetime
    documents: list[DocumentExportItem] = Field(default_factory=list)


class CorpusImportRequest(ApiModel):
    """``{"version": 1, "documents": [...]}`` as produced by GET /export."""

    version: int = 1
    documents: list[DocumentExportItem] = Field(default_factory=list, max_length=5000)
    collection_id: uuid.UUID | None = Field(
        default=None, description="File every imported document into this collection"
    )


class CorpusImportResponse(ResponseModel):
    imported: int = 0
    job_ids: list[uuid.UUID] = Field(default_factory=list)
    skipped: list[dict[str, Any]] = Field(default_factory=list)


class EncryptedExportRequest(ApiModel):
    """Passphrase for F-SAFE-04 encrypted export (min length enforced in service)."""

    passphrase: str = Field(min_length=8, max_length=256)


class EncryptedImportRequest(ApiModel):
    """An encrypted-export envelope file plus its passphrase."""

    passphrase: str = Field(min_length=1, max_length=256)
    envelope: dict[str, Any]
    collection_id: uuid.UUID | None = Field(
        default=None, description="File every imported document into this collection"
    )


class DeleteAllRequest(ApiModel):
    """Guarded delete-everything (U-DATA-07): requires explicit confirm."""

    confirm: bool = False
    permanent: bool = False


class DeleteAllResponse(ResponseModel):
    affected: int = 0
    permanent: bool = False
    #: Chat history is user content too; a permanent erase reports how much of it
    #: went with the corpus. Zero on the soft (Trash) path, which only touches
    #: documents.
    conversations: int = 0
    messages: int = 0


class SearchRequest(ApiModel):
    """Semantic/hybrid search without generation (fast, no tokens)."""

    query: str = Field(min_length=1, max_length=2000)
    top_k: int = Field(default=6, ge=1, le=50)
    documents: list[uuid.UUID] | None = Field(default=None, max_length=200)
    collections: list[uuid.UUID] | None = Field(
        default=None, max_length=200, description="Restrict retrieval to these collections"
    )
    hybrid: bool | None = None
    rerank: bool | None = None
    hyde: bool | None = Field(default=None, description="Embed a hypothetical answer passage instead of the query (HyDE)")
    min_similarity: float | None = Field(default=None, ge=0.0, le=1.0)


class SearchHit(ResponseModel):
    chunk_id: uuid.UUID
    document_id: uuid.UUID
    chunk_index: int
    title: str
    url: str
    heading_path: str | None = None
    snippet: str
    content: str | None = None
    similarity: float = 0.0
    keyword_score: float = 0.0
    fused_score: float = 0.0
    rank: int = 0
    rerank_score: float | None = None
    matched_by: list[str] = Field(default_factory=list)


class SearchResponse(ResponseModel):
    query: str
    effective_query: str
    hits: list[SearchHit] = Field(default_factory=list)
    count: int = 0
    strategy: str = "hybrid"
    timing_ms: dict[str, float] = Field(default_factory=dict)
    notes: list[str] = Field(default_factory=list)


DocumentResponse.model_rebuild()
