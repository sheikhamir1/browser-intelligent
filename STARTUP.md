# Quick start (TL;DR)

Three terminals. Detailed setup, Docker alternatives and troubleshooting live in
[`README.md`](README.md) — this file is only "get it running now".

**Ports:** Postgres `5434` · Backend `8001` · Frontend `5173`

---

## 1. Postgres (Docker)

```powershell
docker start bi-postgres        # already created; recreate: docker compose up -d postgres
docker ps                       # healthy on 127.0.0.1:5434
```

## 2. Backend

```powershell
cd backend
.\.venv\Scripts\Activate.ps1
python -m uvicorn app.main:app --port 8001 --reload
```

- Check: <http://127.0.0.1:8001/api/health>
- Providers come from the root `.env` (currently Ollama: chat `llama3.2:1b`, embeddings `bge-m3`).
- Ollama must be running on `:11434` — `ollama serve` if it is not.

## 3. Frontend

```powershell
cd frontend
npm run dev
```

- App: <http://localhost:5173> (the dev server proxies `/api` → `127.0.0.1:8001`)

## If something is down

| Symptom | Fix |
| --- | --- |
| `connection refused` on 8001 | backend terminal not running |
| `connection refused` on 5173 | `npm run dev` in `frontend/` |
| `connection refused` on 5434 | `docker start bi-postgres` |
| Ollama errors in chat | `ollama serve`; models: `llama3.2:1b`, `bge-m3` |
| Health check shows a provider as down | see README → Troubleshooting |

## Extension (optional)

`chrome://extensions` → Developer mode → **Load unpacked** → pick the `extension/` folder.
API base `http://127.0.0.1:8001`.

## Back up (do this early)

```powershell
.\scripts\backup.ps1      # -> backups\browser-intelligence-<stamp>.dump  (restore: scripts\restore.ps1)
```

The DB volume is the product value — the backups live in `backups/` and are git-ignored.