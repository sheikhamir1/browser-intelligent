# Start server (quick reference)

## Database (always Docker)
```powershell
docker start bi-postgres
```
If not created: `docker compose up -d postgres`

## Backend (local)
```powershell
cd backend
.\.venv312\Scripts\Activate.ps1
$env:POSTGRES_PORT="5434"
python -m uvicorn app.main:app --port 8002 --reload
```

## Frontend (local)
```powershell
cd frontend
$env:VITE_PROXY_TARGET="http://127.0.0.1:8002"
$env:VITE_PORT="5176"
npm run dev
```

## Docker (full stack)
```powershell
.\scripts\docker-up.ps1          # production
.\scripts\docker-up.ps1 -Mode dev  # hot-reload dev
.\scripts\docker-up.ps1 -Mode mock # disposable clone
```
```