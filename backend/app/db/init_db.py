"""
Idempotent schema bootstrap.

Runs at startup (``auto_init_schema=True``) and from ``python -m app.db.init_db``.

Everything here is ``IF NOT EXISTS`` / guarded, so the function is safe to call on
every boot and is also the *documented* way to prepare a fresh database - which
is exactly what ``docker compose up`` relies on (see README "First run").

Responsibilities:
1. ``CREATE EXTENSION vector`` (pgvector)
2. ``CREATE TABLE ...`` from the ORM metadata
3. HNSW index on the embedding column (IVFFlat fallback for old pgvector)
4. GIN index on the generated ``search_vector`` (hybrid keyword arm)
5. mark jobs interrupted by a restart as failed (so the UI stops spinning)

``hnsw.ef_search`` is tuned per pooled connection in
:func:`app.db.database._create_engine`, since pgvector only accepts it per-session.
"""

from __future__ import annotations

import sys
from datetime import UTC, datetime

from sqlalchemy import Engine, func, select, text, update
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.exc import ProgrammingError

from app.core.config import settings
from app.core.logging import get_logger, log_data
from app.db.database import get_engine

# Import models so their tables are registered on Base.metadata.
from app.models import audit as _audit_models  # noqa: F401
from app.models import conversation as _conversation_models  # noqa: F401
from app.models import document as _document_models  # noqa: F401
from app.models import ingestion_job as _job_models  # noqa: F401
from app.models import organization as _organization_models  # noqa: F401
from app.models.base import Base

logger = get_logger(__name__)


def vector_index_exists(engine: Engine, index_name: str) -> bool:
    with engine.connect() as conn:
        return bool(
            conn.execute(
                text("SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = :name"),
                {"name": index_name},
            ).scalar()
        )


def ensure_vector_extension(engine: Engine) -> None:
    """pgvector must exist before any ``vector(768)`` column can be created."""
    with engine.begin() as conn:
        try:
            conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        except ProgrammingError as exc:  # not installed on the server at all
            raise RuntimeError(
                "The 'vector' extension is not available in this PostgreSQL image. "
                "Use the pgvector image (docker compose handles this) or install "
                "postgresql-17-pgvector / postgresql-16-pgvector, then retry."
            ) from exc
        version = conn.execute(text("SELECT extversion FROM pg_extension WHERE extname='vector'")).scalar()
        logger.info("pgvector ready", extra=log_data(version=str(version)))


def create_tables(engine: Engine) -> list[str]:
    """Create anything that is missing; returns the list of *new* table names."""
    existing = set(sa_inspect(engine).get_table_names())
    created = [name for name in Base.metadata.tables if name not in existing]
    if created:
        # create_all(checkfirst=True) emits CREATE TABLE IF NOT EXISTS semantics,
        # including the generated tsvector column and every CHECK/UNIQUE/FK.
        Base.metadata.create_all(bind=engine, checkfirst=True)
        logger.info("created tables", extra=log_data(tables=sorted(created)))
    return created


def ensure_soft_delete_column(engine: Engine) -> bool:
    """
    Add ``documents.deleted_at`` to databases created before soft-delete (U-DATA-03).

    ``create_all`` never alters existing tables, so an upgraded deployment would
    otherwise fail every document query with "column does not exist". Guarded by
    inspector (idempotent on every boot), dialect-aware type spelling, and a
    follow-up index so trash listings stay cheap.
    """
    inspector = sa_inspect(engine)
    if "documents" not in inspector.get_table_names():
        return False
    columns = {col["name"] for col in inspector.get_columns("documents")}
    if "deleted_at" in columns:
        return False
    col_type = "TIMESTAMPTZ" if engine.dialect.name == "postgresql" else "DATETIME"
    with engine.begin() as conn:
        conn.execute(text(f"ALTER TABLE documents ADD COLUMN deleted_at {col_type}"))
        conn.execute(text("CREATE INDEX IF NOT EXISTS ix_documents_deleted_at ON documents (deleted_at)"))
    logger.info("added documents.deleted_at (soft-delete)")
    return True


