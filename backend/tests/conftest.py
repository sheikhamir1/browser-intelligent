"""
Shared pytest fixtures.

Two fixtures matter most:

* **provider isolation** - tests run with ``EMBEDDING_PROVIDER=local`` and
  ``LLM_PROVIDER=offline`` so the suite needs *no API key and no network*. The
  same offline path ships in the product (it is what makes "run it without a key"
  possible), so these tests exercise real code, not mocks.
* **database isolation** - integration tests create and drop a dedicated
  ``browser_intelligence_test`` schema and are skipped (not failed) when no
  PostgreSQL is reachable, so a fresh clone without docker still gets a green run.
"""

from __future__ import annotations

import os
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

# --------------------------------------------------------------------------- #
# Environment MUST be set before any ``app.*`` import (settings are read once).
# --------------------------------------------------------------------------- #
os.environ.update(
    {
        "ENVIRONMENT": "test",
        "LOG_LEVEL": "WARNING",
        "LOG_JSON": "false",
        "ENABLE_API_DOCS": "false",
        # Offline providers by default: deterministic, free, no network. The API
        # keys are deliberately NOT blanked out - the provider pin above is what
        # keeps the suite offline - so `EMBEDDING_PROVIDER=gemini pytest -m live`
        # can reuse the .env key and actually exercise the real provider.
        # Keep tests fast and legible.
        "CHUNK_SIZE_WORDS": "60",
        "CHUNK_OVERLAP_WORDS": "12",
        "TOP_K_RESULTS": "3",
        "RETRIEVAL_CANDIDATE_K": "8",
        "ENABLE_RERANKING": "false",
        "ENABLE_QUERY_REWRITE": "false",
        "MIN_SIMILARITY": "0.0",
        "MAX_CHUNKS_PER_DOCUMENT": "2",
        "AUTO_INIT_SCHEMA": "false",  # the engine fixture owns schema creation
    }
)

# Point at a test database if the caller did not choose one.
os.environ.setdefault("EMBEDDING_PROVIDER", "local")
os.environ.setdefault("LLM_PROVIDER", "offline")
os.environ.setdefault("POSTGRES_DB", "browser_intelligence_test")
os.environ.setdefault("POSTGRES_HOST", "localhost")
os.environ.setdefault("POSTGRES_PORT", "5432")
os.environ.setdefault("POSTGRES_USER", "postgres")
os.environ.setdefault("POSTGRES_PASSWORD", "postgres")


@pytest.fixture(scope="session")
def db_available() -> bool:
    """True when a PostgreSQL with pgvector is reachable at the configured URL."""
    import psycopg

    try:
        with psycopg.connect(
            host=os.environ["POSTGRES_HOST"],
            port=int(os.environ["POSTGRES_PORT"]),
            user=os.environ["POSTGRES_USER"],
            password=os.environ["POSTGRES_PASSWORD"],
            dbname="postgres",
            connect_timeout=3,
        ) as conn:
            conn.execute("SELECT 1")
        return True
    except Exception:
        return False


@pytest.fixture(scope="session")
def test_database(db_available: bool) -> str:
    """
    Create the test database (with the vector extension) once per session.

    Uses its own schema so running the suite can never touch development data -
    a destructive test against the wrong DB is the kind of accident worth paying a
    little setup complexity to avoid.
    """
    if not db_available:
        pytest.skip("PostgreSQL not reachable - integration tests need a database (see README)")
    import psycopg

    dbname = os.environ["POSTGRES_DB"]
    with psycopg.connect(
        host=os.environ["POSTGRES_HOST"],
        port=int(os.environ["POSTGRES_PORT"]),
        user=os.environ["POSTGRES_USER"],
        password=os.environ["POSTGRES_PASSWORD"],
        dbname="postgres",
        autocommit=True,
    ) as conn:
        exists = conn.execute("SELECT 1 FROM pg_database WHERE datname = %s", (dbname,)).fetchone()
        if not exists:
            conn.execute(f'CREATE DATABASE "{dbname}"')
        conn.execute(f'GRANT ALL PRIVILEGES ON DATABASE "{dbname}" TO {os.environ["POSTGRES_USER"]}')
    return dbname


