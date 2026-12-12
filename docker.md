# Docker guide - run, develop, test, and stop Browser Intelligence RAG

This is the complete Docker playbook for the repository. It is written to match
what the files actually do today (version `1.0.0`):

- **`docker-compose.yml`** - the single production file, plus an opt-in `dev`
  profile for hot reload. There is no separate `.prod` / `.local` file any more.
- **`docker-compose.e2e.yml`** - a throwaway stack for end-to-end tests.
- **`docker-compose.mock.yml`** - a disposable clone of production for manual UI
  testing with a copy of real data.

Every built image is version-tagged (`browser-intelligence-api:1.0.0`,
`browser-intelligence-web:1.0.0`, ...), never bare `:latest`. The database image
is `pgvector/pgvector:pg17` (PostgreSQL 17 + pgvector 0.8.x) in every stack.

> **Windows / PowerShell notes**
> - Commands below are PowerShell. `cp` works (alias for `Copy-Item`).
> - Use **`curl.exe`** for HTTP checks - PowerShell's `curl` is an alias for
>   `Invoke-WebRequest` and does not accept Unix flags like `-fsS`.
> - Every command assumes the **repository root** as the current directory.

---

## 0. Prerequisites

1. **Docker Desktop** installed and running (WSL2 backend on Windows). Verify:

   ```powershell
   docker version
   docker compose version
   ```

2. **Create `.env`** at the repo root (only once):

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```

   At minimum set `GOOGLE_API_KEY`. The file is git-ignored and is never baked
   into an image (it is injected at run time via `env_file:`).

   - Real providers: keep `LLM_PROVIDER=gemini` / `EMBEDDING_PROVIDER=ollama`
     (or `gemini`) and provide the matching key.
   - No keys at all: leave the provider lines empty for "auto" - the app falls
     back to offline extractive answers + hashed embeddings.

3. **Optional: local Ollama** on the host (for `ollama` models). The production
   stack does not bundle Ollama; a containerised API reaches a native daemon via
   `OLLAMA_BASE_URL=http://host.docker.internal:11434` (see section 10).

---

## 1. What each file starts

| File / profile | Project name | Services | Host ports (loopback) | Volumes |
| --- | --- | --- | --- | --- |
| `docker-compose.yml` (default) | `browser-intelligence-rag` | `postgres`, `api`, `web` | `3002` (web), `5436` (postgres) | `browser-intelligence-pgdata` |
| `docker-compose.yml --profile dev` | `browser-intelligence-rag` | adds `api-dev`, `frontend` | `8003` (api-dev), `5176` (frontend) | same |
| `docker-compose.e2e.yml` | `bi-e2e` | `postgres`, `ollama`, `api`, `web` | `18001` (api), `15174` (web) | `bi-e2e-pgdata`, `bi-e2e-ollama` |
| `docker-compose.mock.yml` | `bi-mock` | `postgres`, `ollama`, `api`, `web` | `8002` (api), `5175` (web), `15432` (pg) | `bi-mock-pgdata`, `bi-mock-ollama` |

In production the published ports are `127.0.0.1:3002` (web) and `127.0.0.1:5436` (postgres). The API (`:8003` inside the container)
and Postgres are internal to the compose network - nginx in the `web` container
proxies `/api` (and `/docs`, `/openapi.json`) to the API. One origin, no CORS.

---

## 2. Production - the built app behind nginx

This is the normal way to use the product: a compiled SPA served by nginx, one
port, no dev servers, no bind mounts.

### Start it on an automatically-free port (recommended)

Docker fails when a published host port is busy. Do not fight it and do not kill
anything - use the runner. It probes **Windows**, increments by 1 from the base
port until one is free (reusing the port if this stack is already running), then
starts compose and prints/opens the URL:

```powershell
.\scripts\docker-up.ps1              # production stack
.\scripts\docker-up.ps1 -Mode dev    # hot-reload dev stack
.\scripts\docker-up.ps1 -Mode mock   # disposable clone stack
```

If `3002` is free it uses `3002`; if busy it tries `3003`, then `3004`, ... until
free. The chosen port is printed, shown in Docker Desktop, and available via
`docker compose port web 3002`.

### Or run compose yourself (the port must already be free)

```powershell
# 1. Validate the compose file without starting anything
docker compose config --quiet

# 2. Build images (first run is slow) and start in the background
docker compose up -d --build

# 3. Confirm everything is healthy
docker compose ps

# 4. Open the app
Start-Process http://localhost:3002
```

What you should see:

- **App:** <http://localhost:3002>
- **Health:** <http://localhost:3002/api/health> and `/api/health/ready`
- **API docs:** <http://localhost:3002/docs>

Verify from the shell:

```powershell
curl.exe -s http://localhost:3002/api/health
curl.exe -s http://localhost:3002/api/health/ready
```

Watch it run / debug:

```powershell
docker compose logs -f            # all services
docker compose logs -f web        # nginx / SPA
docker compose logs -f api        # FastAPI
docker compose logs --tail=200 api
```

Run in the foreground instead of background (Ctrl+C stops it):

```powershell
docker compose up --build
```

Change the published port (do not kill whatever owns 3002 - just pick another):

```powershell
$env:WEB_PORT = "3001"
docker compose up -d
```

(or set `WEB_PORT=3001` in `.env`). The `.\scripts\docker-up.ps1` runner does
this automatically - prefer it.

Rebuild after a code change:

```powershell
docker compose up -d --build       # rebuild changed services, recreate
docker compose build api           # build one service only
docker compose build --no-cache web
```

Stop it (see section 5 for the full stop/clean matrix):

```powershell
docker compose stop        # containers stopped, still present
docker compose down        # containers removed; DATA VOLUME KEPT
```

---

## 3. Development - hot reload (opt-in `dev` profile)

The `dev` profile adds a reloading API and a Vite dev server on top of the same
database.

```powershell
# Start ONLY the dev trio (postgres + api-dev + vite) - recommended
docker compose --profile dev up -d --build postgres api-dev frontend

# Or start everything (production web/api too) in one go
# docker compose --profile dev up -d --build
```

Open:

- **Frontend (Vite, HMR):** <http://localhost:5176>
- **API directly:** <http://localhost:8003/docs>
- **Health:** <http://localhost:8003/api/health>

Edit `frontend/src/**` and the browser hot-reloads; edit `backend/app/**` and
`api-dev` restarts. (Polling is enabled in the container so HMR works on
Windows/macOS bind mounts.)

```powershell
docker compose logs -f frontend
docker compose logs -f api-dev
docker compose ps

# Stop the dev stack
docker compose --profile dev down
```

If `8003` or `5176` is already taken (for example a natively running backend),
change the host port instead of killing the process:

```powershell
$env:BACKEND_PORT  = "8011"
$env:FRONTEND_PORT = "5184"
docker compose --profile dev up -d postgres api-dev frontend
```

> The `dev` profile publishes the API on `127.0.0.1:8003` and Vite on
> `127.0.0.1:5176`; Postgres is published on `127.0.0.1:5436` (use `docker compose exec` if
> you need `psql`).

---

## 4. Testing

### 4.1 Fast host-side checks (no container required)

These run on the host and are what CI-style gates use:

```powershell
# Backend unit/integration tests (integration/live suites skip without DB/key)
Push-Location backend
.\venv\Scripts\python.exe -m pytest -q
Pop-Location

# Frontend lint, API-contract check, vitest, production build
Push-Location frontend
npm run lint
npm run check:api
npm test
npm run build
Pop-Location

# Static plumbing guards (compose, env template, extension)
python scripts/check_docker.py
python scripts/check_env_template.py
node scripts/check_extension.mjs
```

### 4.2 Full end-to-end in an ephemeral Docker stack (recommended)

One-time prerequisites (installs the E2E extras + a Playwright Chromium into
your host venv):

```powershell
backend\venv\Scripts\python.exe -m pip install -r backend/requirements-e2e.txt
backend\venv\Scripts\python.exe -m playwright install chromium
```

Run it:

```powershell
# Standard run: headless browser, 25 seeded documents, real embeddings + real chat
backend\venv\Scripts\python.exe scripts\e2e.py

# Watch a visible Chromium window click through the flows
backend\venv\Scripts\python.exe scripts\e2e.py --headed --seed 6

# Leave the stack running afterwards so you can poke at it
backend\venv\Scripts\python.exe scripts\e2e.py --keep-alive

# API-only (no browser flows)
backend\venv\Scripts\python.exe scripts\e2e.py --skip-browser
```

| Flag | Meaning | Default |
| --- | --- | --- |
| `--seed N` | Documents to seed | `25` |
| `--headed` | Visible Chromium instead of headless | off |
| `--keep-alive` | Do not tear the stack down afterwards | off |
| `--skip-browser` | API-only run, no Playwright flows | off |

What it guarantees:

