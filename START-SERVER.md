# Start server (fixed ports)

## Database (always Docker)

```powershell
docker start bi-postgres   # publishes 127.0.0.1:5436
```

If not created: `docker run -d --name bi-postgres -p 127.0.0.1:5436:5432 -v browser-intelligence-pgdata:/var/lib/postgresql/data pgvector/pgvector:pg17`

## Backend (local)

```powershell
cd backend
.\venv\Scripts\python.exe -m uvicorn app.main:app --port 8003 --reload
```

(env: POSTGRES_PORT=5436, OLLAMA_BASE_URL=http://localhost:11434)

## Frontend (local)

```powershell
cd frontend
$env:VITE_PROXY_TARGET="http://127.0.0.1:8003"
$env:VITE_PORT="5175"
npm run dev
```

## Docker (full stack)

```powershell
.\scripts\docker-up.ps1          # production  -> http://localhost:3002
.\scripts\docker-up.ps1 -Mode dev  # hot-reload dev -> http://localhost:3002
.\scripts\docker-up.ps1 -Mode mock # disposable clone
```

### Fixed ports

| Service                    | Port |
| -------------------------- | ---- |
| Postgres (host)            | 5436 |
| Backend API                | 8003 |
| Frontend (native Vite)     | 5175 |
| Frontend (Docker nginx)    | 3002 |
| Frontend (Docker Vite dev) | 5176 |

```

```