def _reset_test_database(user: str, password: str, host: str, port: int, dbname: str) -> None:
    """
    Drop locks a previous crashed run may have left on the test database.

    Why this exists: a killed pytest leaves its PostgreSQL backends behind, some of
    them ``idle in transaction``, and the next run's DDL (or its cleanup DELETE)
    then waits for a lock that will never be released - the suite appears to hang
    with no output, which is the worst possible failure mode for a newcomer.
    Terminating other clients of *the test database only* (never the dev database)
    turns that hang into a clean start.
    """
    import psycopg

    try:
        with psycopg.connect(
            host=host, port=port, user=user, password=password, dbname="postgres", autocommit=True
        ) as conn:
            conn.execute(
                """
                SELECT pg_terminate_backend(pid)
                  FROM pg_stat_activity
                 WHERE datname = %s AND pid <> pg_backend_pid()
                """,
                (dbname,),
            )
            row = conn.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = %s", (dbname,)
            ).fetchone()
            killed = (row[0] if row else 0) - 1  # minus ourselves
        if killed:
            print(f"[conftest] cleared {killed} stale connection(s) on {dbname} from a previous run")
    except Exception as exc:
        print(f"[conftest] could not clear stale connections ({exc}); relying on lock_timeout")


@pytest.fixture(scope="session")
def engine(test_database: str):
    """SQLAlchemy engine for the test database, with schema created once."""
    from sqlalchemy import create_engine, text

    from app.models import conversation, document, ingestion_job  # noqa: F401  (register tables)
    from app.models.base import Base

    url = (
        f"postgresql+psycopg://{os.environ['POSTGRES_USER']}:{os.environ['POSTGRES_PASSWORD']}"
        f"@{os.environ['POSTGRES_HOST']}:{os.environ['POSTGRES_PORT']}/{test_database}"
    )
    eng = create_engine(url, pool_pre_ping=True, future=True)
    _reset_test_database(
        os.environ["POSTGRES_USER"],
        os.environ["POSTGRES_PASSWORD"],
        os.environ["POSTGRES_HOST"],
        int(os.environ["POSTGRES_PORT"]),
        test_database,
    )
    # A 5s lock budget means a stuck database reports an error here instead of
    # hanging the suite silently. SET LOCAL (inside a transaction) is essential:
    # a plain SET stays attached to the *connection*, and the connection goes back
    # into the shared pool that the application also uses - so the app would
    # inherit our test timeouts and start failing with LockNotAvailable.
    with eng.begin() as conn:
        conn.execute(text("SET LOCAL lock_timeout = '5000'"))
        conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        # bind=conn (not bind=eng): the SET above only applies to *this* connection,
        # and a pool checkout would silently run the DDL with no lock budget.
        Base.metadata.drop_all(bind=conn)
        Base.metadata.create_all(bind=conn)
        conn.commit()
    # ANN + GIN indexes are not created by create_all's plain index DDL for
    # operator classes, so reuse the app's own logic (keeps parity with production).
    from app.db.init_db import ensure_fts_index, ensure_vector_index

    ensure_vector_index(eng)
    ensure_fts_index(eng)
    yield eng
    eng.dispose()


@pytest.fixture
def db_session(engine) -> Iterator:
    """A session rolled back after each test (fast isolation, no re-create)."""
    from sqlalchemy.orm import Session

    with Session(engine) as session:
        transaction = session.begin()
        try:
            yield session
        finally:
            transaction.rollback()
            session.close()