- Isolated project `bi-e2e`, database `browser_intelligence_e2e`, volumes
  `bi-e2e-pgdata` + `bi-e2e-ollama`. Production data is never named.
- Real inference: embeddings by the in-compose Ollama (`bge-m3`), chat by your
  real `.env` key/model (there is intentionally no local chat LLM).
- Report written to `e2e-report/report.json` (+ failure screenshots).
- It **always** tears down in a `finally` block, even on failure.
- Runtime ~3-6 minutes (first run longer: image build + model download).

The manual, step-by-step reproduction of the same stack lives in
**`end-to-end-testing.md`**.

### 4.3 Manual ephemeral stack (learn / debug)

Raw commands if you want to drive the E2E stack yourself:

```powershell
# 1. Start the isolated stack
docker compose -p bi-e2e -f docker-compose.e2e.yml up -d --build

# 2. Pull the embedding model once per fresh volume (only bge-m3, no chat LLM)
docker compose -p bi-e2e -f docker-compose.e2e.yml exec ollama ollama pull bge-m3

# 3. Wait for health, then seed sample data through the real API
curl.exe -s http://localhost:18001/api/health/ready
curl.exe -X POST http://localhost:18001/api/sample/load

# 4. Use it in your own browser
Start-Process http://localhost:15174

# 5. Destroy it completely (volumes + model weights deleted, images cached)
docker compose -p bi-e2e -f docker-compose.e2e.yml down -v
```

Override ports if `18001` / `15174` are busy:

```powershell
$env:E2E_API_PORT = "18011"
$env:E2E_WEB_PORT = "15184"
docker compose -p bi-e2e -f docker-compose.e2e.yml up -d
```

### 4.4 Mock clone instance (manual UI testing on a copy of real data)

A disposable copy of production - useful for reproducing a bug against real data
without risking the real corpus.

```powershell
# 1. Start the mock stack (own project, volume, DB, ports 8002/5175/15432)
docker compose -p bi-mock -f docker-compose.mock.yml up -d --build

# 2. Pull bge-m3 into the mock Ollama (same model as prod, so cloned vectors stay valid)
docker compose -p bi-mock -f docker-compose.mock.yml exec ollama ollama pull bge-m3

# 3. Clone production data into it (custom pg_dump preserves vectors, no re-embed)
docker exec bi-postgres pg_dump -U postgres -d browser_intelligence -Fc -f /tmp/prod.dump
docker cp bi-postgres:/tmp/prod.dump .\.kilo-temp\prod-clone.dump
docker cp .\.kilo-temp\prod-clone.dump bi-mock-postgres:/tmp/prod.dump
docker exec bi-mock-postgres pg_restore -U postgres -d browser_intelligence_mock --clean --if-exists /tmp/prod.dump
docker compose -p bi-mock -f docker-compose.mock.yml restart api

# 4. Open the clone
Start-Process http://localhost:5175

# 5. Tear down and delete the dump (it contains your real data - never commit it)
docker compose -p bi-mock -f docker-compose.mock.yml down -v
Remove-Item .\.kilo-temp\prod-clone.dump -ErrorAction SilentlyContinue
```

Rule of use: break things **here**, then apply verified fixes to production code
(identical images) and restart production normally.

---

## 5. Stop, restart, and clean up

Understand the difference - especially the last row.

| Command | Stops containers | Removes containers | Removes network | Removes volumes (DATA) |
| --- | --- | --- | --- | --- |
| `docker compose stop` | yes | no | no | no |
| `docker compose start` | starts stopped containers | - | - | - |
| `docker compose restart` | restarts | no | no | no |
| `docker compose down` | yes | yes | yes | **no (data safe)** |
| `docker compose down -v` | yes | yes | yes | **YES - DELETES DATA** |
| `docker compose down --rmi local` | yes | yes | yes | no (removes built images) |

> **DANGER:** `docker compose down -v` deletes the
> `browser-intelligence-pgdata` volume and with it your entire corpus. Only ever
> use `-v` on the **e2e** or **mock** stacks (their data is throwaway). On the
> production stack, use `docker compose down` (no `-v`).

Common operations:

```powershell
docker compose ps                  # running services + health
docker compose ps -a               # include stopped
docker compose logs -f --tail=100  # follow logs
docker compose restart api         # restart one service (keeps config)
docker compose stop                # stop all, keep containers
docker compose down                # stop + remove containers, keep data

# Apply a changed .env: restart does NOT re-read env_file - recreate instead
docker compose up -d --force-recreate api
```

Dev profile and isolated stacks use the same verbs, with their profile/file:

```powershell
docker compose --profile dev down
docker compose -p bi-e2e -f docker-compose.e2e.yml down -v
docker compose -p bi-mock -f docker-compose.mock.yml down -v
```

---

## 6. Data, backup, and restore

The production database lives in the named volume
**`browser-intelligence-pgdata`** (container `bi-postgres`). It is not published
to the host by design.

Back up to a file on the host:

```powershell
docker exec bi-postgres pg_dump -U postgres -d browser_intelligence -Fc -f /tmp/backup.dump
docker cp bi-postgres:/tmp/backup.dump .\backup.dump
```

Restore into the running database:

```powershell
docker cp .\backup.dump bi-postgres:/tmp/backup.dump
docker exec bi-postgres pg_restore -U postgres -d browser_intelligence --clean --if-exists /tmp/backup.dump
docker compose restart api
```

Open an interactive `psql`:

```powershell
docker exec -it bi-postgres psql -U postgres -d browser_intelligence
```

The **mock** stack is the exception: it publishes Postgres on
`127.0.0.1:15432` for convenience.

---

## 7. Logs, shells, and image inventory

```powershell
docker compose logs -f                 # follow everything
docker compose logs -f api web         # selected services
docker compose exec api sh             # shell inside the API container
docker compose exec web sh             # shell inside nginx
docker compose exec postgres psql -U postgres -d browser_intelligence

docker compose images                  # images used by this project
docker images | Select-String "browser-intelligence"
docker compose build api               # rebuild one image
docker compose build --pull            # refresh base images, then build
```

Images built by this repo (all `1.0.0`):

- `browser-intelligence-api:1.0.0` (production API)
- `browser-intelligence-api-dev:1.0.0` (dev API, same Dockerfile, bind-mounted source)
- `browser-intelligence-web:1.0.0` (nginx + built SPA)
- `browser-intelligence-frontend:1.0.0` (Vite dev server)
- pulled: `pgvector/pgvector:pg17`, `ollama/ollama:0.35.0` (e2e/mock only)

---

## 8. Ports and conflicts

All published ports bind **loopback only** (`127.0.0.1`), so nothing is exposed
to your LAN.

Base ports (the runner may bump them by +1 until free):

| Purpose | Base port | Override |
| --- | --- | --- |
| Production web (app + `/api` + `/docs`) | `3002` | `WEB_PORT` |
| Dev API | `8003` | `BACKEND_PORT` |
| Dev frontend (Vite) | `5176` | `FRONTEND_PORT` |
| E2E API / web | `18001` / `15174` | `E2E_API_PORT` / `E2E_WEB_PORT` |
| Mock API / web / pg | `8002` / `5175` / `15432` | `MOCK_API_PORT` / `MOCK_WEB_PORT` / `MOCK_PG_PORT` |

### What the port syntaxes mean

| Compose `ports:` | Meaning | Use it for |
| --- | --- | --- |
| `"127.0.0.1:3002:3002"` | fixed port on **loopback** (this machine only) | default; the repo's style |
| `"3002:3002"` or `"0.0.0.0:3002:3002"` | fixed port on **all interfaces** - reachable from your LAN | avoid unless you really want LAN access |
| `"127.0.0.1::3002"` | **random** free loopback port Docker chooses | "never collide", but not sequential |
| `"127.0.0.1:3002-3012:3002"` | Docker picks a free port **inside the range** | "never collide", range-bounded |

`127.0.0.1::3002` and a range never collide, but they are **not sequential** -
Docker may pick `3047` even when `3002` is free. If you need "start at 3002, then
3001, then 3002 ... until free", use the runner below.

### Sequential next-free port (what this repo uses)

`scripts/docker-up.ps1` implements exactly the rule "if `3002` is busy use
`3001`, then `3002`, ... `3011`":

- It probes the **Windows host** by actually binding the candidate loopback port,
  which catches both a real listener and Windows-reserved WSL/Hyper-V ranges.
- It increments by 1 until a port is free, and **reuses** the port if this stack
  is already running (so re-runs do not drift to a new port).
- It passes the result through `WEB_PORT` / `BACKEND_PORT` / `FRONTEND_PORT` /
  `MOCK_*`, then prints and opens the URL.

That is why a bare `docker compose up` can still fail on a busy port while the
runner does not. Prefer the runner - and **never kill another process** to free a
port.

The E2E runner (`scripts/e2e.py`) already finds free ports (18001/15174 onward)
on its own; no wrapper needed there.

---

## 9. How the images are built

