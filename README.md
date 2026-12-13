# Browser Intelligence RAG

[![CI](https://github.com/sheikhamir1/browser-intelligent/actions/workflows/ci.yml/badge.svg)](https://github.com/sheikhamir1/browser-intelligent/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) ![Python 3.11+](https://img.shields.io/badge/Python-3.11%2B-blue.svg) ![FastAPI](https://img.shields.io/badge/FastAPI-backend-009688.svg) ![React 19](https://img.shields.io/badge/React-19-61dafb.svg)

![Browser Intelligence dashboard](docs/Home.png)

Local-first "save the web, then ask about it". A Chrome extension captures pages, a FastAPI backend
cleans / chunks / embeds them into PostgreSQL + pgvector, and a React app gives you grounded
chat with clickable citations, hybrid search, an ingestion queue you can watch, and per-thread
retrieval controls — in a VS Code-style shell of resizable panels.

Everything runs on your machine. The only network calls are (a) the pages you choose to save and
(b) an external LLM/embedding API — and both of those are optional. The default local mode runs
**fully offline on Ollama** (see [Running with no API keys](#running-with-no-api-keys)).

```mermaid
flowchart LR
    subgraph clients["Your browser"]
        EXT["Chrome extension<br/>save page · selection · tabs · URL"]
        APP["React app<br/>grounded chat · library · source rail"]
    end

    subgraph server["FastAPI backend"]
        INGEST["Ingestion pipeline<br/>readability clean → LangChain chunk"]
        JOBS[("Job queue<br/>live progress + badge")]
        ROUTER{"Adaptive router<br/>retrieve / direct / clarify"}
        RETRIEVE["Hybrid retrieval<br/>vector (HNSW) + tsvector, RRF"]
        RERANK["Cross-encoder rerank<br/>(optional)"]
    end

    subgraph models["Model providers"]
        EMB["Embeddings<br/>Gemini · Ollama bge-m3"]
        LLM["Chat model<br/>Gemini · Ollama · NVIDIA"]
    end

    DB[("PostgreSQL 17 + pgvector<br/>chunks · HNSW · tsvector GIN")]

    EXT -- "POST /api/ingest" --> INGEST
    INGEST -- "chunks" --> EMB
    INGEST -- "vectors + text" --> DB
    INGEST -- "job id" --> JOBS
    JOBS -. "progress polling" .-> EXT

    APP -- "POST /api/chat/stream" --> ROUTER
    ROUTER -- "retrieve" --> RETRIEVE
    RETRIEVE -- "vector + keyword" --> DB
    RETRIEVE -- "top-k passages" --> RERANK
    RERANK -- "numbered context" --> LLM
    ROUTER -. "direct / clarify" .-> LLM
    LLM -- "answer + [1] citations + timings" --> APP

    classDef store fill:#f1f5f9,stroke:#475569,stroke-width:1px,color:#0f172a
    classDef model fill:#f0fdf4,stroke:#15803d,stroke-width:1px,color:#052e16
    class DB store
    class EMB,LLM,RERANK model
```

| Piece     | Stack                                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend   | Python 3.11+ · FastAPI · SQLAlchemy · psycopg 3 · **LangChain** (orchestration only — LangGraph is deliberately not used) · `google-genai`                                                                                                                                                                                                                                                        |
| Database  | PostgreSQL 17 · pgvector (HNSW) · `tsvector` GIN for keyword search                                                                                                                                                                                                                                                                                                                               |
| Frontend  | React 19 + Vite 8 + Tailwind v4, plain **JavaScript/JSX** (no TypeScript), react-query, zustand, Radix, framer-motion, react-markdown, **react-resizable-panels v4** (the panel shell)                                                                                                                                                                                                            |
| Extension | Manifest V3, zero dependencies, load-unpacked                                                                                                                                                                                                                                                                                                                                                     |
| Providers | Chosen per arm — chat: `gemini`/`nvidia`/`openai`/`ollama`/`offline`; embeddings: `gemini`/`ollama`/`local` (hashed). This repo's `.env.example` defaults to **NVIDIA chat** (`minimaxai/minimax-m3.1-flash`) + **Ollama `bge-m3` embeddings** (1024-d), plus a local cross-encoder reranker (opt-in). The code's built-in Ollama defaults are `llama3.1:8b` chat / `nomic-embed-text` embeddings |

---

## Table of contents

1. [Prerequisites](#prerequisites)
2. [Run it locally (no Docker)](#run-it-locally-no-docker)
3. [Run it with Docker Compose](#run-it-with-docker-compose)
4. [Install the Chrome extension](#install-the-chrome-extension)
5. [Install it as an app (PWA)](#install-it-as-an-app-pwa)
6. [Verify the install in 60 seconds](#verify-the-install-in-60-seconds)
7. [Running with no API keys](#running-with-no-api-keys)
8. [Providers: Gemini and local, chosen independently](#providers-gemini-and-local-chosen-independently)
9. [Tests and quality gates](#tests-and-quality-gates)
10. [Configuration reference](#configuration-reference)
11. [HTTP API](#http-api)
12. [How it works](#how-it-works)
13. [Backups](#backups)
14. [Troubleshooting](#troubleshooting)
15. [Project layout](#project-layout)
16. [Deviations from the original spec](#deviations-from-the-original-spec)
17. [License](#license)

---

## Current architecture at a glance

What this copy actually runs today (verified end-to-end in the browser):

**Runtime.** Postgres in Docker (`bi-postgres`, host port `5436`), the FastAPI backend native on
`:8003`, Vite dev on `:5175`. Ollama native on `:11434` serves chat (`llama3.2:1b`) and embeddings
(`bge-m3`, 1024-d); a local cross-encoder (`reranker_models/ms-marco-MiniLM-L12-v2`, weights
git-ignored — download or convert them yourself) reranks the hybrid shortlist. No external API key
is configured — nothing leaves the machine.

**App shell.** One resizable-panel shell (`react-resizable-panels` v4, swapped in for the old
hand-rolled drag hook) everywhere:

- **Sidebar ↔ main** — drag to resize (16–40rem), collapse to a 3.5rem icon rail via the header
  button or `b`; the rail is derived from the panel's real width, so a drag and the button can never
  disagree. Sizes, the collapsed state and the last expanded width persist across reloads.
- **Chat** — three panes: **History | Thread | Citation rail**, each with its own separator,
  persisted sizing and collapse. History is a panel _inside_ Chat, not a sidebar list.
- **Library** — a **Tags facets** rail (counts, click-to-filter) beside the document table.
- **Retrieval lab** — a **Scope** rail (document checklist) beside the results.
- The sidebar is **navigation only** (5 sections + New chat; the logo links home). Every
  page-specific list lives in that page's panel — see
  [What's inside](frontend/src/pages/HomePage.jsx) on the home page.

**Pages.** `/` is a product home (hero, live corpus counts and provider stack from
`/api/health`, the 5-stage pipeline, feature grid, a card per section); `/chat`, `/c/:id`,
`/library`, `/search`, `/dashboard`, `/settings` follow.

**Themes.** Light and dark, both complete token sets in `index.css`, applied before first paint by
`lib/theme.js` (no flash), toggled from any page header and in Settings → Interface. The Chrome
extension separately offers System / Light / Dark in its options page.

**Mobile** (<1024px): the sidebar becomes an overlay drawer; <1280px the inner rails become
overlays or hide — the panel machinery is simply not mounted where it cannot be used.

Reference screenshots for every page live in [`docs/design-references/`](docs/design-references/).

---

## Prerequisites

| Requirement    | Version                                         | Check                                                                  | Notes                                                                                                                |
| -------------- | ----------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Python         | **3.11+** (3.12/3.14 fine; this copy runs 3.14) | `python --version`                                                     | `requires-python = ">=3.11"` in `backend/pyproject.toml`                                                             |
| Node.js        | **20.19+ or 22+**                               | `node --version`                                                       | Vite 8 requires `^20.19.0 \|\| >=22.12.0`; 20.20 LTS is what this was built with                                     |
| npm            | 10+                                             | `npm --version`                                                        | ships with Node                                                                                                      |
| PostgreSQL     | **15+** with **pgvector 0.5+**                  | `psql -c "select extversion from pg_extension where extname='vector'"` | Docker path needs nothing installed (see step 3)                                                                     |
| Docker         | 24+ / Docker Desktop 4.25+                      | `docker compose version`                                               | only needed for the Compose paths (and it is the easiest way to get pgvector even locally)                           |
| Gemini API key | —                                               | —                                                                      | <https://aistudio.google.com/apikey>; free tier is enough for local use. Skip it entirely with the offline providers |
| Chrome         | 116+                                            | `chrome://version`                                                     | MV3 service-worker APIs used here (`chrome.scripting`, `storage.session`)                                            |

**One `.env` file is the whole configuration surface.** It lives at the repo root and is read by the
backend (native and containerised), by `scripts/*.sh`, and by docker compose.

```bash
cp .env.example .env
# then edit .env and set GOOGLE_API_KEY=... (this also covers EMBEDDING_API_KEY)
```

> 🔐 **Key hygiene.** `.env` is git-ignored, and the images never `COPY` it (see `.dockerignore`) —
> compose passes it in at run time. If this working copy already has an `.env` with a key in it,
> that key is real: replace it with your own and rotate it at <https://aistudio.google.com/apikey>.

---

## Run it locally (no Docker)

Four terminals is the honest answer for a dev setup; `make` shortcuts are in brackets.

### 1. Backend dependencies

<details>
<summary><b>macOS / Linux</b></summary>

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
pip install -r requirements.txt          # includes pytest + ruff
python -c "import fastapi, sqlalchemy, langchain, pgvector; print('backend deps ok')"
```

</details>

<details>
<summary><b>Windows PowerShell</b></summary>

```powershell
cd backend
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1             # if blocked: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
python -m pip install --upgrade pip
pip install -r requirements.txt
python -c "import fastapi, sqlalchemy, langchain, pgvector; print('backend deps ok')"
```

</details>

(Or `make setup`, which creates `backend/.venv` and installs the frontend deps too.)

### 2. PostgreSQL with pgvector

Pick **one**:

<details>
<summary><b>Option 1 — just the database in Docker (recommended everywhere, incl. Windows)</b></summary>

```bash
docker run -d --name bi-postgres -p 5436:5432 \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=browser_intelligence \
  -v bi-pgdata:/var/lib/postgresql/data \
  --health-cmd "pg_isready -U postgres" --health-interval 5s \
  pgvector/pgvector:pg17

# wait until it is actually accepting connections
until docker exec bi-postgres pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done
docker exec bi-postgres psql -U postgres -d browser_intelligence -c "create extension if not exists vector"
docker exec bi-postgres psql -U postgres -d browser_intelligence -c "select extversion from pg_extension where extname='vector'"
```

`make db` runs the same thing. Stop it later with `make db-stop` (the volume, and your documents,
survive).

</details>

<details>
<summary><b>Option 2 — fully native on macOS (Homebrew)</b></summary>

```bash
brew install postgresql@17 pgvector
brew services start postgresql@17
createdb browser_intelligence                      # uses your macOS user; see the note below
psql -d browser_intelligence -c "create extension if not exists vector"
psql -d browser_intelligence -c "select extversion from pg_extension where extname='vector'"
```

A native Homebrew cluster has no `postgres/postgres` credentials, so set your own in `.env`:

```ini
POSTGRES_USER=yourname
POSTGRES_PASSWORD=            # peer/trust auth: leave empty
POSTGRES_HOST=localhost
POSTGRES_PORT=5432
```

</details>

<details>
<summary><b>Option 3 — fully native on Debian/Ubuntu</b></summary>

```bash
sudo apt-get update
sudo apt-get install -y postgresql postgresql-17-pgvector || sudo apt-get install -y postgresql postgresql-pgvector
sudo pg_ctlcluster 17 main start || sudo systemctl start postgresql
sudo -u postgres psql -c "alter user postgres password 'postgres'"
sudo -u postgres createdb browser_intelligence
sudo -u postgres psql -d browser_intelligence -c "create extension if not exists vector"
```

`scripts/dev_provision.sh` does all of this idempotently (it also creates the `browser_intelligence_test`
database used by the integration tests) — it assumes a Debian-ish host with `sudo`.

</details>

<details>
<summary><b>Option 4 — Windows native</b></summary>

Install PostgreSQL 17 from the EDB installer, then pgvector from
<https://github.com/anisNayeb/PostgreSQL-Windows-pgvector/releases> (copy the `vector` files into the
install's `lib/` and `share/extension/` directories), then:

```powershell
& "C:\Program Files\PostgreSQL\17\bin\psql.exe" -U postgres -c "create database browser_intelligence"
& "C:\Program Files\PostgreSQL\17\bin\psql.exe" -U postgres -d browser_intelligence -c "create extension vector"
```

Realistically, Option 1 is less work on Windows and gives identical URLs.

</details>

### 3. Create the schema

```bash
cd backend && .\venv\Scripts\Activate.ps1   # Windows; macOS/Linux: source venv/bin/activate
python -m app.db.init_db
```

Idempotent: it runs `CREATE EXTENSION IF NOT EXISTS vector`, creates the tables, and builds the
vector and full-text indexes. It prints a `Database initialised:` block with `tables_created`,
`vector_index` (`hnsw`, `ivfflat` or `none`), `documents`, `chunks`, `embedded_chunks`, `reconciled_jobs`, `migrations_applied`, `expired_jobs`
and the effective embedding dimension — and it exits `2`
with a warning if the stored vectors' dimension disagrees with `EMBEDDING_DIMENSION`, instead of
letting you discover that at query time. Re-run it after model changes; `AUTO_INIT_SCHEMA=true`
also runs the same code on every API start.

The test suite does **not** need a manual step: `backend/tests/conftest.py` creates and resets
`browser_intelligence_test` itself, and every `integration`/`live` test _skips_ (rather than fails)
when Postgres or a key is unavailable.

### 4. Start the API

```bash
cd backend && source .venv/bin/activate
python -m uvicorn app.main:app --host 0.0.0.0 --port 8003 --reload --reload-dir app
```

> **Single worker only (U-ARCH-01).** Run exactly one uvicorn worker (the
> default) — never `--workers N`. In-flight embedding jobs are asyncio tasks
> owned by this process, the embedding provider is a process-wide singleton
> with rate-limit state, and runtime provider switches mutate in-process
> settings. Multiple workers would split jobs/throttle state across
> processes and lose track of running work on shutdown. Interrupted jobs are
> re-queued and resumed on the next start instead of being lost.

```bash
curl -s localhost:8003/api/health | python3 -m json.tool   # "status": "ok"
open http://localhost:8003/docs                             # Swagger UI
```

If that `curl` prints `Expecting value: line 1 column 1`, the API is **not** running (or something
else is listening on the port) — see
[troubleshooting](#troubleshooting).

### 5. Put something in it (optional but recommended)

```bash
bash scripts/seed_samples.sh
```

Five real pages + one pasted note go through the full pipeline (extract → chunk → embed). It prints a
JSON line per document with `document_id`, `chunk_count`, `created`/`duplicate_of`. Document count is 6
(5 URLs + 1 note); chunk and embedded counts depend on the pages' size and are reported at runtime.

Windows PowerShell equivalent (no bash needed):

```powershell
$body = @{ url = "https://en.wikipedia.org/wiki/Retrieval-augmented_generation"; tags = @("research") } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:8003/api/ingest/url -ContentType "application/json" -Body $body
```

Check it landed:

```bash
curl -s "localhost:8003/api/documents?limit=5" | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['total'], [i['title'][:40] for i in d['items']])"
```

### 6. Start the frontend

```bash
cd frontend
npm install
npm run dev
```

Open **<http://localhost:5175>**. Ask: _"What chunk overlap does the corpus describe?"_ — you should
see streamed tokens, a source rail, and `[1]`-style markers that open the exact chunk in a drawer.

No extra configuration is needed: the dev server proxies `/api` → `http://127.0.0.1:8003`
(`VITE_PROXY_TARGET` in `frontend/.env`; the committed `frontend/vite.config.js` fallback default is `:8003`, and `frontend/.env.example` ships `:8003` — the pinned value). That is why the browser bundle contains no
backend origin and CORS never comes up in local runs. If you prefer the frontend to call the API
directly (e.g. from another machine), set `VITE_API_URL=http://<host>:8003` in `frontend/.env` **and**
add your origin to `CORS_ORIGINS` in the root `.env`, then restart both servers.

### 7. One-command version

```bash
make setup      # .env + venv + pip install + npm install
make db init-db # postgres container + schema
make api        # terminal 1
make web        # terminal 2
make seed       # optional sample data
```

---

## Run it with Docker Compose

Two files, same `.env`, same Postgres volume:

| File                     | What you get                                                                                                                                                                                                | URL                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `docker-compose.yml`     | **production (default):** real build, `vite build` output served by nginx which also proxies `/api`; add `--profile dev` for the hot-reload dev services (`api-dev` + Vite `frontend`) on the same database | `http://localhost:3002` (dev profile: `:5176` + API host `:8004`) |
| `docker-compose.e2e.yml` | ephemeral testing stack (F-DEV-08): isolated project/volume/database with a real in-compose Ollama; destroyed with `down -v`                                                                                | `http://localhost:15174` (API `:18001`)                           |

### Development stack

```bash
cp .env.example .env            # compose fails with a clear message without it
docker compose --profile dev up -d --build
docker compose ps               # wait for api-dev/frontend  ->  healthy
open http://localhost:5176
```

What that starts:

| Service                 | Image / build            | Host port                                                                                             | Notes                                                                                                     |
| ----------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `postgres`              | `pgvector/pgvector:pg17` | `5436` (loopback; shared by native, dev, and prod)                                                    | volume `browser-intelligence-pgdata`; `docker/init/01-pgvector.sql` enables the extension on first create |
| `api-dev` (dev profile) | `backend/Dockerfile`     | `8004` host → `8003` container (`API_DEV_PORT`) so it can run alongside the native backend on `:8003` | `--reload`, `./backend/app` mounted, schema auto-init on boot                                             |
| `frontend`              | `frontend/Dockerfile`    | `5176` (`FRONTEND_PORT`)                                                                              | `npm run dev --host`, `./frontend/src` mounted, `/api` proxied to `http://api-dev:8003`                   |

Day-to-day:

```bash
docker compose --profile dev logs -f api-dev frontend       # streaming logs
docker compose --profile dev exec api-dev python -m pytest -q
docker compose --profile dev exec api-dev python -m app.db.init_db     # only after model changes
bash scripts/seed_samples.sh                          # host curl -> native :8003 by default (BASE=http://localhost:8003; use BASE=http://localhost:8004 for the Docker dev API)
docker compose --profile dev restart api-dev          # nudge (rarely needed: --reload is on)
docker compose --profile dev down                     # stops dev profile; data survives
docker compose --profile dev down -v                  # DELETES the indexed documents
```

Hot reload works out of the box (both source trees are mounted); you only need `up -d --build` after
changing dependencies, a Dockerfile, or the compose file. If HMR goes quiet on Docker Desktop for
macOS/Windows, `VITE_USE_POLLING=true` is already set in the image — `docker compose restart frontend`.

### Production-style stack (nginx serves the SPA)

```bash
docker compose up -d --build
open http://localhost:3002
curl -s localhost:3002/api/health | python3 -m json.tool   # same origin, proxied
docker compose logs -f web api
docker compose down
```

This is the closest thing to "deployed": `vite build` output in `/usr/share/nginx/html`, no dev
servers, `LOG_JSON=true`, `ENVIRONMENT=production`, and the API is _not_ published — only nginx
reaches it (`expose: 8003`), so `/api/...` on port 3002 is the single entry point. Point the
extension's API base at `http://localhost:3002` and it works too, because nginx proxies `/api`
with SSE-safe settings (`proxy_buffering off`, 1h read timeout).

To use the API port directly while testing (e.g. the extension against `:8003`), either temporarily
add a `ports:` entry to the `api` service or use the dev file.

### Local stack with native Ollama (GPU on Windows)

Three Docker containers + Ollama running natively on your machine:

```powershell
.\scripts\local-setup.ps1
```

That single command:

1. Checks if Ollama is installed (opens the download page if not)
2. Starts Ollama if it is not running
3. Pulls the models listed in `.env` (`OLLAMA_LLM_MODEL`, `OLLAMA_EMBEDDING_MODEL`)
4. Starts postgres + api + frontend in Docker
5. Restarts the API so it picks up the Ollama URL

What it starts:

| Service    | Where              | URL                                                                |
| ---------- | ------------------ | ------------------------------------------------------------------ |
| `postgres` | Docker             | `localhost:5436` (mapped from the container's 5432; never 0.0.0.0) |
| `api`      | Docker             | `localhost:8003`                                                   |
| `frontend` | Docker             | `localhost:5176` (the native dev server uses 5175)                 |
| `ollama`   | **Native Windows** | `localhost:11434` (full GPU access)                                |

The API container reaches Ollama via `host.docker.internal:11434` — no port publishing needed.

#### .env for local Ollama

```bash
LLM_PROVIDER=ollama
EMBEDDING_PROVIDER=ollama
OLLAMA_LLM_MODEL=llama3.1:8b
OLLAMA_EMBEDDING_MODEL=nomic-embed-text
```

Leave the `GEMINI_*` keys in place — they are ignored when the provider is `ollama`.

#### One-click re-run

After the first run, models are cached by Ollama. Re-running the script just restarts the Docker containers:

```powershell
.\scripts\local-setup.ps1
```

#### Force re-pull models

```powershell
.\scripts\local-setup.ps1 -ForcePullModels
```

#### Stop everything

```powershell
docker compose down
docker compose --profile dev down
# Ollama keeps running natively (no Docker to stop)
```

### Fully-local Ollama in Docker

The production stack (`docker-compose.yml`) does not bundle Ollama. For day-to-day
use, run Ollama natively on the host and point the API at it via `.env`:

```bash
# .env
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

```bash
docker compose up -d --build
```

For a throwaway, fully containerised run (including an Ollama service for bge-m3
embeddings), use the ephemeral E2E stack in `docker-compose.e2e.yml` — see
`end-to-end-testing.md`. The old `docker-compose.ollama*.yml` overrides were folded
into the single production file and no longer exist.

### Environment inside containers

`env_file: .env` feeds the whole file to the API container, and `environment:` then overrides the
four values that must differ inside a network: `POSTGRES_HOST=postgres`, `POSTGRES_PORT=5432`,
`DATABASE_URL=""` (empty → built from `POSTGRES_*`; a leftover `localhost` URL would otherwise win
and fail with a confusing connection error) and `AUTO_INIT_SCHEMA=true`. `scripts/check_docker.py`
asserts every key it sets is actually a field on the backend `Settings` class, so a typo cannot
silently no-op.

---

## Install the Chrome extension

No build step, no dependencies — it is loaded straight from disk.

1. Open `chrome://extensions` (also works in Edge/Brave/Arc).
2. Toggle **Developer mode** (top right).
3. **Load unpacked** → select the **`extension/`** folder (the one containing `manifest.json`).
4. Pin the "Save to Knowledge Base" icon (puzzle piece → pin).
5. Open the popup → the dot next to the title should go **green**. The factory default
   points at the Docker web origin `http://localhost:3002` (its nginx proxies `/api` to the
   backend), and a native backend is `http://localhost:8003` — set either in the gear →
   Options. If the dot is red, use **Test connection** there; the exact failure
   (unreachable / not JSON / timeout / **app locked**) is printed.
6. On any article page: click the popup → **Save this page**. The toolbar badge shows the number of
   jobs still indexing and turns green when the queue drains.

What the popup can do:

| Action                   | Endpoint                     | Notes                                                                                                        |
| ------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Save this page           | `POST /api/ingest`           | sends cleaned HTML (or text) it extracts in-page; shows which container was chosen and truncation warnings   |
| Save selection           | `POST /api/ingest/text`      | ≥ 20 chars; becomes a note tagged `selection`, linked to the page URL                                        |
| Save _N_ tabs            | `POST /api/ingest/bulk`      | every other http(s) tab in the window, capped at 50, with a confirm step                                     |
| Save by URL              | `POST /api/ingest/url`       | for pages an extension may not read (`chrome://`, the Web Store, PDFs) — the server fetches                  |
| Import a bookmark folder | `POST /api/ingest/bookmarks` | lists the browser's bookmark folders; folder names become tags, pages are fetched/embedded in the background |
| Right-click menu         | as above                     | "Save this page", "Save selection as a note", "Save linked page"                                             |

Behaviour worth knowing:

- **The popup can close.** The service worker owns the request and the polling, and unfinished job
  ids live in `chrome.storage.session`, so a save survives the popup closing _and_ a worker restart
  (`chrome.alarms` wakes it; the badge stays accurate).
- **Recent saves** stay in the popup log (last 30, local only) with live `x/y` chunk progress.
  "Clear save log" in options deletes that log only — never your documents.
- **Restricted pages** (browser internals, Web Store) cannot be injected into; the popup says so
  instead of failing silently, and "Save by URL" is the way around it.
- **Bookmark import** lists folders in the popup (browsers do not allow extension context-menu
  items on bookmark folders). Only http(s) links are sent, duplicates and never-save hosts are
  dropped, and the default collection applies. See `use-extension.md` §7.
- **Settings** (gear icon): API base URL, dashboard URL, a **default collection** every save is
  filed into ("" = unfiled), an **App lock** unlock (passphrase -> a token kept only on this
  machine, used when the backend runs with `APP_LOCK_PASSPHRASE`), capture mode, char cap, default
  tags, auto-tagging, bulk mode. Settings live in `chrome.storage.sync`, so they follow your Chrome
  profile; the full walkthrough (including troubleshooting) is `use-extension.md`.
- The extension sends _only_ URL, title, page text/HTML, byline, site name, language and your tags.
  No cookies, no form contents, and `scripts/check_extension.mjs` keeps the manifest's permissions
  honest (a declared-but-unused permission fails the check).

Verify the extension's files any time with:

```bash
node scripts/check_extension.mjs
```

---

## Install it as an app (PWA)

The frontend is a proper installable PWA (feature F-UX-16): a web app manifest
(`public/manifest.webmanifest`, standalone window, 192/512/maskable icons) and a service worker
(`public/sw.js`) that precaches the app shell. There is no build plugin — both files are plain and
hand-written.

### Installing

1. Serve a **production build** (the service worker is only registered in production builds; the dev
   server deliberately never registers it, so hot reload can't fight it):
   - Docker: `docker compose up -d --build` (or `scripts/docker-up.ps1`) → `http://localhost:3002`
   - Native: `cd frontend && npm run build && npm run preview` → the printed URL
2. In Chrome/Edge/Brave, open that URL and click the **install** icon in the address bar
   (or ⋮ → _Cast, save and share_ → _Install page as app_ / _Install Browser Intelligence_).
3. It opens in its own window like a desktop app; the OS can pin it, index it in search, etc.

`http://localhost` is a secure context for every browser, so no HTTPS is needed.

### What works while installed

| Behaviour         | Detail                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| App shell offline | Opening the installed app with no network shows the cached shell (last version you opened)             |
| Live data         | `GET /api/**` calls are **never intercepted** — the Library, retrieval and chat always hit the backend |
| Streaming         | SSE (`/api/chat/stream`) is never intercepted or buffered, so tokens still stream token-by-token       |
| Static assets     | Hash-named bundles (`/assets/index-<hash>.js`) are cache-first — a new hash is just a cache miss       |
| Navigations       | Network-first with the cached shell as the offline fallback, so new code is picked up on the next open |

### Updating the installed app

1. Re-deploy a new production build (Docker: `docker compose up -d --build`; native:
   `npm run build && npm run preview`).
2. **Open the installed PWA.** Navigations are network-first, so the new `index.html` points at the
   new hashed assets and the next open runs the new code. **No reinstall is needed.**
3. Reinstall only when the manifest itself changes (name, `start_url`, scope, icons). The worker
   file is only re-checked on navigation and its contents change only when `CACHE_VERSION` in
   `public/sw.js` is bumped — do that to force a takeover (it calls `skipWaiting()` +
   `clients.claim()`, so an already-open window switches without waiting for a reload).

If a PWA ever looks stale: DevTools → **Application** → **Service Workers** → _Update_, then reload
(or uninstall + reinstall as the last resort).

---

## Verify the install in 60 seconds

```bash
# 1. liveness + what the DB and providers think they are (add /api/providers for the
#    full provider matrix: reachability, installed Ollama models, re-index state)
curl -s localhost:8003/api/health | python3 -m json.tool

# 2. one round trip: search (no LLM tokens spent)
curl -s localhost:8003/api/search -H 'content-type: application/json' \
  -d '{"query":"chunk overlap","top_k":3,"hybrid":true}' | python3 -c "import json,sys;d=json.load(sys.stdin);print(d['strategy'],d['count'],[h['title'][:34] for h in d['hits']])"

# 3. grounded answer, streamed (Ctrl-C to stop)
curl -Ns localhost:8003/api/chat/stream -H 'content-type: application/json' \
  -d '{"message":"What overlap size does the corpus recommend?","include_sources":true}'

# 4. the dashboard
open http://localhost:5176      # compose dev; prod build: http://localhost:3002
```

Expected: `"status":"ok"` with `checks.database.ok=true` and an embedding dimension of `1024`;
`hybrid 3 [...]`; SSE frames named `status`, `sources`, `meta`, `token`, `done`; a chat answer whose
`[1]` markers open the source chunk in the drawer.

---

## Running with no API keys

The backend degrades to two offline providers so the whole pipeline stays testable:

```ini
# .env
GOOGLE_API_KEY=
EMBEDDING_PROVIDER=local      # deterministic hashed vectors
LLM_PROVIDER=offline           # extractive answers assembled from retrieved chunks
```

```bash
cd backend && source .venv/bin/activate
python -m app.db.init_db && python -m uvicorn app.main:app --port 8003
```

Everything works — ingestion, chunking, hybrid search, citations, streaming, conversations, the
dashboard, the extension — but "search" is a hashed bag-of-features and answers are quotations rather
than synthesis. When you later add a real key, **re-index** so the vectors match the new provider:

```bash
curl -s localhost:8003/api/documents -G --data-urlencode "limit=200" |
  python3 -c "import json,sys;[print(i['id']) for i in json.load(sys.stdin)['items']]" |
  xargs -I{} curl -s -X POST localhost:8003/api/documents/{}/reindex
```

(In the UI it is **Library → header checkbox to select all → Re-index**; the table can also re-index
a single page from its row menu. Progress shows inline on each row.)

---

## Providers: Gemini and local, chosen independently

The chat model and the embedding model are **two settings, not one**. Chat resolves to
`gemini` / `nvidia` / `openai` (hosted), `ollama` (a local daemon) or `offline` (keyless);
embeddings resolve to `gemini` / `ollama` / `local` (hashed vectors). The interesting
deployments are the crossed ones:

| Chat (`LLM_PROVIDER`) | Embeddings (`EMBEDDING_PROVIDER`) | Why you would run this                                                                                                                                        | Needs                                   |
| --------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `gemini`              | `gemini`                          | Best quality per dollar; the default. Pages leave the machine.                                                                                                | `GOOGLE_API_KEY`                        |
| `ollama`              | `ollama`                          | **Fully local.** No key, no egress, no quota, works on a plane.                                                                                               | `ollama serve` + two `ollama pull`s     |
| `ollama`              | `gemini`                          | Your question text and the answer never leave the box, while the _index_ uses the strongest free embedder. The usual "private answers, good retrieval" setup. | key + `ollama pull nomic-embed-text`    |
| `gemini`              | `ollama`                          | Indexed locally and for free (embedding a 10k-page archive costs nothing), while Gemini writes the answers.                                                   | `ollama pull nomic-embed-text`          |
| `offline`             | `local`                           | Nothing to install at all: hashed vectors + extractive answers. What CI and the no-key demo run on.                                                           | nothing                                 |
| `offline`             | `ollama`                          | Real semantic search with zero generation cost — retrieval quality without any model talking back.                                                            | `ollama pull bge-m3`                    |
| `nvidia`              | `ollama`                          | **This repo's `.env.example` default.** NVIDIA-hosted chat writes the answers while Ollama embeds locally.                                                    | `NVIDIA_API_KEY` + `ollama pull bge-m3` |
| `openai`              | `ollama`                          | Hosted OpenAI chat with a local index (keyless embed remains available).                                                                                      | `OPENAI_API_KEY` + `ollama pull bge-m3` |

All combinations share one code path: retrieval, chunking, hybrid fusion, reranking, citations,
streaming and persistence are identical whichever pair is active.

### Why this is the right shape here

**Two knobs, not one "provider".** Embeddings are a _storage_ decision and chat is a
_per-request_ one. A change to the chat model costs nothing to your index; a change to
the embedder means re-embedding every document. Fusing them into a single
`PROVIDER=ollama` would either make you re-index to try a different answering model, or
(for the other choice) quietly accept stale vectors — both are the failure this design
removes. Cross-combinations are also what real budgets look like: embedding is a
one-off cost per page, generation is per question, so the cheapest high-quality
configuration is usually the asymmetric one.

**`auto` stays, but never picks Ollama.** Empty settings mean auto-resolution in the
order gemini → nvidia → openai → offline (the first arm that has a key; no key anywhere
falls through to the keyless arm). Local models are opt-in on purpose: silently starting to
talk to whatever listens on port 11434 would make a machine's answers depend on
whether some other app happens to be running — the opposite of reproducible.

**Provider-agnostic orchestration, one factory.** Chains are built as
`prompt | chat | parser` over LangChain's `BaseChatModel`, and retrieval is built on a
five-method `EmbeddingProvider` protocol. So adding an arm touches exactly three places
— a factory branch, a healthcheck branch, a settings block — and no chain, prompt,
router or React component. That is the measurable argument for this structure: this
whole feature is three new backend modules (a provider helper, a request schema, a router) plus
factory branches in the files that already existed: no chain, prompt, retrieval step or React
component needed to know a second provider exists.

**LangChain integrations instead of hand-written HTTP, and no plugin registry.**
`langchain-ollama`/`langchain-google-genai` already own the parts that are tedious and
version-sensitive: NDJSON stream parsing, chat-vs-completion message mapping, options
plumbing, tool-calling shapes. A DIY client per provider would re-implement those (and
get streaming subtly wrong behind a proxy); a heavier abstraction layer (LiteLLM, an
internal provider-registry with dynamic discovery) buys multi-provider breadth nobody
asked for and adds a version pin that can break the whole app. What the integrations do
_not_ give us is what we wrote ourselves: process-wide throttling, Retry-After-aware
backoff, dimension validation, query caching, batch slicing, per-model task prefixes
and vector-space provenance.

**Ollama as the local server, not in-process inference.** `llama-cpp-python` or
`sentence-transformers` in the API process would put multi-gigabyte weights inside every
uvicorn worker, reload with `--reload`, and die with the container; GPU discovery,
quantisation and model download become your job. Ollama keeps that in a separate daemon
with its own CLI (`ollama pull`, `ollama list`), which is also why the health endpoint
can ask it what is installed. vLLM is a fine server for the same URL shape — point
`OLLAMA_BASE_URL` at an OpenAI-compatible server only if it also speaks `/api/chat` and
`/api/embed`; otherwise prefer the Gemini or offline arm for generation. `local`
(hashed) embeddings remain as the dependency-free floor so tests and CI never need a GPU.

**Local-model traps are handled in code, not in a wiki.** Three settings exist because
Ollama's defaults are tuned for chat, not retrieval:

- `OLLAMA_NUM_CTX` — the server default is small (documented as 2048 tokens, 4096 in
  recent builds) and it truncates by dropping the _oldest_ prompt tokens, which in a RAG
  request means the beginning of your retrieved context. Nothing errors; the answer just
  ignores sources it never saw. We send the window per request, which is also the only
  level that beats both the server's `OLLAMA_CONTEXT_LENGTH` and a model's Modelfile
  `PARAMETER num_ctx`, so it cannot be undone by whatever the daemon was configured with.
- `num_predict`, filled from `LLM_MAX_TOKENS` — without an output limit a reasoning model
  can spend the entire window thinking and return nothing.
- `OLLAMA_KEEP_ALIVE` — a cold multi-GB load costs 10–30 s and looks exactly like a hang,
  so the model is kept resident after the first question. The `/api/health` probe deliberately
  does **not** trigger a cold load (it reports the model as installed-but-idle) so a first
  visit never shows a false "degraded". `nomic-embed-text` also gets its
  `search_document:` / `search_query:` prefixes only when the model name says so — adding
  them to a model trained without them measurably hurts recall.

**Re-indexing is data, not config.** Every ingest job records the vector space that
produced it (`ollama:nomic-embed-text@768d#pfx`), so `GET /api/providers` can say
"4 of 5 documents predate this embedder" instead of guessing from the current
environment. Same dimension, different geometry is the one failure mode a vector store
cannot detect on its own.

### Run it fully local (native)

```bash
# 1. the daemon (https://ollama.com/download installs the CLI too)
ollama serve                       # another terminal; listens on 127.0.0.1:11434
ollama pull llama3.2:1b            # chat — the small model this copy runs; llama3.1:8b is the stronger option
ollama pull bge-m3                 # vectors — 1024-d (matches EMBEDDING_DIMENSION below)
curl -s localhost:11434/api/tags | python3 -m json.tool   # both should be listed

# 2. tell the backend to use it — .env at the repo root
#    (these are exactly the values the current working copy runs)
cat >> .env <<'INI'
LLM_PROVIDER=ollama
EMBEDDING_PROVIDER=ollama
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_LLM_MODEL=llama3.2:1b
OLLAMA_EMBEDDING_MODEL=bge-m3
EMBEDDING_DIMENSION=1024
OLLAMA_EMBEDDING_DIMENSIONS=1024
ENABLE_RERANKING=true
RERANKER_MODEL_PATH=reranker_models/ms-marco-MiniLM-L12-v2
INI

# 3. restart the API (Ctrl-C the uvicorn process), then confirm both arms
#    `make api` does the restart; `make check VENV=...` re-runs every gate
cd backend && source .venv/bin/activate
python -m uvicorn app.main:app --port 8003 --reload &
curl -s localhost:8003/api/providers | python3 -m json.tool
curl -s localhost:8003/api/health | python3 -c "import json,sys; print(json.load(sys.stdin)['checks'])"
```

`/api/providers` answers with `reachable`, the daemon version, the installed model list
and whether your configured names are in it — so "I typed the wrong model" is visible in
one command instead of inferred from bad answers.

Already have an index built with Gemini or `local` vectors? Re-embed it once:

```bash
curl -s "localhost:8003/api/documents?limit=200" |
  python3 -c "import json,sys;[print(i['id']) for i in json.load(sys.stdin)['items']]" |
  xargs -I{} curl -s -X POST localhost:8003/api/documents/{}/reindex
curl -s localhost:8003/api/providers | python3 -c "import json,sys; print(json.load(sys.stdin)['corpus'])"  # stale: 0
```

### Run it fully local (Docker)

The single production file (`docker-compose.yml`) has no bundled Ollama. Run Ollama
natively on the host and point the API at it from inside the containers:

```bash
# .env
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

```bash
docker compose up -d --build   # re-reads .env
```

The API then talks to your host daemon over `host.docker.internal`. For a fully
containerised, throwaway stack (including an Ollama service for bge-m3 embeddings),
use the ephemeral E2E stack in `docker-compose.e2e.yml`; inside that network the API
uses `OLLAMA_BASE_URL=http://ollama:11434` automatically. See `end-to-end-testing.md`.

First answer after a cold start is slow (model load). That is `OLLAMA_KEEP_ALIVE`, not a
bug: raise it (`30m` default) or send a throwaway question after `up`.

### Switch providers without restarting

`POST /api/providers` mutates the running process — handy for trying `ollama` before you
commit to it — and never edits `.env`, so a restart re-reads the file. The Settings page
renders this as the **Model providers** card (two selectors, per-arm status, installed
models as one-click chips, and the re-index banner).

```bash
# Switch only generation to local, keep hosted vectors (rejected if Ollama is down):
curl -s -X POST "localhost:8003/api/providers?require_ready=true" \
  -H 'content-type: application/json' \
  -d '{"llm_provider":"ollama","ollama":{"llm_model":"llama3.1:8b"}}' | python3 -m json.tool

# Back to the keyless pair:
curl -s -X POST localhost:8003/api/providers -H 'content-type: application/json' \
  -d '{"llm_provider":"offline","embedding_provider":"local"}'
```

`require_ready=true` probes first and answers `409` with the daemon's model list plus the
exact `ollama pull` command — use it when a broken arm is worse than the current one.
Without it the change applies and the response carries `warnings`, which is what you
want when the sequence is "click first, start the daemon second". Anything outside the
validated allow-list is a `422` from the same field validators that run at startup, so the
UI and `.env` cannot drift into different meanings of the same setting.

### Choosing an embedding model locally

| Model                           | Output width           | Notes                                                                                                                                                                                                                                   |
| ------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bge-m3`                        | 1024                   | **What this copy runs.** Multilingual (strong on Arabic/Urdu/Chinese), no prefix ceremony, and the corpus was indexed at `EMBEDDING_DIMENSION=1024`.                                                                                    |
| `nomic-embed-text`              | 768                    | The low-friction default: it equals `EMBEDDING_DIMENSION=1024`, so no schema change, and it is one of the smaller downloads (a few hundred MB). Wants its `search_document:` / `search_query:` prefixes, which this app applies for it. |
| `snowflake-arctic-embed-m-v2.0` | 768 (MRL: 256/512/768) | Also fits the column as-is; truncate with `OLLAMA_EMBEDDING_DIMENSIONS` when index size matters more than a little recall.                                                                                                              |
| `mxbai-embed-large`             | 1024                   | Strong, but it does NOT match the 768-dim column: set `EMBEDDING_DIMENSION=1024` _before_ the first index, or ask for 768 via `OLLAMA_EMBEDDING_DIMENSIONS`.                                                                            |
| `all-minilm`                    | 384                    | Tiny and fast. Fine for a laptop demo or CI; weaker on long chunks. Same column caveat — it needs `EMBEDDING_DIMENSION=384`.                                                                                                            |

The numbers are the models' own output widths; `GET /api/providers` shows what the
_active_ arm will produce, and the first embed of any import validates it against the
column, so a wrong choice is caught immediately rather than at query time.

The stored column is `vector(EMBEDDING_DIMENSION)`, so the model's output width must
agree with it — either natively or through `OLLAMA_EMBEDDING_DIMENSIONS`. The app checks
the _first_ vector and refuses with all three ways out rather than letting pgvector raise
`vector size mismatch` in the middle of a bulk import.

Changing `EMBEDDING_DIMENSION` for an existing database is a deliberate three-step
operation, not a restart: set the value, `UPDATE document_chunks SET embedding = NULL`,
`ALTER TABLE document_chunks ALTER COLUMN embedding TYPE vector(<new>)`, then re-index.
`backend/app/db/init_db.py` prints exactly this when it detects the mismatch at startup.

---

## Tests and quality gates

```bash
make check          # everything below, one command
```

Individually:

```bash
# backend: unit + integration + live-provider tests
cd backend && source .venv/bin/activate
python -m pytest -q                      # 28 test files; full output shows the live pass/skip count
# live provider tests - they SKIP unless the arm they exercise is the one selected,
# so nothing runs by accident and nothing is billed without you asking:
EMBEDDING_PROVIDER=gemini python -m pytest -m live -q -s   # 4 tests, needs GOOGLE_API_KEY
EMBEDDING_PROVIDER=ollama LLM_PROVIDER=ollama \
  python -m pytest -m live -q -s                           # 7 tests, needs `ollama serve` + models
python -m ruff check app tests && python -m ruff format --check app tests

# frontend: static guards + component/hook tests + production build
cd frontend
npm run lint                             # eslint, 0 problems
npm run check:api                        # frontend client calls vs backend routes (live counts printed)
npm run test                             # vitest: 45 files, 268 tests (last full run; run it for the live count)
npm run test:coverage                    # v8 coverage report
npm run build                            # vite build (rolldown), ~1.7s

# extension + docker plumbing, no browser/daemon needed
node scripts/check_extension.mjs         # manifest, imports, message contract, permissions
python3 scripts/check_docker.py          # COPY paths, mounts, env keys, nginx SSE/SPA rules
python3 scripts/check_env_template.py    # every .env.example / compose key is a real Settings field
```

`check_env_template.py` exists because settings load with `extra="ignore"`: a stale or
misspelt key in a template is not an error, it is a setting that silently does nothing. Both
checkers also validate every compose file the repo ships (production, e2e, mock).

What the tests actually pin down (rather than "coverage for its own sake"):

| Area             | Notable cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Backend pipeline | HTML cleaning and main-content extraction, chunk overlap/size invariants, dedupe-by-hash, duplicate detection, SSRF guard, `MAX_CHUNKS_PER_DOCUMENT`, token-budget packing, citation normalisation (drops `[7]` when 5 sources exist), job status transitions, partial-failure (`partial`) reporting                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Retrieval        | hybrid fusion (RRF) ordering, `min_similarity` floor, tag `@>` containment filtering, re-index not deadlocking on its own row lock, `SET LOCAL` (not session) for `hnsw.ef_search`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| LLM layer        | malformed-JSON / fenced-JSON parsing, retry/backoff on 429, `thinking_config` passthrough, empty-completion handling, embedding batch sizing (≤100 per call)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Provider matrix  | all 9 `LLM_PROVIDER` × `EMBEDDING_PROVIDER` resolutions (incl. both crossed pairs), unknown names rejected at config load, `ChatOllama` receiving `num_ctx`/`num_predict`/`keep_alive` on the wire and `stream:false` for non-streaming calls, embedding batch slicing with input-order preserved, nomic prefixes only for nomic, dimension mismatch refused with the three ways out, 500-then-success retry, unreachable daemon → the two commands that fix it, healthchecks for ok / model-not-pulled / daemon-down, `POST /api/providers` probe-then-apply (warnings vs `409`), re-index detection from the recorded vector space. The Ollama provider arm is exercised without network via an in-process fake daemon |

(`scripts/fake_ollama.py`); 28 tests live in `backend/tests/test_providers_matrix.py`,
of which ~11 exercise the fake daemon. `langchain-ollama` itself is under test, not a mock of it |
| Chat service | conversation auto-persistence, `POST /api/conversations/{id}/chat/stream` frame sequence, abort → partial answer persisted with `status="error"`, export markdown |
| Frontend | SSE parser (split frames, `[DONE]`, unknown events, heartbeats), `ApiError` normalisation incl. 422 field lists, override diffing (only deltas are sent), `useChatStream` state machine against a real `ReadableStream` (cache commits, id adoption, Stop keeps partials, Retry re-asks), ChatMessage citation markers → drawer, JobProgress normalising both payload shapes, LibraryPage filters/selection/bulk-delete/empty-states, the extension's in-page extraction heuristic (prose wins over nav; nav-only → "nothing to save") |

The `11 skipped` are the `-m live` suites (4 Gemini + 7 Ollama): each one checks that its arm
is both selected _and_ reachable and skips otherwise, so a plain `pytest` is always offline and
free. `pytest -m integration` needs `browser_intelligence_test`; `tests/conftest.py` creates that
database and the `vector` extension when a PostgreSQL is reachable, and skips those tests when it
is not — a fresh clone with no database still gets a green run.

---

## Configuration reference

Nothing here is required at startup; `GOOGLE_API_KEY` is required only when a gemini arm
is selected. Defined once in `backend/app/core/config.py`
(pydantic-settings, `extra="ignore"`, root `.env`), mirrored by `.env.example` with comments.

```ini
# Providers
GOOGLE_API_KEY=                       # chat + embeddings
GEMINI_LLM_MODEL=gemini-3.5-flash-lite
GEMINI_FAST_MODEL=gemini-3.5-flash-lite      # query rewrite, conversation titles
EMBEDDING_MODEL=gemini-embedding-001
EMBEDDING_DIMENSION=768
EMBEDDING_PROVIDER=ollama               # gemini | ollama (empty = auto)
LLM_PROVIDER=nvidia                     # gemini | nvidia | openai | ollama | offline (empty = auto)

# Local models (read only by an arm set to ollama) - rationale in the provider section
OLLAMA_BASE_URL=http://127.0.0.1:11434   OLLAMA_EMBEDDING_BASE_URL=   # 2nd daemon for vectors
OLLAMA_LLM_MODEL=llama3.1:8b  OLLAMA_FAST_MODEL=  OLLAMA_EMBEDDING_MODEL=nomic-embed-text
OLLAMA_NUM_CTX=16384   OLLAMA_KEEP_ALIVE=30m   OLLAMA_TIMEOUT_SECONDS=300
OLLAMA_EMBEDDING_PREFIXES=auto   OLLAMA_EMBEDDING_DIMENSIONS=   # auto|none; truncation size

# Database (DATABASE_URL wins if set)
POSTGRES_HOST=127.0.0.1  POSTGRES_PORT=5436  POSTGRES_DB=browser_intelligence
POSTGRES_USER=postgres   POSTGRES_PASSWORD=postgres
AUTO_INIT_SCHEMA=true

# Chunking — changing these needs a re-index
CHUNK_SIZE_WORDS=400  CHUNK_OVERLAP_WORDS=80  CHUNK_MAX_CHARS=12000  CHUNK_MIN_WORDS=25

# Retrieval — the UI can override all of these per conversation
TOP_K_RESULTS=6  RETRIEVAL_CANDIDATE_K=25  RRF_K=60  MIN_SIMILARITY=0.2
MAX_CHUNKS_PER_DOCUMENT=2  CONTEXT_TOKEN_BUDGET=12000
ENABLE_HYBRID_SEARCH=true  ENABLE_RERANKING=true  ENABLE_QUERY_REWRITE=true

# Generation
LLM_TEMPERATURE=0.2  LLM_MAX_TOKENS=2048  LLM_TOP_P=0.95
LLM_TIMEOUT_SECONDS=120  LLM_MAX_RETRIES=2
# LLM_THINKING_BUDGET=0        # gemini-2.5-flash accepts 0 (faster, less reasoning)
# FAST_THINKING_BUDGET=0       # flash-lite models REJECT 0 - leave commented

# Embedding throughput (be nice to the free tier)
EMBEDDING_BATCH_SIZE=32  EMBEDDING_MAX_RETRIES=4  EMBEDDING_MIN_DELAY_SECONDS=10
EMBEDDING_MAX_CONCURRENCY=1

# Ingestion
MAX_HTML_CHARS=2000000  URL_FETCH_TIMEOUT_SECONDS=25  URL_FETCH_MAX_BYTES=8000000
ALLOW_PRIVATE_URLS=false        # true => /api/ingest/url may fetch localhost (SSRF guard off)

# Server
BACKEND_HOST=127.0.0.1  BACKEND_PORT=8003  FRONTEND_PORT=5176   # FRONTEND_PORT is read by Compose/Vite, not the backend (native Vite: VITE_PORT=5175)
ENVIRONMENT=development  LOG_LEVEL=INFO  LOG_JSON=false  ENABLE_API_DOCS=true
CORS_ORIGINS=http://localhost:5175,http://localhost:4173,http://localhost:3002
CORS_ALLOW_CHROME_EXTENSIONS=true    # allows chrome-extension:// origins (the extension itself needs none)
SSE_HEARTBEAT_SECONDS=15              # keep-alive comments so proxies do not cut idle streams

# Frontend (read by Vite from frontend/.env; empty = same-origin + dev proxy)
VITE_API_URL=
VITE_PROXY_TARGET=http://127.0.0.1:8003
```

`GET /api/config` returns the live values (secrets masked) under `llm`, `embeddings`, `chunking`,
`retrieval`, `limits` and `features` — the frontend reads it at startup, which is why the override
sliders in the UI are bounded by what your server actually allows instead of hardcoded numbers.

---

## HTTP API

OpenAPI: <http://localhost:8003/openapi.json> · Swagger: </docs> (only when `ENABLE_API_DOCS=true`).
`npm run check:api` diffs every path the frontend calls against these routes, so the table below
cannot rot quietly.

| Method & path                                                                                                             | Purpose                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health` · `/health/ready` · `/health/live`                                                                      | component status (db, embeddings, llm) / readiness gate / no-dependency liveness                                                                                |
| `GET /api/config`                                                                                                         | server defaults + limits + feature flags for the UI (incl. the `providers` block)                                                                               |
| `GET /api/providers`                                                                                                      | both arms: provider, model, Ollama reachability + installed models, and which vector space the corpus was written in (`?probe=true` adds one live call per arm) |
| `POST /api/providers`                                                                                                     | switch arms at runtime (validated, never writes `.env`); `?require_ready=true` turns an unreachable daemon or a missing model into `409`                        |
| `GET /api/stats`                                                                                                          | corpus, chunk/embedding counts, jobs by status                                                                                                                  |
| `POST /api/ingest`                                                                                                        | save a page (extension payload: `url`, `title`, `html_content` \| `text`, `tags`, `metadata`, optional `collection_id`, `source`)                               |
| `POST /api/ingest/url` · `/api/ingest/text`                                                                               | server-side fetch / pasted note                                                                                                                                 |
| `POST /api/ingest/file`                                                                                                   | upload a file (.txt/.md/.html/.csv/.json/.log/.pdf)                                                                                                             |
| `POST /api/ingest/bookmarks`                                                                                              | Netscape bookmark export (.html): folders become tags, every page fetched in the background, optional `collection_id`                                           |
| `POST /api/ingest/bulk`                                                                                                   | up to 50 items, `fetch: false` uses the inline HTML                                                                                                             |
| `GET /api/ingest/jobs` · `GET /api/ingest/status/{job_id}` · `GET /api/ingest/jobs/stream`                                | queue + per-job progress (`progress.percent`, `eta_seconds`) + SSE progress stream                                                                              |
| `GET /api/documents`                                                                                                      | list with `q`, `status`, `tags`, `sort`, `limit/offset`; each row carries a flat `job`                                                                          |
| `GET /api/documents/stats/summary`                                                                                        | counts by status, totals for the header                                                                                                                         |
| `GET\|PATCH\|DELETE /api/documents/{id}`                                                                                  | detail (incl. `extraction_stats`) / edit title+tags / delete                                                                                                    |
| `GET /api/documents/{id}/preview`                                                                                         | chunks with `heading_path`, token estimate, embedding flag                                                                                                      |
| `POST /api/documents/{id}/reindex`                                                                                        | re-chunk the stored text and re-embed                                                                                                                           |
| `POST /api/documents/delete`                                                                                              | bulk delete; returns `{deleted, count, failed}`                                                                                                                 |
| `POST /api/search` · `GET /api/search`                                                                                    | hybrid retrieval with per-stage timings and `matched_by`                                                                                                        |
| `POST /api/chat`                                                                                                          | one-shot grounded answer                                                                                                                                        |
| `POST /api/chat/stream`                                                                                                   | SSE: `status`, `sources`, `meta`, `token`, `normalized`, `error`, `done`                                                                                        |
| `GET /api/chat/stream`                                                                                                    | the same stream via `EventSource` (query-string args)                                                                                                           |
| `POST /api/chat/preview`                                                                                                  | retrieval only — no tokens spent; used by the "what would I get" panel                                                                                          |
| `POST\|GET /api/conversations`                                                                                            | create / list (`archived` filter)                                                                                                                               |
| `GET\|PATCH\|DELETE /api/conversations/{id}`                                                                              | detail (incl. saved `retrieval_overrides`) / rename+archive / delete                                                                                            |
| `GET /api/conversations/{id}/messages`                                                                                    | transcript with sources per message                                                                                                                             |
| `POST /api/conversations/{id}/messages` · `DELETE .../{message_id}`                                                       | append / delete one message                                                                                                                                     |
| `DELETE /api/conversations/{id}/messages`                                                                                 | clear the thread, keep the conversation                                                                                                                         |
| `POST /api/conversations/{id}/title`                                                                                      | LLM-generated title                                                                                                                                             |
| `POST /api/conversations/{id}/chat` · `/chat/stream`                                                                      | ask within a thread                                                                                                                                             |
| `GET /api/conversations/{id}/export`                                                                                      | markdown download of the whole thread                                                                                                                           |
| `POST /api/conversations/{id}/messages/{message_id}/feedback`                                                             | good-answer / bad-answer / wrong-citation rating (F-UX-08)                                                                                                      |
| `GET /api/conversations/{id}/messages/{message_id}/suggestions`                                                           | follow-up questions for an answer (F-UX-09)                                                                                                                     |
| `GET /api/conversations/{id}/messages/{message_id}/export`                                                                | markdown for one message                                                                                                                                        |
| `POST /api/auth/unlock`                                                                                                   | exchange the app-lock passphrase for a token (empty token when no lock is set)                                                                                  |
| `GET /api/version` · `GET /api/metrics` · `GET /api/security/env-check`                                                   | build version / Prometheus metrics / env-check findings for the Status page                                                                                     |
| `GET /api/activity`                                                                                                       | recent events feed (saves, deletions, jobs)                                                                                                                     |
| `GET\|POST\|PATCH\|DELETE /api/collections*` · `/api/saved-views*`                                                        | folders (+ rename/recolour) and saved Library filters                                                                                                           |
| `GET\|POST\|DELETE /api/never-save*` · `POST /api/never-save/check`                                                       | do-not-save host rules + a test against them                                                                                                                    |
| `POST /api/documents/{id}/collections/{collection_id}` · `DELETE …`                                                       | add a document to / remove it from a collection (copy vs move)                                                                                                  |
| `POST /api/documents/{id}/move-collection` · `/move-collection` · `/copy-collection`                                      | move one (or bulk) into a collection; bulk copy adds membership without removing others                                                                         |
| `POST /api/documents/restore` · `/delete-all`                                                                             | un-delete selected / every document                                                                                                                             |
| `GET /api/documents/export` · `POST /api/documents/export/encrypted` · `POST /api/documents/import` · `/import/encrypted` | plaintext or AES-256-GCM encrypted corpus export/import                                                                                                         |
| `POST /api/documents/reindex`                                                                                             | re-embed the whole corpus (bulk counterpart of `/{id}/reindex`)                                                                                                 |
| `POST /api/chat/transcribe`                                                                                               | speech-to-text for the composer mic (Groq Whisper)                                                                                                              |
| `GET\|POST\|PATCH\|DELETE /api/webhooks*` · `POST /api/webhooks/{id}/test`                                                | outgoing webhooks (`document.saved`, `embedding.completed`, `embedding.failed`, `document.deleted`)                                                             |
| `GET /api/sample` · `POST /api/sample/load` · `/remove`                                                                   | bundled sample documents for a first-run demo                                                                                                                   |
| `GET /api/providers/models`                                                                                               | the model catalogue for the UI pickers (probe optional)                                                                                                         |
| `GET /api/docs/{name}`                                                                                                    | serve a documentation page (the Docs view)                                                                                                                      |

Errors are JSON with a `detail` (string, or FastAPI's list for validation); the client turns
`detail[]` into `error.fields` so forms can highlight the offending input. Ingestion answers as soon
as the rows are queued and hands back a `poll_url`, so a 2 MB page never holds an HTTP request open;
chat is the exception and streams until the answer is done.

---

## How it works

**Ingestion** (`POST /api/ingest`) → `readability-lxml` main-content extraction with a
BeautifulSoup/lxml fallback → normalisation (boilerplate removal, heading hierarchy kept, code
blocks preserved) → `LangChain` `RecursiveCharacterTextSplitter` with a structure-aware pass
(headings first, then paragraphs, then sentences; `CHUNK_SIZE_WORDS`/`CHUNK_OVERLAP_WORDS`, hard
`CHUNK_MAX_CHARS`) → dedupe by content hash → embed in provider-sized batches with tenacity backoff
→ rows in `chunks` with `heading_path`, `block_type`, token estimate. Every step is a `job` row the
UI polls, so the dashboard shows `embedded 18/50 · ~6s left` rather than a spinner.

**Retrieval** → optional query rewrite (fast model; also handles short follow-ups) → _vector_
similarity via HNSW **and** _keyword_ via the stored `tsvector` + `websearch_to_tsquery` →
**Reciprocal Rank Fusion** (`RRF_K`) → per-document cap (`MAX_CHUNKS_PER_DOCUMENT`, so one long article cannot eat the
context) → `min_similarity` floor → optional cross-encoder rerank → token-budget packing (`CONTEXT_TOKEN_BUDGET`)
with `[n]` markers assigned in the order the model sees them. `strategy`, per-stage `timing_ms` and
`matched_by` come back in the response, and the UI's debug panel renders them verbatim — that
visibility is the point of the "quality is most important" brief.

**Generation** → `ChatGoogleGenerativeAI` with a system prompt that _requires_ a `[n]` marker after
every claim and forbids inventing one. A post-processing normaliser drops out-of-range markers and
marks the answer `grounded: false` if nothing is left, so a hallucinated citation cannot survive.
Streaming emits `token` frames plus a final `normalized` frame whose text is exactly what was
persisted — the client renders that instead of its own concatenation, so "what I saw" == "what is in
history". If the client disconnects (Stop), the backend notices, stops paying for tokens, and persists
the partial answer with `status="error"`; the frontend keeps the partial text and its sources.

**Frontend state model** — the split that keeps it comprehensible:

- _react-query owns server data._ One cache key namespace (`src/lib/queryClient.js`), per-resource
  `staleTime`, and a retry policy that retries network errors and 5xx but never a 404/422.
- _zustand owns UI state_ (`src/store/`): overrides, drawer/selection, ingest dialog, sidebar,
  library filters, scope.
- Overrides are stored as a **sparse diff against `GET /api/config`**; nothing is sent until you
  deviate, and the Settings page shows a plain-language summary ("top_k 12, hybrid off"). A
  conversation persists its own diff, so reopening `/c/:id` restores your knobs.
- The dashboard is the only place that reads `/api/stats`; the library header uses the cheaper
  `/api/documents/stats/summary`. Both were written to the real schemas after reading
  `backend/app/schemas/`, and `npm run check:api` fails the build if a route the client calls does
  not exist server-side.

**Storage** (`backend/app/models/`): `documents` (unique `normalized_url`, title, site, author,
language, source, `ingestion_status`, word/char/chunk counts, `reading_minutes`, JSONB `metadata` with
`tags`, extraction stats), `document_chunks` (`vector(EMBEDDING_DIMENSION)` embedding, `heading_path`, `block_type`,
token/char counts, and a **`GENERATED ALWAYS AS ... STORED` tsvector** over
`heading_path || content`), `ingestion_jobs` (progress, error details, the `options` snapshot that lets
a reindex reproduce the original chunking), `conversations` (title, status/archived,
`retrieval_overrides`), `messages` (role, content, sources JSONB, `retrieval_meta`, model, latency).
Indexes, all built by `init_db`: HNSW `vector_cosine_ops` on the embedding (ivfflat fallback if the
extension lacks it), GIN on `search_vector`, `(document_id, chunk_index)` unique,
`(ingestion_status, created_at DESC)` for the queue view, and `(conversation_id, created_at)` for
transcripts. Tag filtering uses JSONB `@>` containment, which is exact-match AND-ed — `?tags=a,b`
means "has both".

---

## Backups

**The database volume _is_ the product value.** Documents, chunks, vectors, conversations and
messages all live in Postgres; losing it means re-saving and re-embedding every page. Dump it
regularly — `backups/` is the default destination and it is git-ignored on purpose.

```powershell
# Windows — dump the running container, keep the newest 7 (adjust with -Keep)
.\scripts\backup.ps1
```

```bash
# macOS / Linux
./scripts/backup.sh                    # optional args: container database user keep
```

Output is a timestamped custom-format dump, e.g.
`backups/browser-intelligence-20261202-015216.dump`, verified non-empty before the script keeps it
and pruned to the retention count.

**Restoring** takes a fresh _pre-restore_ dump first (so a bad restore is itself recoverable), then
replaces the live tables:

```powershell
.\scripts\restore.ps1 -File backups\browser-intelligence-20261202-015216.dump
.\scripts\restore.ps1 -File <dump> -Yes          # skip the interactive confirmation
```

```bash
./scripts/restore.sh backups/browser-intelligence-20261202-015216.dump
RESTORE=yes ./scripts/restore.sh <dump>         # non-interactive
```

Notes that matter when you actually need it:

- Both scripts run `pg_dump` / `pg_restore` **inside the container**, so the tool versions always
  match the server and no credentials live in a script. A native `pg_dump -p 5436 -Fc ...` from the
  host works too if you have the client tools installed.
- A restore verifies itself by counting rows afterwards and prints the rollback command if the
  database does not read back cleanly. `pg_restore` exiting non-zero with a healthy count means only
  harmless "error while dropping" warnings for objects that did not exist.
- The backend's connection pool recovers on its own after a restore (verified live); restart it only
  if it starts reporting connection errors.
- Whole-corpus **export/import** (documents + vectors + conversations as one file) is a separate
  roadmap item — `U-DATA-04`. These scripts cover take-and-restore of the database itself.

---

## Troubleshooting

| Symptom                                                                                                            | Cause                                                                                                        | Fix                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Popup/Settings show **"Cannot reach the API on this origin"** or a 502 with _"Dev proxy cannot reach the backend"_ | backend not running, or `VITE_PROXY_TARGET` pointing at a dead port                                          | `curl -s localhost:8003/api/health/live`; start `make api` / `docker compose up -d api`                                                                                            |
| `curl: ... Expecting value: line 1 column 1`                                                                       | you hit the _frontend_ port (it returns HTML) or the server is down                                          | use `:8003` for the API; in the prod stack use `:3002/api/...`                                                                                                                     |
| Browser console: **CORS** error                                                                                    | `VITE_API_URL` is set to an absolute origin not listed in `CORS_ORIGINS`                                     | leave `VITE_API_URL` empty (proxy mode), or add `http://localhost:5175` to `CORS_ORIGINS` and restart uvicorn                                                                      |
| `type "vector" does not exist`                                                                                     | pgvector missing from that database                                                                          | `CREATE EXTENSION vector` (or `python -m app.db.init_db`); confirm you are not pointed at a plain `postgres:17` image                                                              |
| `could not connect to server ... localhost:5432` while inside a container                                          | `localhost` inside a container is the container                                                              | use `POSTGRES_HOST=postgres` (the compose files already override this for you)                                                                                                     |
| Health says `checks.embeddings.ok=false: 429`                                                                      | Gemini free-tier rate limit during a big ingest                                                              | raise `EMBEDDING_MIN_DELAY_SECONDS`, lower `EMBEDDING_BATCH_SIZE`/`EMBEDDING_MAX_CONCURRENCY`; the re-embed job is retry-safe (already-embedded chunks are skipped)                |
| Answers cite `[4]` but only 3 sources are shown                                                                    | working as intended: the normaliser drops out-of-range markers, and `grounded` reflects what survived        | check the `normalized` frame/debug panel; loosen `MIN_SIMILARITY` or raise `TOP_K_RESULTS`                                                                                         |
| `Cannot reach Ollama at http://127.0.0.1:11434`                                                                    | daemon not running, or on another host/port; inside a container `localhost` is the container itself          | `ollama serve`; for a Dockerized API set `OLLAMA_BASE_URL=http://host.docker.internal:11434` in `.env` and `docker compose up -d`; confirm with `curl localhost:11434/api/version` |
| health says `model 'x' is not installed`, or the switch returns `409`                                              | name differs from `ollama list`, or it was pulled by a different daemon/user                                 | `ollama pull <name>`; `GET /api/providers` lists what the _configured_ daemon reports, and the Settings card turns those into one-click chips                                      |
| Answers ignore half of the retrieved sources                                                                       | Ollama's 2048-token `num_ctx` dropped the oldest prompt tokens — reads like a model problem, is a config one | keep `OLLAMA_NUM_CTX` above `CONTEXT_TOKEN_BUDGET` (the 16384 default is)                                                                                                          |
| First question after start takes 10-30 s, later ones are fast                                                      | model cold load                                                                                              | raise `OLLAMA_KEEP_ALIVE` (`30m` by default) or send a throwaway question after `up`                                                                                               |
| `vector size mismatch`, or "Embedding dimension mismatch" during ingest                                            | the model's output width ≠ `EMBEDDING_DIMENSION`                                                             | use a model of that width, set `OLLAMA_EMBEDDING_DIMENSIONS`, or change the dimension + resize the column + re-index (the error lists all three)                                   |
| Retrieval quietly got worse after a provider switch, but nothing failed                                            | old documents still hold vectors from the previous model                                                     | `GET /api/providers` → `corpus.stale`, then re-index those documents (the Settings card shows the count)                                                                           |
| Retrieval feels bad after changing `CHUNK_*`                                                                       | chunks were built with the old settings                                                                      | re-index (Library → select all → Re-index, or `POST /api/documents/{id}/reindex`) — stored _text_ is reused, the page is never re-fetched                                          |
| Extension dot stays red, but `curl` to the API works                                                               | wrong base URL in options, or the API only listens on `127.0.0.1` while Chrome runs elsewhere                | options → API base URL; `BACKEND_HOST=0.0.0.0`; Test connection prints the exact error                                                                                             |
| "This page cannot be read by an extension"                                                                         | browser/store pages, PDFs                                                                                    | use the popup's **Save by URL** field (server-side fetch), or set `ALLOW_PRIVATE_URLS=true` for internal tools                                                                     |
| A save sits at _queued_                                                                                            | job never got picked up (worker restart, or DB `lock_timeout`)                                               | badge/`docker compose logs api`; `GET /api/ingest/status/{job_id}` shows `error_message`; the popup's Refresh re-adopts it                                                         |
| HMR does nothing in Docker on macOS/Windows                                                                        | inotify events lost across the virtiofs mount                                                                | already handled by `VITE_USE_POLLING=true`; if you removed it, `docker compose restart frontend`                                                                                   |
| `port is already allocated` / `Address already in use`                                                             | something else on 8003/5175/5432                                                                             | `BACKEND_PORT=8010 docker compose up`, or `lsof -nPaiTCP:8003 \| head` (Windows: `netstat -ano \| findstr :8003`)                                                                  |
| `docker compose up` says `no such file or directory: .env`                                                         | you skipped the copy                                                                                         | `cp .env.example .env`                                                                                                                                                             |
| Empty dashboard after `down -v`                                                                                    | that flag deletes the volume — the data is gone, by design                                                   | re-run `bash scripts/seed_samples.sh`; use plain `down` to keep data                                                                                                               |
| Frontend build too large / slow first load                                                                         | dev-only tooling got built in                                                                                | `npm run build` output is chunked (`react`, `ui`, `markdown`, app) — check `npm run build` output; `sourcemap:true` is intentional                                                 |

Structured logs: `LOG_JSON=true` (set in the prod compose file) emits one JSON object per line with
`request_id`, duration, and provider latency, which makes a slow chat turn traceable to the stage
that caused it.

---

## Project layout

```
.
├── backend/
│   ├── app/
│   │   ├── main.py                  FastAPI app, middleware, router mount (/api), CORS, logging
│   │   ├── api/routers/             health, providers, ingest, documents, search, chat, conversations
│   │   ├── api/deps.py, serializers.py
│   │   ├── core/                    config.py (the single Settings class: root .env,
│   │   │                             extra="ignore"), exceptions.py, logging.py,
│   │   │                             middleware.py (request id, timing), retry.py
│   │   ├── db/                      database.py (engine, session, per-connection tuning),
│   │   │                             init_db.py (extension, tables, HNSW/GIN indexes, orphan-job repair)
│   │   ├── models/                  documents, chunks, jobs, conversations, messages
│   │   ├── schemas/                 Pydantic request/response models (the frontend mirrors these)
│   │   ├── services/cleaning/       readability + bs4 pipeline, normalisation
│   │   ├── services/chunking/       LangChain splitters, structure-aware pass
│   │   ├── services/providers/      llm.py (gemini / ollama / offline chat) + ollama.py (probe,
│   │   │                             keep_alive conversion, dependency reporting, descriptions)
│   │   ├── services/embedding/      gemini / ollama / local-hash providers, batching, retries
│   │   ├── services/retrieval/      vector, keyword, RRF fusion, rerank, budget packing
│   │   ├── services/rag/            prompt, generation, citation normalisation, streaming
│   │   ├── services/ingestion/      the job pipeline and progress accounting
│   │   ├── services/{documents,conversations}.py
│   │   └── utils/                   text.py (normalisation, sentence split), url.py (canonicalise + SSRF guard)
│   ├── tests/                       conftest (self-provisioning test DB) + test_pipeline_units,
│   │                                test_retrieval_and_llm, test_api_integration, test_text_utils,
│   │                                test_providers_matrix.py (+ fake_ollama.py: a real HTTP daemon
│   │                                speaking Ollama's protocol), test_live_gemini +
│   │                                test_live_ollama (both `-m live`: real providers, auto-skip)
│   ├── Dockerfile                   python:3.12-slim, non-root, deps cached in their own layer
│   ├── requirements.txt              pinned, incl. pytest + ruff
│   └── pyproject.toml                pytest + ruff configuration
├── frontend/
│   ├── index.html, vite.config.js   dev proxy /api → VITE_PROXY_TARGET; manualChunks; vitest config
│   ├── eslint.config.js             flat config: @eslint/js + react-hooks + react-refresh
│   ├── package.json                 scripts: dev/build/preview/test/lint/check:api/verify
│   ├── .env / .env.example          VITE_API_URL (empty = proxy mode), VITE_PROXY_TARGET
│   ├── public/                      logo.svg + favicon/apple-touch/PWA icon PNGs + manifest.webmanifest + sw.js (offline app shell; the same mark as the sidebar and extension icons)
│   ├── scripts/check_api_paths.mjs  every client path must exist on the server
│   └── src/
│       ├── main.jsx, App.jsx         providers, routes, resizable app shell (panels, drawer, dialog), hotkeys
│       ├── index.css                 Tailwind v4 entry + theme tokens (light/dark)
│       ├── lib/                      api.js (typed JSDoc + ApiError), sse.js, format.js,
│       │                             overrides.js, queryClient.js, theme.js
│       ├── store/                    settingsStore (persisted), uiStore (drawer/ingest/library/scope)
│       ├── hooks/                    queries.js (every server read), useChatStream, useDebounced,
│       │                             useTheme, useMediaQuery (breakpoint switches for the panel shell)
│       ├── components/ui/            Button, Surfaces, Forms, Overlays (Radix primitives), Logo (the product mark)
│       ├── components/common/        Markdown (rehype-sanitize + highlight + citation markers), ErrorBoundary, HealthBadge
│       ├── components/chat/          ChatWindow, ChatMessage, Composer, SourceList, RetrievalPanel,
│       │                             LoadingIndicator, ConversationsRail (chat's own history panel)
│       ├── components/documents/     DocumentTable, DocumentPreviewDrawer, IngestDialog, JobProgress
│       ├── components/layout/        Sidebar (navigation only), Header
│       ├── components/settings/      OverrideControls (shared by the panel and the page)
│       ├── pages/                    HomePage (product home), ChatPage, LibraryPage, SearchPage,
│       │                             DashboardPage, SettingsPage
│       ├── test/                     setup.js (jsdom shims), utils.jsx (renderWithProviders, fixtures)
│       └── **/__tests__/             vitest suites (45 test files, 268 tests at last full run)
├── extension/                       MV3, dependency-free
│   ├── manifest.json                storage/tabs/scripting/contextMenus/alarms; http/https hosts
│   ├── background/service-worker.js API client, job tracking, badge, context menus, message router
│   ├── popup/                       page card, tags, save/selection/bulk/url, recent saves with progress
│   ├── options/                     settings form + system/light/dark theme + connection test
│   ├── shared/                      extract.js (in-page heuristic), api.js, defaults.js, bookmarks.js
│   └── icons/                       16/32/48/128 PNG (the same mark as the web app)
├── docker/
│   ├── nginx.conf                   SPA fallback + SSE-safe /api proxy (resolver + 1h timeouts)
│   └── init/01-pgvector.sql         CREATE EXTENSION on first volume creation
├── docker-compose.yml               production: postgres + api + web(nginx :3002, single origin); --profile dev adds api-dev + frontend(vite :5176)
├── docker-compose.e2e.yml           ephemeral testing: isolated project/volume/db + in-compose Ollama (real inference, mock data only)
├── scripts/
│   ├── seed_samples.sh              real pages through the full pipeline
│   ├── dev_provision.sh             Debian/Ubuntu native postgres+pgvector+venv (idempotent)
│   ├── check_extension.mjs          manifest/import/message/permission guard
│   ├── check_docker.py              compose + Dockerfile + nginx guard (no daemon needed)
│   ├── check_env_template.py        .env.example / compose keys must be real Settings fields
│   ├── fake_ollama.py               run the test daemon standalone to smoke-test the local arm
│   └── web_search.py                optional search-provider helper
├── .env.example                     every setting, commented; copy to .env
├── Makefile                         setup/db/init-db/api/web/seed/test/lint/check/docker-*
└── README.md                        this file
```

Backend: 63 app modules + 28 test files. Frontend: 45 test files (268 tests at last full run).
Extension: 8 JS modules (extract, api, defaults, bookmarks, service-worker, popup, options). Every file carries a header comment explaining _why_ it exists, not just what it does.

---

## Deviations from the original spec

Deliberate, and worth stating so nobody "fixes" them back:

1. **No TypeScript.** You asked for React + JavaScript; the spec's `src/types/index.ts` is replaced
   by `@typedef`/`@param` JSDoc in `src/lib/api.js` (editor-checked, zero build cost).
2. **React 19 + Tailwind v4 + Vite 8** (rolldown) instead of React 18 / Tailwind 3 / Vite 5 —
   current stable, and Tailwind v4's `@theme` removes the JS config file.
3. **`langchain` only; no LangGraph** (explicitly out), and **Groq is speech-to-text only** — the
   spec's separate "LLM provider" and "embedding provider" settings are honoured as _two_
   switches instead (`LLM_PROVIDER`, `EMBEDDING_PROVIDER`), each resolving independently, so
   a deployment can mix hosted and local on either half. See
   [Providers: Gemini and local, chosen independently](#providers-gemini-and-local-chosen-independently).
   (Groq is not gone: it transcribes the chat microphone via `/api/chat/transcribe` —
   `TRANSCRIBE_PROVIDER=groq`.)
4. **One root `.env`** instead of `backend/.env.example` + `frontend/.env.example` — the settings
   class reads the repo root, compose reads the same file, and `scripts/check_docker.py` plus
   `scripts/check_env_template.py` verify every key in the compose files and the template against
   the real `Settings` fields (so a renamed setting cannot survive a commit).
5. **Extension extraction is injected on demand** (`chrome.scripting.executeScript`) rather than a
   permanently installed content script: it works on tabs opened before installation, has no
   always-on page listener, and needs one file to test. `frontend/src/__tests__/extension.test.js`
   imports that exact file and pins the behaviour.
6. **The extension calls an absolute base URL from its own options**, because it has no dev proxy to
   inherit. Everything in the _browser app_ stays same-origin.
7. `GET /api/stats/suggestions` and a message-feedback endpoint are **not** implemented: they were
   in the draft API sketch but no route exists, so the UI has no dead controls for them — and the
   path guard fails if anyone adds one.

---

## Privacy & security notes

- Indexed content lives in your Postgres volume. Nothing is sent anywhere except the Gemini API for
  embeddings/generation, and only for the text you saved.
- `ALLOW_PRIVATE_URLS=false` keeps `POST /api/ingest/url` from being pointed at internal hosts
  (SSRF); flip it only deliberately, e.g. for a wiki on your laptop.
- API keys never enter the frontend bundle: `GET /api/config` masks them
  (`***set***`/`***unset***`), and images never `COPY` `.env`.
- Markdown rendering is sanitised (`rehype-sanitize`) _and_ citation markers are rendered as real
  buttons, so page content cannot inject markup into an answer.
- The extension's permissions are the minimum that works (see the check script), and it reads only the
  active tab or the tabs you explicitly bulk-save.

---

## License

Released under the [MIT License](LICENSE) — see [LICENSE](LICENSE) for the full text.

Contributing guidelines are in [CONTRIBUTING.md](CONTRIBUTING.md), the code of conduct in
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), security reporting in [SECURITY.md](SECURITY.md),
and release notes in [CHANGELOG.md](CHANGELOG.md).
