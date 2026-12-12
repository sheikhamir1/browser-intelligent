# AGENTS.md — Rules for AI agents working on this repo

> These rules are **non-negotiable**. Read them before running anything.

## 1. Ports: never kill, always increment (development)

**Never kill a process to free a port.** If the port you want is already in use,
increment the port by **1** and try again, repeating until you find a free one.

- Applies to **every** service and **every** port: frontend (Vite), backend
  (uvicorn), and the database (Postgres).
- Example: want `8003`, but it is busy → try `8004` → busy → `8003` → … until free.
- Do **not** run `Stop-Process`, `taskkill`, `kill`, `docker stop`, or anything
  that terminates another running process to reclaim a port. Another agent or the
  user may be using it.
- The Playwright MCP on `:8931` is **special**: never kill it. If it is missing,
  start it with `npx @playwright/mcp@latest --port 8931` in a background terminal
  and leave that terminal alone.
- **Exception (release only):** when the product is being finalized for shipping,
  the ports are pinned back to the this repo's fixed set (Postgres `5436`, API `8003`,
  frontend `5175` native / `5176` Docker, prod nginx `3002`) and the loopback
  bind is enforced. Until then, increment freely.

## 2. Frozen branches

The branches `arena/01a0ee22-browser`, `imported/arena-01a0ee22-browser`, and
`project` are **OLD / FROZEN**. Never edit, commit to, merge into, rebase, rename,
or delete them. All work happens on `browser-intelligent`.

## 3. Git

Never run a `git` command without asking the user first.

## 4. Definition of done

Every change traces to an ID in `future.md`, is logged in `tracker.md`, and is
verified (lint + tests + build, and live in the browser where relevant).

## 5. Always state the test ports (frontend first)

Whenever servers are started or work is handed over for manual testing, the
final message **must** clearly state:

- **Frontend URL + port first** (the actionable one — e.g. `http://localhost:5180`).
  The user only ever opens the frontend; it must be the Vite instance whose
  proxy target is the backend that has the new code.
- **Backend port second**, for knowledge only (e.g. `backend :8009`).

Reason (learned the hard way): every Vite instance keeps the proxy target from
its own launch time, and old instances are never killed (rule 1), so several
frontends can be alive at once serving the *new* UI against *stale* backends —
the exact mismatch behind the re-index and soft-delete/Undo incidents. One
prominent frontend URL per hand-over prevents testing against the wrong stack.

## 6. Docker: never bind a busy host port — use `scripts/docker-up.ps1`

Container host ports follow the same "never kill, always increment" rule as
rule 1. If a published port (production `3002`, dev `8003`/`5176`, mock runner bases
`8004`/`3004`/`15434`; compose defaults `8002`/`5175`/`15432`) is busy, the next free port is **base + 1, + 2, …**
until one is free.

- **Start Docker stacks with `scripts/docker-up.ps1`**, not a bare
  `docker compose up` on a possibly-busy port:
  - `.\scripts\docker-up.ps1` — production
  - `.\scripts\docker-up.ps1 -Mode dev` — hot-reload dev
  - `.\scripts\docker-up.ps1 -Mode mock` — disposable clone
  It probes Windows, increments until free, reuses the port of an
  already-running stack, then prints and opens the URL. (`-NoBuild`, `-NoOpen`,
  `-DryRun` are available.)
- All published ports stay **loopback-only** (`127.0.0.1:<host>:<container>`).
  Do not use bare `"3002:3002"` / `0.0.0.0` — that exposes private docs to the
  LAN. `127.0.0.1::3002` (random) or a range (`127.0.0.1:3002-3012:3002`) is fine
  only when you just need *a* free port; use the wrapper when you need
  sequential base, base+1, base+2, ….
- Docker binds ports at `docker compose up`, never at `docker build`. Never kill
  or stop another stack (or the Playwright MCP on `:8931`) to reclaim a port.
- The E2E runner (`scripts/e2e.py`) already auto-increments its own ports — do
  not wrap it or change its compose file to `::`.
- The release-pinning exception in rule 1 still applies when finalizing a ship.

## 7. PostgreSQL image is pinned to `pgvector/pgvector:pg17`

Every stack (`docker-compose.yml`, `docker-compose.e2e.yml`,
`docker-compose.mock.yml`, the Makefile, and CI) uses
**`pgvector/pgvector:pg17`** (PostgreSQL 17 + pgvector). Do not pin `pg16` or
`postgres:16` anywhere.

- PG17 cannot open a PG16 data directory. Switching an existing volume needs a
  dump/restore (`pg_dump` → fresh volume → `pg_restore`) or wiping the volume.
  Never wipe the production volume without explicit user confirmation.
- Do **not** jump to pg18+: it moved `PGDATA` to `/var/lib/postgresql` and
  changes the volume mount; staying on 17 avoids that.