| Dockerfile | Image | What it does |
| --- | --- | --- |
| `backend/Dockerfile` | `browser-intelligence-api:1.0.0` | Python 3.12 slim, non-root, `uvicorn` bound `0.0.0.0:$BACKEND_PORT (compose sets 8003)` inside the container. Never copies `.env`. |
| `frontend/Dockerfile` | `browser-intelligence-frontend:1.0.0` | Node 20 Alpine running `npm run dev` (Vite HMR); `node_modules` stays in the image. |
| `frontend/Dockerfile.prod` | `browser-intelligence-web:1.0.0` | Multi-stage: Node builds the SPA, then nginx 1.27 Alpine serves `dist/` on `:3002` and reverse-proxies `/api` (SSE-safe, streaming). |

Build context is the **repository root** for all three (so `scripts/` and
`docker/` are available). Production nginx is the single origin; the SPA talks to
relative `/api` paths, so no `VITE_API_URL` is baked in.

---

## 10. Ollama (local models)

The production stack does not bundle Ollama. To use a **native** host daemon from
the containerised API, set in `.env`:

```dotenv
OLLAMA_BASE_URL=http://host.docker.internal:11434
```

then apply it:

```powershell
docker compose up -d --force-recreate api
```

The **e2e** and **mock** stacks carry their own `ollama` service (reachable as
`http://ollama:11434` inside the network) and only install `bge-m3` for
embeddings - there is no local chat LLM in those stacks; chat uses your real API
key/model from `.env`.

---

## 11. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Bind for 0.0.0.0:3002 failed: port is already allocated` | something else owns the port | use `.\scripts\docker-up.ps1` (auto +1 until free), or set `WEB_PORT` - never kill |
| `web` is `unhealthy` | API not ready yet / crashed | `docker compose logs api`; wait for `/api/health/ready` |
| Browser shows API errors on `:3002` | you hit the API port directly | in prod use `http://localhost:3002/api/...` (nginx proxies it) |
| `.env` changes seem ignored | `restart` reuses the old container env | `docker compose up -d --force-recreate <service>` |
| `Cannot reach Ollama at http://127.0.0.1:11434` | no host daemon, or wrong URL in a container | run `ollama serve`; set `OLLAMA_BASE_URL=http://host.docker.internal:11434` |
| Container name already in use | another stack (old project) owns `bi-postgres` etc. | identify it with `docker compose ps -a` / `docker ps`; ask before stopping anything |
| Data missing after cleanup | you ran `down -v` on production | restore from your `pg_dump` backup (section 6) |
| E2E ports clash | `18001`/`15174` busy | the runner auto-increments; for manual runs set `E2E_API_PORT`/`E2E_WEB_PORT` |

---

## 12. Command cheat sheet

```powershell
# Setup
Copy-Item .env.example .env              # once; then set GOOGLE_API_KEY

# Production (auto free port: 3002, then 3003, 3004, ...)
.\scripts\docker-up.ps1
docker compose ps
docker compose logs -f api
docker compose down                      # keep data

# Development (auto free ports; opens the Vite URL)
.\scripts\docker-up.ps1 -Mode dev
docker compose --profile dev down

# Tests - fast (host)
Push-Location backend; .\venv\Scripts\python.exe -m pytest -q; Pop-Location
Push-Location frontend; npm test; Pop-Location
python scripts/check_docker.py
python scripts/check_env_template.py
node scripts/check_extension.mjs

# Tests - full E2E (ephemeral Docker, auto-teardown)
backend\venv\Scripts\python.exe scripts\e2e.py --headed --seed 6

# Manual E2E stack
docker compose -p bi-e2e -f docker-compose.e2e.yml up -d --build
docker compose -p bi-e2e -f docker-compose.e2e.yml exec ollama ollama pull bge-m3
Start-Process http://localhost:15174
docker compose -p bi-e2e -f docker-compose.e2e.yml down -v

# Mock clone (real-data copy; auto free ports)
.\scripts\docker-up.ps1 -Mode mock
docker compose -p bi-mock -f docker-compose.mock.yml down -v

# Backup / restore (production)
docker exec bi-postgres pg_dump -U postgres -d browser_intelligence -Fc -f /tmp/backup.dump
docker cp bi-postgres:/tmp/backup.dump .\backup.dump
```

---

See also: `README.md` (full feature/setup reference),
`end-to-end-testing.md` (automated + manual E2E walkthrough),
`STARTUP.md` (non-Docker local startup), and `future.md` / `tracker.md`
(roadmap + change log).
