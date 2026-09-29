"""
Engine, session factory and the ``get_db`` dependency.

Concurrency model (important, and deliberate)
--------------------------------------------
The app is async (FastAPI + LangChain coroutines) but uses the **sync**
SQLAlchemy ORM. Rationale:

* blocking Postgres I/O inside the event loop is the classic way to make an
  async API "work in dev, melt in prod"; we avoid it with two simple rules:
  1. plain endpoints are declared ``def`` - FastAPI runs them in its threadpool,
     so the sync session never touches the loop;
  2. ``async def`` endpoints (SSE streaming, background ingestion) wrap their DB
     calls in :func:`db_call`, which hops to a worker thread.
* one session per request keeps transactions trivial: commit at the end,
  roll back on any exception.
* the alternative (``AsyncSession`` + psycopg async) buys ~nothing here, because
  query time is a small fraction of request time (embedding + LLM dominate),
  while doubling the surface area for misuse.

``pool_pre_ping`` + ``pool_recycle`` matter for a Docker setup: Postgres
restarting (or a NAT timeout) otherwise surfaces as ``InterfaceError: connection
already closed`` on the first request after idle.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Generator, Iterator
from contextlib import contextmanager
from typing import Any, TypeVar

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import settings
from app.core.logging import get_logger, log_data

logger = get_logger(__name__)
T = TypeVar("T")

_engine: Engine | None = None
_SessionFactory: sessionmaker[Session] | None = None


def _create_engine() -> Engine:
    """Build the engine once per process with sane pool defaults."""
    logger.info(
        "connecting to database",
        extra=log_data(
            host=_safe_host(settings.database_url),
            database=settings.postgres_db,
            pool_size=settings.db_pool_size,
        ),
    )
    engine = create_engine(
        settings.database_url,
        # Short timeouts: a hung Postgres must surface as an error, not a frozen worker.
        connect_args={"connect_timeout": 10, "application_name": settings.app_name},
        pool_pre_ping=True,
        pool_timeout=30,
        pool_size=settings.db_pool_size,
        max_overflow=settings.db_max_overflow,
        pool_recycle=settings.db_pool_recycle_seconds,
        # Echo is opt-in via LOG_LEVEL=DEBUG to keep logs readable.
        echo=settings.log_level == "DEBUG" and settings.environment == "development",
        future=True,
    )

    # pgvector's HNSW search beam can only be set per-session, so apply it on
    # every pooled connection as it is created. Without this, pgvector's default
    # ef_search (40) silently caps how many candidates hybrid retrieval sees.
    ef_search = max(40, int(settings.retrieval_candidate_k) * 2)

    @event.listens_for(engine, "connect")
    def _configure_session(dbapi_conn: Any, _record: Any) -> None:
        """
        Per-connection session tuning, best effort.

        Each statement is attempted independently and the connection is *always*
        returned to a clean transaction state: ``hnsw.ef_search`` is unknown until
        pgvector's library is loaded in the session, and letting that failure
        stand would abort the transaction and make the very next query die with
        ``InFailedSqlTransaction`` (which is exactly what this guard prevents).
        """
        statements = [
            (f"SET hnsw.ef_search = {ef_search}", ()),
            ("SET statement_timeout = '60s'", ()),  # one bad query cannot pin a pool slot
        ]
        cursor = dbapi_conn.cursor()
        try:
            for sql, params in statements:
                try:
                    cursor.execute(sql, params) if params else cursor.execute(sql)
                except Exception as exc:  # noqa: BLE001 - tuning is never fatal
                    # Clear the aborted-transaction state before the next statement.
                    try:
                        dbapi_conn.rollback()
                    except Exception:  # noqa: BLE001 - best-effort boundary, see the docstring above
                        pass
                    logger.debug(
                        "session tuning skipped",
                        extra=log_data(statement=sql.split()[1], error=str(exc)[:120]),
                    )
        finally:
            cursor.close()
            try:
                dbapi_conn.commit()  # psycopg3 runs autocommit-off at the driver level
            except Exception:  # noqa: BLE001 - best-effort boundary, see the docstring above
                pass

    return engine


def _safe_host(url: str) -> str:
    """Host:port without credentials, for logging."""
    try:
        return url.split("@", 1)[-1].split("/", 1)[0]
    except Exception:  # noqa: BLE001 - best-effort boundary, see the docstring above
        return "unknown"


def get_engine() -> Engine:
    global _engine
    if _engine is None:
        _engine = _create_engine()
    return _engine


def get_sessionmaker() -> sessionmaker[Session]:
    global _SessionFactory
    if _SessionFactory is None:
        _SessionFactory = sessionmaker(
            bind=get_engine(),
            autoflush=False,  # only flush when we ask (fewer surprise queries)
            expire_on_commit=False,  # keep ORM objects usable after commit
            future=True,
        )
    return _SessionFactory


# --------------------------------------------------------------------------- #
# FastAPI dependency
# --------------------------------------------------------------------------- #


def get_db() -> Generator[Session, None, None]:
    """``Depends(get_db)`` for **sync** endpoints. Commits/rolls back for you."""
    session = get_sessionmaker()()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


@contextmanager
def session_scope() -> Iterator[Session]:
    """Manual transaction scope for code outside a request (background jobs)."""
    session = get_sessionmaker()()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


async def db_call(fn: Callable[..., T], *args: Any, **kwargs: Any) -> T:
    """
    Run a sync DB callable in a worker thread from async code.

    The callable owns its transaction (it uses :func:`session_scope`), so async
    callers never hold a session across an ``await`` of a model call.

        await db_call(document_repo.delete, document_id)
    """
    return await asyncio.to_thread(_run_with_scope, fn, *args, **kwargs)


def _run_with_scope(fn: Callable[..., T], *args: Any, **kwargs: Any) -> T:
    with session_scope() as session:
        return fn(session, *args, **kwargs)


def dispose_engine() -> None:
    """Close pooled connections (called on app shutdown, and between tests)."""
    global _engine, _SessionFactory
    if _engine is not None:
        _engine.dispose()
        logger.debug("database pool disposed")
    _engine = None
    _SessionFactory = None