def ensure_fux_columns(engine: Engine) -> bool:
    """
    Add the F-UX organisation columns to databases created before them:
    ``documents.starred`` / ``documents.collection_id`` (F-UX-03/10) and
    ``messages.feedback*`` (F-UX-08). ``collections``/``saved_views`` tables
    arrive via ``create_all``; only these ALTERs are needed on upgrades.
    Inspector-guarded like :func:`ensure_soft_delete_column`, so it is a no-op
    on fresh databases (where the ORM models already carry the columns).
    """
    inspector = sa_inspect(engine)
    tables = inspector.get_table_names()
    is_pg = engine.dialect.name == "postgresql"
    bool_type = "BOOLEAN DEFAULT false" if is_pg else "BOOLEAN DEFAULT 0"
    uuid_type = "UUID" if is_pg else "CHAR(36)"
    ts_type = "TIMESTAMPTZ" if is_pg else "DATETIME"
    changed = False
    with engine.begin() as conn:
        if "documents" in tables:
            cols = {c["name"] for c in inspector.get_columns("documents")}
            if "starred" not in cols:
                conn.execute(text(f"ALTER TABLE documents ADD COLUMN starred {bool_type}"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_documents_starred ON documents (starred)"))
                changed = True
            if "collection_id" not in cols:
                conn.execute(text(f"ALTER TABLE documents ADD COLUMN collection_id {uuid_type}"))
                conn.execute(
                    text("CREATE INDEX IF NOT EXISTS ix_documents_collection_id ON documents (collection_id)")
                )
                changed = True
        if "messages" in tables:
            cols = {c["name"] for c in inspector.get_columns("messages")}
            for name, ddl in (
                ("feedback", "VARCHAR(16)"),
                ("feedback_note", "TEXT"),
                ("feedback_at", ts_type),
            ):
                if name not in cols:
                    conn.execute(text(f"ALTER TABLE messages ADD COLUMN {name} {ddl}"))
                    changed = True
    if changed:
        logger.info("added F-UX organisation columns (starred/collection/feedback)")
    return changed


def ensure_document_collections(engine: Engine) -> bool:
    """
    Many-to-many collection membership (move/copy, F-UX-03 follow-up):
    create ``document_collections`` if absent and backfill one row per
    document that still carries the legacy single ``collection_id`` pointer.
    Idempotent: the INSERT ignores memberships that already exist.
    """
    inspector = sa_inspect(engine)
    if "documents" not in inspector.get_table_names():
        return False
    is_pg = engine.dialect.name == "postgresql"
    uuid_type = "UUID" if is_pg else "CHAR(36)"
    ts_type = "TIMESTAMPTZ" if is_pg else "DATETIME"
    now_default = "now()" if is_pg else "CURRENT_TIMESTAMP"
    changed = False
    with engine.begin() as conn:
        if "document_collections" not in inspector.get_table_names():
            conn.execute(
                text(
                    f"CREATE TABLE document_collections ("
                    f"document_id {uuid_type} NOT NULL REFERENCES documents(id) ON DELETE CASCADE, "
                    f"collection_id {uuid_type} NOT NULL REFERENCES collections(id) ON DELETE CASCADE, "
                    f"created_at {ts_type} NOT NULL DEFAULT {now_default}, "
                    f"updated_at {ts_type} NOT NULL DEFAULT {now_default}, "
                    f"PRIMARY KEY (document_id, collection_id))"
                )
            )
            changed = True
        cols = {c["name"] for c in inspector.get_columns("documents")}
        if "collection_id" in cols:
            if is_pg:
                sql = (
                    "INSERT INTO document_collections (document_id, collection_id) "
                    "SELECT id, collection_id FROM documents WHERE collection_id IS NOT NULL "
                    "ON CONFLICT DO NOTHING"
                )
            else:
                sql = (
                    "INSERT OR IGNORE INTO document_collections (document_id, collection_id) "
                    "SELECT id, collection_id FROM documents WHERE collection_id IS NOT NULL"
                )
            result = conn.execute(text(sql))
            if (result.rowcount or 0) > 0:
                changed = True
                logger.info("backfilled document_collections from documents.collection_id")
    return changed


def ensure_never_save_table(engine: Engine) -> bool:
    """Create ``never_save_rules`` on databases that predate it (F-SAFE-02)."""
    inspector = sa_inspect(engine)
    if "never_save_rules" in inspector.get_table_names():
        return False
    is_pg = engine.dialect.name == "postgresql"
    ts_type = "TIMESTAMPTZ" if is_pg else "DATETIME"
    now_default = "now()" if is_pg else "CURRENT_TIMESTAMP"
    with engine.begin() as conn:
        if is_pg:
            conn.execute(
                text(
                    "CREATE TABLE never_save_rules ("
                    "id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "
                    "pattern VARCHAR(255) NOT NULL, "
                    f"created_at {ts_type} NOT NULL DEFAULT {now_default}, "
                    f"updated_at {ts_type} NOT NULL DEFAULT {now_default})"
                )
            )
        else:
            conn.execute(
                text(
                    "CREATE TABLE never_save_rules ("
                    "id CHAR(36) PRIMARY KEY, "
                    "pattern VARCHAR(255) NOT NULL, "
                    f"created_at {ts_type} NOT NULL DEFAULT {now_default}, "
                    f"updated_at {ts_type} NOT NULL DEFAULT {now_default})"
                )
            )
        conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS uq_never_save_rules_pattern ON never_save_rules (pattern)"))
    logger.info("created never_save_rules table")
    return True


def ensure_webhook_table(engine: Engine) -> bool:
    """Create ``webhook_subscriptions`` on databases that predate it (F-DEV-07)."""
    inspector = sa_inspect(engine)
    if "webhook_subscriptions" in inspector.get_table_names():
        return False
    is_pg = engine.dialect.name == "postgresql"
    ts_type = "TIMESTAMPTZ" if is_pg else "DATETIME"
    now_default = "now()" if is_pg else "CURRENT_TIMESTAMP"
    uuid_type = "UUID" if is_pg else "CHAR(36)"
    bool_type = "BOOLEAN DEFAULT true" if is_pg else "BOOLEAN DEFAULT 1"
    json_type = "JSONB DEFAULT '[]'::jsonb" if is_pg else "JSON DEFAULT '[]'"
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE webhook_subscriptions ("
                f"id {uuid_type} PRIMARY KEY" + (" DEFAULT gen_random_uuid()" if is_pg else "") + ", "
                "url VARCHAR(2048) NOT NULL, "
                f"events {json_type} NOT NULL, "
                "secret VARCHAR(255), "
                f"enabled {bool_type} NOT NULL, "
                f"created_at {ts_type} NOT NULL DEFAULT {now_default}, "
                f"updated_at {ts_type} NOT NULL DEFAULT {now_default})"
            )
        )
    logger.info("created webhook_subscriptions table")
    return True


def run_migrations(engine: Engine) -> list[int]:
    """
    Versioned schema migrations (U-DATA-01), recorded in ``schema_migrations``.

    ``create_all`` only ever creates missing tables; upgrades to existing
    databases need ordered, idempotent steps like the one below. Each step is a
    function taking the engine and must be safe to re-run. Fresh databases get
    the column from the models directly, so step 1 is a recorded no-op there.
    Returns the versions applied by this call.
    """
    steps = [
        (1, "documents.deleted_at (soft-delete)", ensure_soft_delete_column),
        # audit_events arrives via create_all (new table); recorded here so the
        # version history stays truthful on upgraded databases.
        (2, "audit_events table", lambda engine: False),
        (3, "F-UX starred/collection/feedback columns", ensure_fux_columns),
        (4, "document_collections memberships (move/copy)", ensure_document_collections),
        (5, "never_save_rules table (F-SAFE-02)", ensure_never_save_table),
        (6, "webhook_subscriptions table (F-DEV-07)", ensure_webhook_table),
    ]
    ts_type = "TIMESTAMPTZ" if engine.dialect.name == "postgresql" else "DATETIME"
    with engine.begin() as conn:
        conn.execute(
            text(
                f"CREATE TABLE IF NOT EXISTS schema_migrations "
                f"(version INTEGER PRIMARY KEY, applied_at {ts_type} NOT NULL)"
            )
        )
        applied = {int(row[0]) for row in conn.execute(text("SELECT version FROM schema_migrations")).all()}

    applied_now: list[int] = []
    for version, name, step in steps:
        if version in applied:
            continue
        step(engine)
        with engine.begin() as conn:
            conn.execute(
                text("INSERT INTO schema_migrations(version, applied_at) VALUES (:version, :applied_at)"),
                {"version": version, "applied_at": datetime.now(UTC)},
            )
        logger.info("migration applied", extra=log_data(version=version, name=name))
        applied_now.append(version)
    return applied_now


def ensure_vector_index(engine: Engine) -> str:
    """
    Create the ANN index used by retrieval.

    HNSW gives excellent recall at low latency and needs no training data, which
    is right for a personal corpus that grows chunk by chunk. Older pgvector
    builds lack HNSW, so fall back to IVFFlat.
    """
    hnsw_ddl = text(
        """
        CREATE INDEX IF NOT EXISTS ix_document_chunks_embedding_hnsw
            ON document_chunks USING hnsw (embedding vector_cosine_ops)
            WITH (m = 16, ef_construction = 64)
        """
    )
    ivf_ddl = text(
        """
        CREATE INDEX IF NOT EXISTS ix_document_chunks_embedding_ivfflat
            ON document_chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100)
        """
    )
    with engine.begin() as conn:
        try:
            conn.execute(hnsw_ddl)
            logger.info("vector index created", extra=log_data(kind="hnsw", m=16, ef_construction=64))
            return "hnsw"
        except ProgrammingError as exc:
            logger.warning("HNSW unavailable, falling back to IVFFlat", extra=log_data(error=str(exc)[:200]))
        try:
            conn.execute(ivf_ddl)
            logger.info("vector index created", extra=log_data(kind="ivfflat", lists=100))
            return "ivfflat"
        except ProgrammingError as exc:
            # A brand-new (empty) table can still fail on exotic builds; not fatal,
            # sequential scan is fine for small corpora.
            logger.warning(
                "no ANN index created; using sequential scan", extra=log_data(error=str(exc)[:200])
            )
            return "none"


def ensure_fts_index(engine: Engine) -> None:
    """GIN index over the generated tsvector column -> the keyword arm of hybrid search."""
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS ix_document_chunks_search_vector "
                "ON document_chunks USING gin (search_vector)"
            )
        )


