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

from sqlalchemy import Engine, text
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.exc import ProgrammingError

from app.core.config import settings
from app.core.logging import get_logger, log_data
from app.db.database import get_engine

# Import models so their tables are registered on Base.metadata.
from app.models import conversation as _conversation_models  # noqa: F401
from app.models import document as _document_models  # noqa: F401
from app.models import ingestion_job as _job_models  # noqa: F401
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
    A backend restart mid-embedding leaves jobs ``running`` forever. Mark them
    ``failed`` (and their documents ``partial``/``failed``) so the UI stops
    spinning and the user can retry. Returns how many jobs were reconciled.
    """
    with engine.begin() as conn:
        result = conn.execute(
            text(
                """
                UPDATE ingestion_jobs j
                   SET status = 'failed',
                       finished_at = now(),
                       error_message = 'interrupted by backend restart; re-save the page to retry'
                 WHERE j.status IN ('pending', 'running')
                """
            )
        )
        count = result.rowcount or 0
        if count:
            conn.execute(
                text(
                    """
                    UPDATE documents d
                       SET ingestion_status = CASE
                               WHEN d.chunk_count > 0 THEN 'partial' ELSE 'failed' END,
                           error_message = 'embedding interrupted by backend restart'
                      FROM ingestion_jobs j
                     WHERE j.document_id = d.id
                       AND j.status = 'failed'
                       AND d.ingestion_status IN ('queued', 'processing')
                    """
                )
            )
    if count:
        logger.warning("reconciled interrupted jobs", extra=log_data(jobs=count))
    return count


def init_db(engine: Engine | None = None) -> dict[str, object]:
    """Full bootstrap. Returns a summary dict (also used by ``/api/health``)."""
    engine = engine or get_engine()
    ensure_vector_extension(engine)
    created = create_tables(engine)
    soft_delete_column_added = ensure_soft_delete_column(engine)
    index_kind = ensure_vector_index(engine)
    ensure_fts_index(engine)
    reconciled = reconcile_orphan_jobs(engine)

    with engine.connect() as conn:
        documents = conn.execute(text("SELECT count(*) FROM documents")).scalar() or 0
        chunks = conn.execute(text("SELECT count(*) FROM document_chunks")).scalar() or 0
        embedded = (
            conn.execute(text("SELECT count(*) FROM document_chunks WHERE embedding IS NOT NULL")).scalar()
            or 0
        )
    summary = {
        "tables_created": created,
        "vector_index": index_kind,
        "documents": int(documents),
        "chunks": int(chunks),
        "embedded_chunks": int(embedded),
        "reconciled_jobs": reconciled,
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
