# Contributing to Browser Intelligence

Thanks for your interest. This is a local-first, single-user project — changes should
keep it runnable offline on one machine with zero required setup.

## Branches

- Work on **`browser-intelligent`**. The branches `arena/01a0ee22-browser`,
  `imported/arena-01a0ee22-browser`, and `project` are frozen — never commit to,
  merge, rename, or delete them.
- Every change traces to an ID in `future.md` (add one if none fits) and is logged
  in `tracker.md` in the same change.

## Setup

Prerequisites and the full walkthrough are in the [README](README.md). The short version:

```bash
cp .env.example .env        # then fill in keys; never commit .env
make setup                  # venv + pip install + npm install
make db                     # shared Postgres (pgvector/pg17) on host :5436
make init-db                # schema + pgvector extension
make api                    # terminal 1 — backend on :8003
make web                    # terminal 2 — frontend on :5175
```

## Ports (never kill — increment)

Native dev and Docker containers are designed to run **at the same time** against
the **same** Postgres container, so nothing may collide:

| Stack | Frontend | Backend | Postgres |
| --- | --- | --- | --- |
| Native dev | `:5175` | `:8003` | Docker `:5436` (shared) |
| Docker dev (`--profile dev`) | `:5176` | `:8004` host → `:8003` container | Docker `:5436` (shared) |
| Production (nginx) | `:3002` | internal `:8003` (not published) | Docker `:5436` (shared) |

Rules:

- **Never kill a process to free a port.** If your port is busy, increment by 1
  (e.g. `8003` → `8004` → `8005`) and retry. Another terminal/agent may be using it.
- Start Docker stacks with `scripts/docker-up.ps1` (Windows), which probes and
  increments ports and keeps every bind loopback-only (`127.0.0.1:…`). Do not use a
  bare `docker compose up` against a possibly busy port, and never publish
  `0.0.0.0` binds.
- Postgres is pinned to **`pgvector/pgvector:pg17`** everywhere. Do not pin pg16
  or jump to pg18 (different `PGDATA` layout).

## Checks (must pass before pushing)

```bash
make check                                   # everything below, one command

cd backend && python -m pytest -q            # live/integration tests skip when unavailable
cd frontend && npm run lint && npm test && npm run build

node scripts/check_extension.mjs             # manifest/permissions honesty
python scripts/check_docker.py               # compose/COPY/env-key guards (140 checks)
python scripts/check_env_template.py         # .env.example keys vs Settings fields
```

Ruff gates **changed** Python files in CI (the pre-existing full-tree findings are
tracked separately — don't add new ones).

## Guidelines

- Backend: Python 3.11+, FastAPI, type hints in the existing style; one uvicorn
  worker only (in-flight jobs are process-owned asyncio tasks).
- Frontend: plain JavaScript/JSX (no TypeScript by design), React 19 + Vite.
- Extension: dependency-free MV3; keep `extension/PRIVACY.md` accurate.
- Secrets: never commit `.env`, keys, or corpus data. `GET /api/config` must stay masked.
- Docs: update `README.md` and the relevant guide in the same change; note the
  future/tracker ID in your commit/PR description.

## Reporting bugs and security issues

Use the issue templates. For security problems see [SECURITY.md](SECURITY.md) —
never include exploit payloads, `.env` contents, keys, or saved page content.