def reconcile_orphan_jobs(engine: Engine) -> int:
    """
    A backend restart mid-embedding leaves jobs ``running`` forever (U-DATA-08).

    Jobs whose document still has unembedded chunks are **re-queued** (the
    lifespan reschedules them), jobs whose chunks are all embedded are
    finalized, and only jobs with nothing resumable (missing document / no
    chunks) are marked ``failed``. Returns how many were marked failed.
    """
    from sqlalchemy.orm import Session

    from app.models import Document, DocumentChunk, IngestionJob

    resumed = 0
    failed = 0
    now = datetime.now(UTC)
    with Session(engine) as session:
        jobs = list(
            session.scalars(
                select(IngestionJob).where(IngestionJob.status.in_(["pending", "running"]))
            ).all()
        )
        for job in jobs:
            document = session.get(Document, job.document_id)
            if document is None:
                job.status = "failed"
                job.finished_at = now
                job.error_message = "interrupted by backend restart; document no longer exists"
                failed += 1
                continue
            total = session.scalar(
                select(func.count(DocumentChunk.id)).where(DocumentChunk.document_id == document.id)
            ) or 0
            unembedded = session.scalar(
                select(func.count(DocumentChunk.id)).where(
                    DocumentChunk.document_id == document.id,
                    DocumentChunk.embedding.is_(None),
                )
            ) or 0
            if total and unembedded == 0:
                job.status = "partial" if (job.failed_chunks or 0) else "completed"
                job.finished_at = now
                document.ingestion_status = job.status
                document.error_message = None
            elif unembedded:
                job.status = "pending"
                document.ingestion_status = "queued"
                document.error_message = None
                resumed += 1
            else:
                job.status = "failed"
                job.finished_at = now
                job.error_message = "interrupted by backend restart; no chunks to embed"
                document.ingestion_status = "failed"
                document.error_message = "embedding interrupted by backend restart"
                failed += 1
        session.commit()
    if resumed or failed:
        logger.warning(
            "reconciled interrupted jobs",
            extra=log_data(resumed=resumed, failed=failed),
        )
    return failed


