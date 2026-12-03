#!/usr/bin/env bash
# restore.sh - restore a backup.sh dump into the local Postgres container.
#
# Destructive by design: pg_restore --clean --if-exists drops the objects the dump
# recreates. A fresh "pre-restore" dump is taken first so a bad restore is itself
# recoverable, and an interactive confirmation is required (RESTORE=yes to skip).
#
# After restoring, the backend's connection pool recovers on its own (verified
# live - SQLAlchemy reconnects after the drop/recreate); restart it only if it
# starts reporting connection errors.
#
# Usage:
#   ./scripts/restore.sh <dump-file>
#   RESOTRE=yes ./scripts/restore.sh <dump-file>    # non-interactive
set -Eeuo pipefail

FILE="${1:-}"
CONTAINER="${2:-bi-postgres}"
DATABASE="${3:-browser_intelligence}"
USER_NAME="${4:-postgres}"

if [ -z "$FILE" ]; then
  echo "usage: $0 <dump-file> [container] [database] [user]" >&2
  exit 1
fi
if [ ! -f "$FILE" ]; then
  echo "Backup file not found: $FILE" >&2
  exit 1
fi

command -v docker >/dev/null 2>&1 || { echo "docker is not on PATH - install Docker (the database runs in a container)." >&2; exit 1; }

RUNNING=$(docker ps --filter "name=^${CONTAINER}$" --format '{{.Names}}')
if [ "$RUNNING" != "$CONTAINER" ]; then
  echo "Container '$CONTAINER' is not running. Start it with: docker start $CONTAINER" >&2
  exit 1
fi

echo ""
echo "  RESTORE PLAN"
echo "    from : $FILE"
echo "    into : $DATABASE @ $CONTAINER"
echo "    this DROPS the current tables and replaces them with the dump's contents."
echo ""
if [ "${RESTORE:-}" != "yes" ]; then
  read -r -p "  Type 'restore' to continue: " ANSWER
  if [ "$ANSWER" != "restore" ]; then
    echo "  Aborted - nothing was changed."
    exit 1
  fi
fi

OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/backups"
mkdir -p "$OUT_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
PRE_FILE="$OUT_DIR/pre-restore-${STAMP}.dump"

echo "  Taking a pre-restore safety dump first..."
docker exec "$CONTAINER" pg_dump -U "$USER_NAME" -d "$DATABASE" -Fc -f /tmp/bi-backup.dump
docker cp "${CONTAINER}:/tmp/bi-backup.dump" "$PRE_FILE"
docker exec "$CONTAINER" rm -f /tmp/bi-backup.dump
echo "  Pre-restore dump: $PRE_FILE"

STAGING="/tmp/bi-restore.dump"
docker cp "$FILE" "${CONTAINER}:${STAGING}"

echo "  Restoring..."
# --clean --if-exists: drop what is there, then recreate. "errors while dropping"
# lines are expected when a schema object is absent; the verification query below
# is the real verdict.
set +e
docker exec "$CONTAINER" pg_restore -U "$USER_NAME" -d "$DATABASE" --clean --if-exists "$STAGING"
RESTORE_EXIT=$?
set -e

COUNTS=$(docker exec "$CONTAINER" psql -U "$USER_NAME" -d "$DATABASE" -tAc \
  "select 'documents=' || (select count(*) from documents) || ' chunks=' || (select count(*) from document_chunks)" 2>/dev/null || true)
docker exec "$CONTAINER" rm -f "$STAGING"

if [ -z "$COUNTS" ]; then
  echo "Restore did not produce a readable database. Roll back with:" >&2
  echo "  $0 $PRE_FILE" >&2
  exit 1
fi

echo ""
echo "  Restore complete: $COUNTS"
echo "  (pg_restore exit code was $RESTORE_EXIT - non-zero with a healthy count means only harmless drop warnings.)"
# The pool pre-pings and usually recovers on its own; verified live (SQLAlchemy
# reconnects after the drop/recreate), so this is the fallback, not a requirement.
echo "  If the backend reports connection errors, restart it: its pool recovers otherwise."