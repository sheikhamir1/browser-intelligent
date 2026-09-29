#!/usr/bin/env bash
# Provision the local runtime for a native (non-Docker) run:
#   1. PostgreSQL + pgvector listening on localhost:5432
#   2. the `browser_intelligence` + `browser_intelligence_test` databases
#   3. the backend venv (backend/.venv - the same one `make api` uses)
#   4. the schema (python -m app.db.init_db)
#
# Safe to re-run: every step is idempotent and reuses whatever already works
# (a system install, a user-managed postgres, an existing venv).
#
# Fixes over the previous revision:
#   * paths are derived from this script's location - the old version pip
#    -installed from a hardcoded /home/user/browser-intelligence-rag/... which
#     does not exist in most checkouts, and failed *silently* (no `set -e`);
#   * the cluster version is discovered instead of hardcoding `17 main`
#     (Debian bookworm ships 15, Ubuntu 24.04 ships 16);
#   * database setup prefers a password check over the network first, so it
#     works against any already-running server (docker, podman, systemd, or a
#     user-space postgres) and only falls back to `sudo -u postgres` locally.
set -uo pipefail

export DEBIAN_FRONTEND=noninteractive

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_DIR="$REPO_ROOT/backend"
VENV="$BACKEND_DIR/.venv"
REQS="$BACKEND_DIR/requirements.txt"
PGHOST="${POSTGRES_HOST:-localhost}"
PGPORT="${POSTGRES_PORT:-5432}"
PGUSER="${POSTGRES_USER:-postgres}"
PGPASSWORD="${POSTGRES_PASSWORD:-postgres}"
# Exported so the pgpy snippets below see the same overrides as this shell.
export PGHOST PGPORT PGUSER PGPASSWORD
DATABASES=(browser_intelligence browser_intelligence_test)

echo "== python venv =="
if [ ! -x "$VENV/bin/python" ]; then
  python3 -m venv "$VENV" || { echo "ERROR: could not create $VENV"; exit 1; }
fi
if [ ! -f "$REQS" ]; then
  echo "ERROR: $REQS not found - run this from a full checkout of the repository"; exit 1
fi
"$VENV/bin/pip" install -q --no-input --disable-pip-version-check -r "$REQS" \
  || { echo "ERROR: pip install failed for $REQS"; exit 1; }
echo "python: $("$VENV/bin/python" -V)  venv: $VENV"

# Run one python snippet with the venv interpreter; stdin is the script.
pgpy() {
  "$VENV/bin/python" - "$@" <<'PY'
import os, sys
import psycopg

host = os.environ.get("PGHOST", "localhost")
port = int(os.environ.get("PGPORT", "5432"))
user = os.environ.get("PGUSER", "postgres")
password = os.environ.get("PGPASSWORD", "postgres")

action = sys.argv[1]

def connect(dbname):
    return psycopg.connect(host=host, port=port, user=user, password=password,
                           dbname=dbname, connect_timeout=5)

if action == "check":
    try:
        with connect("postgres") as conn:
            conn.execute("SELECT 1")
    except Exception as exc:
        print(f"not reachable: {exc}".splitlines()[0][:200])
        sys.exit(1)
    print(f"reachable at {host}:{port}")
elif action == "setup":
    with connect("postgres") as conn:
        # Reaching this point already proves the configured credentials work
        # (the `check` action ran first); now make the databases exist.
        # CREATE DATABASE cannot run inside a transaction block.
        conn.autocommit = True
        for dbname in sys.argv[2:]:
            exists = conn.execute(
                "SELECT 1 FROM pg_database WHERE datname = %s", (dbname,)
            ).fetchone()
            if not exists:
                conn.execute(f'CREATE DATABASE "{dbname}"')
                print(f"created database {dbname}")
            else:
                print(f"database {dbname}: ok")
    for dbname in sys.argv[2:]:
        with connect(dbname) as conn:
            row = conn.execute(
                "SELECT extversion FROM pg_extension WHERE extname = 'vector'"
            ).fetchone()
            if row:
                print(f"{dbname} pgvector: {row[0]}")
            else:
                try:
                    conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
                    conn.commit()
                    row = conn.execute(
                        "SELECT extversion FROM pg_extension WHERE extname = 'vector'"
                    ).fetchone()
                    print(f"{dbname} pgvector: {row[0] if row else 'installed'}")
                except Exception as exc:
                    print(f"{dbname}: pgvector extension unavailable ({str(exc).splitlines()[0][:160]})")
                    print("  install the pgvector package for your PostgreSQL version, then re-run")
                    sys.exit(2)
PY
}

echo "== postgres: ${PGHOST}:${PGPORT} =="
if pgpy check >/dev/null 2>&1; then
  echo "server already running"
else
  echo "server not reachable - attempting to install/start one (Debian/Ubuntu path)"
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -qq || true
    sudo apt-get install -y -qq postgresql postgresql-17-pgvector \
      || sudo apt-get install -y -qq postgresql postgresql-pgvector \
      || sudo apt-get install -y -qq postgresql \
      || echo "WARNING: apt could not install PostgreSQL (offline mirror?); continuing with what is present"
  fi
  # Start every installed cluster (version differs per distro: 15/16/17/...).
  if command -v pg_ctlcluster >/dev/null 2>&1; then
    for version in $(ls /etc/postgresql 2>/dev/null | sort -V); do
      sudo pg_ctlcluster "$version" main start 2>/dev/null && break
    done
  fi
  if command -v systemctl >/dev/null 2>&1; then
    sudo systemctl start postgresql 2>/dev/null || true
  fi
  sleep 2
  # Fresh installs authenticate locally via peer auth; set the password the
  # application will use over TCP through that trusted local connection.
  if command -v sudo >/dev/null 2>&1 && id postgres >/dev/null 2>&1; then
    sudo -u postgres psql -c "ALTER USER postgres PASSWORD '${PGPASSWORD}'" >/dev/null 2>&1 || true
  fi
  if pgpy check >/dev/null 2>&1; then
    echo "server started"
  else
    echo "ERROR: PostgreSQL is not reachable at ${PGHOST}:${PGPORT}."
    echo "  - Docker path (recommended):  make db     (or: docker compose up -d)"
    echo "  - Native path: install PostgreSQL 15+ with pgvector, start it, then re-run this script"
    echo "  - See README 'Run it locally' for the per-platform commands"
    exit 1
  fi
fi

echo "== databases + pgvector =="
pgpy setup "${DATABASES[@]}" || exit $?

echo "== schema =="
(cd "$BACKEND_DIR" && "$VENV/bin/python" -m app.db.init_db) || exit $?

echo "== DONE =="
echo "  venv     $VENV"
echo "  api      cd backend && $VENV/bin/python -m uvicorn app.main:app --port 8001"
echo "  tests    cd backend && $VENV/bin/python -m pytest -q"