def find_resumable_jobs(engine: Engine) -> list[tuple[str, str]]:
    """Queued (job_id, document_id) pairs for the lifespan to reschedule."""
    from sqlalchemy.orm import Session

    from app.models import IngestionJob

    with Session(engine) as session:
        rows = session.execute(
            select(IngestionJob.id, IngestionJob.document_id).where(IngestionJob.status == "pending")
        ).all()
    return [(str(job_id), str(document_id)) for job_id, document_id in rows]


def requeue_running_jobs(engine: Engine) -> int:
    """Shutdown path (U-ARCH-04): put running jobs back to ``queued`` for resume."""
    from sqlalchemy.orm import Session

    from app.models import IngestionJob

    with Session(engine) as session:
        result = session.execute(
            update(IngestionJob).where(IngestionJob.status == "running").values(status="pending")
        )
        session.commit()
        return int(result.rowcount or 0)


def cleanup_expired_jobs(engine: Engine, retention_days: int | None = None) -> int:
    """Delete terminal jobs older than the retention window (U-DATA-07)."""
    from sqlalchemy.orm import Session

    from app.models import IngestionJob

    days = settings.job_retention_days if retention_days is None else retention_days
    if days <= 0:
        return 0
    from datetime import timedelta

    from sqlalchemy import delete as sa_delete

    cutoff = datetime.now(UTC) - timedelta(days=days)
    ended_at = func.coalesce(IngestionJob.finished_at, IngestionJob.started_at, IngestionJob.created_at)
    with Session(engine) as session:
        result = session.execute(
            sa_delete(IngestionJob).where(
                IngestionJob.status.in_(["completed", "partial", "failed", "cancelled"]),
                ended_at < cutoff,
            )
        )
        session.commit()
        count = int(result.rowcount or 0)
    if count:
        logger.info("cleaned up expired ingestion jobs", extra=log_data(jobs=count, retention_days=days))
    return count


