"""
``documents`` + ``document_chunks``.

Schema decisions worth knowing about (they deliberately differ from the
original spec in a few places):

* **UUID primary keys** - rows can be created by any worker without
  coordination, and ids are not enumerable if the port ever gets exposed.
* **``VARCHAR`` + CHECK instead of native PG enums** - Postgres enum values are
  painful to change later (``ALTER TYPE``), while CHECK gives the same integrity
  with a trivial migration.
* **``search_vector`` is a *generated* column** - Postgres keeps the full-text
  index in sync automatically, so hybrid search cannot drift out of date, and we
  avoid maintaining a hand-written trigger.
* **``content_hash``** - catches "same article, different URL" duplicates that
  URL normalisation alone misses.
"""

from __future__ import annotations

import enum
import uuid
from datetime import datetime
from typing import TYPE_CHECKING, Any

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Computed,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, TSVECTOR, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.config import settings
from app.models.base import Base, TimestampMixin

if TYPE_CHECKING:  # pragma: no cover - typing only
    from app.models.ingestion_job import IngestionJob

# --------------------------------------------------------------------------- #
# Statuses
# --------------------------------------------------------------------------- #


class IngestionStatus(str, enum.Enum):
    """Lifecycle of a saved page."""

    QUEUED = "queued"  # row created, embedding job not started yet
    PROCESSING = "processing"  # cleaning / chunking / embedding in flight
    COMPLETED = "completed"  # every chunk has an embedding
    PARTIAL = "partial"  # some chunks failed; searchable but incomplete
    FAILED = "failed"  # nothing usable stored


#: Values allowed by the CHECK constraint, kept in one place.
STATUS_VALUES = tuple(s.value for s in IngestionStatus)


# --------------------------------------------------------------------------- #
# documents
# --------------------------------------------------------------------------- #


class Document(TimestampMixin, Base):
    """One saved web page (or pasted note / server-fetched URL)."""

    __tablename__ = "documents"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
        server_default=text("gen_random_uuid()"),
    )
    #: What the user/extension actually saw. Kept verbatim for "open original".
    url: Mapped[str] = mapped_column(String(4096), nullable=False)
    #: Scheme/host lower-cased, tracking noise dropped. Uniqueness target.
    normalized_url: Mapped[str] = mapped_column(String(4096), nullable=False, unique=True, index=True)
    title: Mapped[str] = mapped_column(String(1024), nullable=False, default="Untitled")
    #: og:description / meta description - shown in the library card and used as
    #: the embedding "title" hint, which measurably helps retrieval on thin pages.
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    site_name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    author: Mapped[str | None] = mapped_column(String(255), nullable=True)
    language: Mapped[str | None] = mapped_column(String(32), nullable=True)

    #: sha256 of the normalised extracted text (cross-URL dedupe).
    content_hash: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)

    # --- provenance: how the page reached us ---------------------------------
    #: ``extension`` | ``url_fetch`` | ``upload`` | ``manual``
    source: Mapped[str] = mapped_column(String(32), nullable=False, default="extension")

    ingestion_status: Mapped[str] = mapped_column(
        String(16), nullable=False, default=IngestionStatus.QUEUED.value, index=True
    )
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    #: Soft-delete marker (U-DATA-03): NULL = live. Trashed rows disappear from
    #: list/search/retrieval but keep their chunks until permanently deleted
    #: or restored. Existing databases gain the column in init_db.
    deleted_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )

    # --- organisation (F-UX-03 collections, F-UX-10 star/favorite) -----------
    #: Starred documents can be filtered/sorted first in the Library.
    starred: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false"), index=True
    )
    #: Optional collection (folder) this document belongs to; SET NULL on delete.
    collection_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("collections.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )

    # --- derived stats (avoid COUNT(*)/length() scans in list endpoints) ------
    chunk_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    word_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    char_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    #: Whole minutes at ~200 words per minute.
    reading_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))

    #: User organised metadata: ``{"tags": ["ml"], "notes": "read later"}``.
    extra_metadata: Mapped[dict[str, Any]] = mapped_column(
        "metadata", JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb")
    )
    #: Diagnostics from the cleaning/extraction step (kept vs dropped chars, ...).
    extraction_stats: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb")
    )

    chunks: Mapped[list[DocumentChunk]] = relationship(
        back_populates="document",
        cascade="all, delete-orphan",
        passive_deletes=True,
        order_by="DocumentChunk.chunk_index",
    )
    jobs: Mapped[list[IngestionJob]] = relationship(
        back_populates="document",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )

    __table_args__ = (
        CheckConstraint(
            f"ingestion_status IN {STATUS_VALUES!r}",
            name="ingestion_status_valid",
        ),
        # The library's default sort is "newest first, filtered by status".
        Index("ix_documents_status_created", "ingestion_status", text("created_at DESC")),
    )

    # ---------------------------------------------------------------- helpers -
    @property
    def is_searchable(self) -> bool:
        """Chunks of PARTIAL documents are still worth retrieving."""
        return self.ingestion_status in (IngestionStatus.COMPLETED.value, IngestionStatus.PARTIAL.value)

    @property
    def status(self) -> IngestionStatus:
        return IngestionStatus(self.ingestion_status)

    def __repr__(self) -> str:  # debugging aid in logs / pdb
        return f"<Document id={self.id} status={self.ingestion_status} chunks={self.chunk_count} url={self.url[:60]!r}>"


# --------------------------------------------------------------------------- #
# document_chunks
# --------------------------------------------------------------------------- #


class DocumentChunk(Base):
    """An embeddable slice of a document, carrying both vector and FTS index."""

    __tablename__ = "document_chunks"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
        server_default=text("gen_random_uuid()"),
    )
    document_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    #: 0-based position within the document; unique with document_id so a
    #: re-ingest can upsert deterministically and gaps are detectable.
    chunk_index: Mapped[int] = mapped_column(Integer, nullable=False)

    content: Mapped[str] = mapped_column(Text, nullable=False)
    #: Breadcrumb of enclosing headings, e.g. "Guide > Install > Docker".
    #: Rendered into the prompt so the model knows *where* a fact came from.
    heading_path: Mapped[str | None] = mapped_column(String(1024), nullable=True)

    token_estimate: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    char_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    #: "paragraph" | "list" | "code" | "heading" | "quote" | "table" | "mixed"
    block_type: Mapped[str] = mapped_column(String(16), nullable=False, default="paragraph")

    #: Embedding vector. The dimension is read from settings so a model swap is
    #: a single ALTER + reindex rather than a code change.
    embedding: Mapped[list[float] | None] = mapped_column(Vector(settings.embedding_dimension), nullable=True)

    #: Maintained by Postgres (GENERATED ALWAYS ... STORED); GIN-indexed in
    #: init_db and used by the keyword arm of hybrid retrieval.
    search_vector: Mapped[Any | None] = mapped_column(
        TSVECTOR,
        Computed(
            "to_tsvector('english'::regconfig, coalesce(heading_path, '') || ' ' || content)",
            persisted=True,
        ),
        nullable=True,
    )

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=text("now()")
    )

    document: Mapped[Document] = relationship(back_populates="chunks")

    __table_args__ = (
        UniqueConstraint("document_id", "chunk_index", name="uq_document_chunks_document_id_chunk_index"),
        # "load all chunks of a document, in order" is the hot path for previews.
        Index("ix_document_chunks_doc_index", "document_id", "chunk_index"),
    )

    def __repr__(self) -> str:
        return (
            f"<DocumentChunk id={self.id} doc={self.document_id} #{self.chunk_index} chars={self.char_count}>"
        )
