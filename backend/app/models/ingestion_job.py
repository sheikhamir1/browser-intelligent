"""
``ingestion_jobs`` - progress tracking for the embedding pipeline.

The original MVP kept job state in files under ``temp_embeddings/{job_id}/``,
which broke in Docker (container restart = lost queue), could not be joined from
SQL, and forced a second source of truth. Jobs live in the database now, so the
frontend can poll progress with the same query path it already uses, and a
restarted backend can mark its unfinished jobs ``failed`` instead of lying.
"""

from __future__ import annotations

import enum
import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.models.base import Base, TimestampMixin


class JobStatus(str, enum.Enum):
    PENDING = "pending"  # created, worker has not picked it up
    RUNNING = "running"  # embedding + storing in progress
    COMPLETED = "completed"  # all chunks embedded
    PARTIAL = "partial"  # >=1 chunk failed
    FAILED = "failed"  # job aborted
    CANCELLED = "cancelled"  # document deleted mid-job


JOB_STATUS_VALUES = tuple(s.value for s in JobStatus)


class IngestionJob(TimestampMixin, Base):
    """One embedding run for one document."""

    __tablename__ = "ingestion_jobs"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4, server_default=text("gen_random_uuid()")
    )
    document_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("documents.id", ondelete="CASCADE"), nullable=False, index=True
    )
    status: Mapped[str] = mapped_column(
        String(16), nullable=False, default=JobStatus.PENDING.value, index=True
    )

    total_chunks: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    embedded_chunks: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))
    failed_chunks: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default=text("0"))

    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    #: Wall-clock duration in milliseconds, filled when the job finishes.
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)

    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    #: Per-chunk failures: ``[{"index": 3, "error": "..."}]`` (capped in length).
    error_details: Mapped[list[dict[str, Any]]] = mapped_column(
        JSONB, nullable=False, default=list, server_default=text("'[]'::jsonb")
    )
    #: Job configuration snapshot (model, dims, chunk size) - invaluable when
    #: debugging "why did this document index differently".
    options: Mapped[dict[str, Any]] = mapped_column(
        JSONB, nullable=False, default=dict, server_default=text("'{}'::jsonb")
    )

    document: Mapped[Document] = relationship(back_populates="jobs")  # noqa: F821

    __table_args__ = (
        CheckConstraint(f"status IN {JOB_STATUS_VALUES!r}", name="status_valid"),
        # "give me the newest job for this document" (UI progress polling).
        Index("ix_ingestion_jobs_document_created", "document_id", text("created_at DESC")),
    )

    # ---------------------------------------------------------------- derived -
    @property
    def progress(self) -> float:
        """0..1 completion fraction, safe when ``total_chunks`` is 0."""
        if self.total_chunks <= 0:
            return 0.0
        return min(1.0, (self.embedded_chunks + self.failed_chunks) / self.total_chunks)

    @property
    def is_terminal(self) -> bool:
        return self.status in (
            JobStatus.COMPLETED.value,
            JobStatus.PARTIAL.value,
            JobStatus.FAILED.value,
            JobStatus.CANCELLED.value,
        )

    def __repr__(self) -> str:
        return (
            f"<IngestionJob id={self.id} status={self.status} "
            f"{self.embedded_chunks}/{self.total_chunks} failed={self.failed_chunks}>"
        )
