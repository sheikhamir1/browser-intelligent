#!/usr/bin/env bash
# backup.sh - timestamped pg_dump of the local Postgres container.
#
# Why docker exec: the dump runs with the container's own pg_dump, so the server
# version always matches (nothing to install on the host) and the credentials
# stay inside the container instead of inside a script.
#
# Output: backups/browser-intelligence-<YYYYMMDD-HHMMSS>.dump (custom format).
# Usage:
#   ./scripts/backup.sh [container] [database] [user] [keep]
#   ./scripts/backup.sh bi-postgres browser_intelligence postgres 7
set -Eeuo pipefail

CONTAINER="${1:-bi-postgres}"
DATABASE="${2:-browser_intelligence}"
USER_NAME="${3:-postgres}"
KEEP="${4:-7}"

command -v docker >/dev/null 2>&1 || { echo "docker is not on PATH - install Docker (the database runs in a container)." >&2; exit 1; }

RUNNING=$(docker ps --filter "name=^${CONTAINER}$" --format '{{.Names}}')
if [ "$RUNNING" != "$CONTAINER" ]; then
  echo "Container '$CONTAINER' is not running. Start it with: docker start $CONTAINER" >&2
  exit 1
fi

OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/backups"
mkdir -p "$OUT_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
OUT_FILE="$OUT_DIR/browser-intelligence-${STAMP}.dump"
STAGING="/tmp/bi-backup.dump"

echo "  Dumping '$DATABASE' from container '$CONTAINER'..."
docker exec "$CONTAINER" pg_dump -U "$USER_NAME" -d "$DATABASE" -Fc -f "$STAGING"
docker cp "${CONTAINER}:${STAGING}" "$OUT_FILE"
docker exec "$CONTAINER" rm -f "$STAGING"

SIZE=$(wc -c <"$OUT_FILE" | tr -d ' ')
if [ "$SIZE" -lt 1024 ]; then
  rm -f "$OUT_FILE"
  echo "Dump looks empty ($SIZE bytes) - refusing to keep it. Is the database initialised?" >&2
  exit 1
fi

# Retention: newest $KEEP dumps survive.
ls -1t "$OUT_DIR"/browser-intelligence-*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | xargs -r rm -f

echo ""
echo "  Backup written: $OUT_FILE ($(du -h "$OUT_FILE" | cut -f1))"
echo "  Restore with:   ./scripts/restore.sh $OUT_FILE"