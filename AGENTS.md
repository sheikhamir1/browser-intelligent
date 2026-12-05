# AGENTS.md — Rules for AI agents working on this repo

> These rules are **non-negotiable**. Read them before running anything.

## 1. Ports: never kill, always increment (development)

**Never kill a process to free a port.** If the port you want is already in use,
increment the port by **1** and try again, repeating until you find a free one.

- Applies to **every** service and **every** port: frontend (Vite), backend
  (uvicorn), and the database (Postgres).
- Example: want `8001`, but it is busy → try `8002` → busy → `8003` → … until free.
- Do **not** run `Stop-Process`, `taskkill`, `kill`, `docker stop`, or anything
  that terminates another running process to reclaim a port. Another agent or the
  user may be using it.
- The Playwright MCP on `:8931` is **special**: never kill it. If it is missing,
  start it with `npx @playwright/mcp@latest --port 8931` in a background terminal
  and leave that terminal alone.
- **Exception (release only):** when the product is being finalized for shipping,
  the ports are pinned back to the canonical values (Postgres `5434`, API `8001`,
  frontend `5173` native / `5174` Docker, prod nginx `3000`) and the loopback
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