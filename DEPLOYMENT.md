# Deployment guide — Browser Intelligence RAG (local-only)

Two ways to run it. Both are loopback-only by design (`127.0.0.1`); there is
no supported public-internet deployment (see `SECURITY.md`).

## Option A — Native (Ollama + backend venv + Vite)

Requirements: Python 3.11+, Node 20+, PostgreSQL 17 with pgvector (or via
Docker below), Ollama with the models pulled.

```bash
# 1. Database (Docker just for Postgres is the easiest path)
docker compose up -d postgres        # pgvector/pgvector:pg17, published on loopback 127.0.0.1:5436

# 2. Backend
cp .env.example .env                 # set POSTGRES_PASSWORD + provider choices
cd backend && python -m venv venv && .\venv\Scripts\Activate.ps1   # Windows; macOS/Linux: source venv/bin/activate
pip install -r requirements.txt
ollama pull llama3.2:1b && ollama pull bge-m3
python -m uvicorn app.main:app --host 127.0.0.1 --port 8003   # single worker only (this repo's .env pin)

# 3. Frontend (separate terminal)
cd frontend && npm install && npm run dev    # http://localhost:5175
```

The architecture is fixed at **BGE-M3 @ 1024 dimensions**
(`EMBEDDING_DIMENSION=1024`); see `MODELS.md` for which models fit each slot.

## Option B — Docker Compose (dev)

```bash
docker compose up -d        # production shape (no profile): Postgres + API + web
# Web http://localhost:3002 · Postgres 127.0.0.1:5436 (API internal only)
# Dev profile (`--profile dev`): API http://localhost:8003 · Frontend http://localhost:5176
```

Production-shaped stack: `docker-compose.yml` (the default file; built frontend served by
nginx on `:3002`, `/api` proxied; `--profile dev` adds the hot-reload services). Both compose
files (`docker-compose.yml`, `docker-compose.e2e.yml` for ephemeral testing) bind ports to loopback.

## Offline / private mode

- `LLM_PROVIDER=ollama` + `EMBEDDING_PROVIDER=ollama` → nothing leaves the machine.
- `EMBEDDING_PROVIDER=local` → hashed lexical embeddings (demo/test only;
  the UI shows a persistent banner while active).
- `LLM_PROVIDER=offline` → extractive answers assembled from retrieved
  passages, no model calls at all.
- Gemini is opt-in via `GOOGLE_API_KEY`; chat/embedding arms mix freely.

## Configuration

Copy `.env.example` to `.env`. Things worth setting before first run:

| Variable | Why |
|---|---|
| `POSTGRES_PASSWORD` | Pick a random value (backend warns on the default) |
| `LLM_PROVIDER` / `EMBEDDING_PROVIDER` | `ollama` (local), `gemini` (cloud), `local`/`offline` (keyless) |
| `OLLAMA_*` / `GEMINI_*_MODELS` | Which models are offered in Settings (see `MODELS.md`) |
| `RERANKER_MODEL_PATH` | Local cross-encoder folder; empty = LLM-listwise rerank |
| `APP_LOCK_PASSPHRASE` | Optional shared-laptop lock screen (empty = unlocked) |
| `INGEST_RENDER_JS` | `true` + Playwright install (`pip install playwright && playwright install chromium`) for JS-rendered pages |

Runtime provider switches in Settings apply to the running process only;
`.env` is the permanent record (restart to re-read).

## Backups and restore

```powershell
./scripts/backup.ps1     # pg_dump of the corpus (+ .env snapshot note)
./scripts/restore.ps1    # restore into the running Postgres
./scripts/backup.sh      # POSIX equivalent
```

Library → **Export** also downloads the whole corpus as JSON (chunk text, no
embeddings); **Import** restores it and re-embeds under the current model.

## Operations notes

- **Single worker only:** never `--workers N` — jobs and provider singletons
  live in process memory.
- **Ports:** dev defaults are Postgres `5436`, API `8003`, Vite `5175` native
  / `5176` Docker, Ollama `11434`. If a port is busy, increment it and point
  the frontend's `VITE_PROXY_TARGET` at the matching backend — and always
  test through the frontend URL that proxies to the backend you started.
- **Interrupted jobs resume** on startup (queued jobs are rescheduled);
  terminal jobs older than `JOB_RETENTION_DAYS` (90) are pruned at startup.
- **Updates:** pull, `pip install -r backend/requirements.txt` (and
  `npm install` in `frontend/` if `package.json` changed), restart the
  backend — schema migrations run automatically at startup.