@pytest.fixture
def clean_tables(engine):
    """
    Empty the corpus between tests.

    ``DELETE`` rather than ``TRUNCATE`` on purpose: TRUNCATE takes ACCESS EXCLUSIVE
    on every table, so one slow background job (an embedding task that is still
    updating ``documents``) blocks cleanup for the rest of the session. Row-level
    DELETE only waits for the rows it touches, and ``lock_timeout`` makes even that
    wait loud and quick instead of silent and forever. Children first because
    ``ON DELETE CASCADE`` needs the parent statement to be the only writer.
    """
    from sqlalchemy import text

    tables = ("messages", "ingestion_jobs", "document_chunks", "documents", "conversations")
    with engine.begin() as conn:
        conn.execute(text("SET LOCAL lock_timeout = '5000'"))
        for attempt in range(6):
            try:
                for table in tables:
                    conn.execute(text(f"DELETE FROM {table}"))
                return
            except Exception as exc:
                if "lock" not in str(exc).lower() or attempt == 5:
                    raise
                time.sleep(0.5 * (attempt + 1))


@pytest.fixture(scope="session")
def client(engine):
    """
    ``TestClient`` wired to the test database.

    We override the ``get_db`` dependency instead of monkeypatching the engine, so
    application code (including background tasks) stays untouched - the same code
    path a real request takes.
    """
    from fastapi.testclient import TestClient
    from sqlalchemy.orm import Session

    # Route the app's own session factory at the test engine.
    import app.db.database as database_module
    from app.db.database import get_db, get_sessionmaker
    from app.main import create_app

    database_module._engine = engine
    database_module._SessionFactory = None
    test_factory = lambda: Session(bind=engine, autoflush=False, expire_on_commit=False)  # noqa: E731
    database_module._SessionFactory = test_factory

    app = create_app()

    def _session_override():
        session = test_factory()
        try:
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    app.dependency_overrides[get_db] = _session_override
    # Startup would otherwise call init_db against the *default* engine.
    app.state.schema_summary = {"tables_created": []}

    with TestClient(app) as test_client:
        yield test_client

    app.dependency_overrides.clear()
    database_module._SessionFactory = None
    database_module._engine = None
    _ = get_sessionmaker  # keep import for readers wondering about the factory


@pytest.fixture
def sample_page_html() -> str:
    """A realistic page: chrome everywhere, one article, a code block."""
    para = (
        "Retrieval augmented generation connects a language model to a document index so "
        "answers cite real passages instead of parametric memory. "
    )
    return f"""<!doctype html><html lang="en"><head>
    <title>Understanding RAG | KnowledgeBase Blog</title>
    <meta property="og:site_name" content="KnowledgeBase Blog">
    <meta name="author" content="Dana Reyes">
    <meta property="article:published_time" content="2026-03-04T09:00:00Z">
    <script>window.dataLayer=[{{'track':'beacon'}}];</script>
    <style>.sidebar{{position:fixed}}</style>
    </head><body>
    <div class="cookie-banner">We use cookies to improve your experience. <button>Accept</button></div>
    <nav><a href="/">Home</a><a href="/blog">Blog</a><a href="/docs">Docs</a></nav>
    <main><article>
      <h1>Understanding RAG</h1>
      <p>{para}</p>
      <h2>Chunking</h2>
      <p>Chunk size trades recall against precision. {para}</p>
      <pre><code>def search(q, k=6):
    return index.vector_search(embed(q), k=k)</code></pre>
      <ul><li>Embed each chunk once at write time</li><li>Rerank only the fused candidates</li></ul>
      <div class="related-posts"><h3>You might also like</h3><p>Totally unrelated marketing copy that must not be indexed.</p></div>
    </article></main>
    <aside class="sidebar">Subscribe to our newsletter for weekly updates</aside>
    <div style="display:none">hidden modal: sign up to continue reading</div>
    <footer>Copyright 2026 KnowledgeBase</footer>
    <div class="comments-section"><h3>3 comments</h3><p>spam spam spam</p></div>
    </body></html>"""
