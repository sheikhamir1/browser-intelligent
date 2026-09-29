#!/usr/bin/env bash
# Provision the local runtime (PostgreSQL + pgvector + Python venv) that the
# sandbox reset removed. Safe to re-run: every step is idempotent.
set -uo pipefail

export DEBIAN_FRONTEND=noninteractive

echo "== apt: postgres + pgvector =="
if ! command -v pg_ctlcluster >/dev/null 2>&1 && ! [ -d /usr/lib/postgresql ]; then
  sudo apt-get update -qq
  sudo apt-get install -y -qq postgresql postgresql-17-pgvector || sudo apt-get install -y -qq postgresql postgresql-pgvector
fi
echo "installed: $(ls /usr/lib/postgresql 2>/dev/null | tr '\n' ' ')"

echo "== start cluster =="
sudo pg_ctlcluster 17 main start 2>&1 | tail -2 || true
sleep 2
sudo -u postgres psql -tAc "select 'pg-ok', version()" | head -1

echo "== roles + databases =="
sudo -u postgres psql -c "ALTER USER postgres PASSWORD 'postgres'" >/dev/null
sudo -u postgres psql -tAc "select 1 from pg_database where datname='browser_intelligence'" | grep -q 1 ||
  sudo -u postgres createdb browser_intelligence
sudo -u postgres psql -tAc "select 1 from pg_database where datname='browser_intelligence_test'" | grep -q 1 ||
  sudo -u postgres createdb browser_intelligence_test
for db in browser_intelligence browser_intelligence_test; do
  sudo -u postgres psql -d "$db" -c "CREATE EXTENSION IF NOT EXISTS vector" >/dev/null
  echo "$db vector: $(sudo -u postgres psql -tAc "select extversion from pg_extension where extname='vector'" -d "$db")"
done

echo "== python venv =="
VENV=/home/user/.venv-check
if [ ! -x "$VENV/bin/python" ]; then
  python3 -m venv "$VENV"
fi
"$VENV/bin/pip" install -q --no-input --disable-pip-version-check -r /home/user/browser-intelligence-rag/backend/requirements.txt
echo "python: $("$VENV/bin/python" -V)  fastapi: $("$VENV/bin/pip" show fastapi 2>/dev/null | awk '/^Version/{print $2}')"
echo "== DONE =="