def init_db(engine: Engine | None = None) -> dict[str, object]:
    """Full bootstrap. Returns a summary dict (also used by ``/api/health``)."""
    engine = engine or get_engine()
    ensure_vector_extension(engine)
    created = create_tables(engine)
    migrations_applied = run_migrations(engine)
    index_kind = ensure_vector_index(engine)
    ensure_fts_index(engine)
    reconciled = reconcile_orphan_jobs(engine)
    expired_jobs = cleanup_expired_jobs(engine)

    with engine.connect() as conn:
        documents = conn.execute(text("SELECT count(*) FROM documents")).scalar() or 0
        chunks = conn.execute(text("SELECT count(*) FROM document_chunks")).scalar() or 0
        embedded = (
            conn.execute(text("SELECT count(*) FROM document_chunks WHERE embedding IS NOT NULL")).scalar()
            or 0
        )
    summary = {
        "tables_created": created,
        "migrations_applied": migrations_applied,
        "vector_index": index_kind,
        "documents": int(documents),
        "chunks": int(chunks),
        "embedded_chunks": int(embedded),
        "reconciled_jobs": reconciled,
        "expired_jobs": expired_jobs,
    }
    logger.info("database ready", extra=log_data(**{k: str(v) for k, v in summary.items()}))
    return summary


def check_embedding_dimension(engine: Engine | None = None) -> int | None:
    """
    Verify the stored vector dimension matches ``EMBEDDING_DIMENSION``.

    Mismatch is the #1 cause of cryptic ``vector size mismatch in input vector``
    errors after swapping models, so we detect it up front and say so plainly.
    """
    engine = engine or get_engine()
    sql = text(
        "SELECT a.atttypmod FROM pg_attribute a "
        "WHERE a.attrelid = 'document_chunks'::regclass "
        "AND a.attname = 'embedding' AND NOT a.attisdropped"
    )
    try:
        with engine.connect() as conn:
            row = conn.execute(sql).first()
    except Exception:  # pragma: no cover - table may not exist yet  # noqa: BLE001 - deliberate best-effort boundary (see comment above)
        return None
    if not row or row[0] is None:
        return None
    # pgvector keeps the dimension in the type modifier; -1 means "unspecified".
    return int(row[0]) if int(row[0]) > 0 else None


def main() -> int:
    """CLI entry point: ``python -m app.db.init_db``"""
    from app.core.logging import setup_logging

    setup_logging(settings.log_level, settings.log_json)
    try:
        summary = init_db()
    except Exception as exc:  # pragma: no cover - operator tooling  # noqa: BLE001 - deliberate best-effort boundary (see comment above)
        print(f"\nInit failed: {exc}\n", file=sys.stderr)
        return 1
    print("\nDatabase initialised:")
    for key, value in summary.items():
        print(f"  {key:>18}: {value}")
    expected = check_embedding_dimension()
    print(f"  {'embedding dimension':>18}: {expected if expected else settings.embedding_dimension}")
    if expected and expected != settings.embedding_dimension:
        print(
            f"\nWARNING: the stored vectors are {expected}-dim but EMBEDDING_DIMENSION="
            f"{settings.embedding_dimension}. Every similarity query would fail with "
            f'"vector size mismatch" until they agree.\n'
            "  Either set EMBEDDING_DIMENSION back to "
            f"{expected} (and EMBEDDING_MODEL to the model that produced it),\n"
            "  or re-embed the corpus for the new dimension: set both env values, clear the\n"
            "  stale vectors, resize the column, then re-index everything:\n"
            "    psql -c 'UPDATE document_chunks SET embedding = NULL'\n"
            "    psql -c 'ALTER TABLE document_chunks ALTER COLUMN embedding TYPE vector("
            f"{settings.embedding_dimension})'\n"
            "    # then Library -> select all -> Re-index\n"
            "    # (or POST /api/documents/{id}/reindex per document)\n",
            file=sys.stderr,
        )
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
