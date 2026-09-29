-- Runs once, when the postgres volume is first created (the image's
-- /docker-entrypoint-initdb.d hook). The backend also enables the extension
-- idempotently in `python -m app.db.init_db`, so this file only closes the race:
-- the `vector` type exists before the API's first connection, so the CREATE TABLE
-- with a `vector(768)` column never sees "type vector does not exist".
--
-- The extension stays in `public` on purpose: the SQLAlchemy `Vector` type does not
-- schema-qualify it, so moving it to its own schema would need a search_path on
-- every connection.
CREATE EXTENSION IF NOT EXISTS vector;
