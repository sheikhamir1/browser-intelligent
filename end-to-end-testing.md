# End-to-end testing in Docker (F-DEV-08)

There are **two ways** to run the exact same ephemeral test environment.
Pick **one** — they do the same things, in the same order:

| | **Part A — Automated (`scripts/e2e.py`)** | **Part B — Manual (raw Docker commands)** |
|---|---|---|
| You type | **one command** | ~10 commands, step by step |
| Browser | invisible by default, visible with `--headed` | **your own browser** at `http://localhost:15174/` |
| Report | `e2e-report/report.json` + screenshots, automatic | what you observe in the terminal/browser yourself |
| Teardown | automatic (`finally` block, even on failure) | you run the `down -v` command yourself (Step B8) |
| Best for | regression runs, "did anything break?" | learning, poking around, debugging a failure |

**Shared facts for both parts**

- Isolated stack: compose project `bi-e2e`, database `browser_intelligence_e2e`,
  volumes `bi-e2e-pgdata` + `bi-e2e-ollama`. Production (native ports 8003/5175, Docker web 3002, volume
  `browser-intelligence-pgdata`, your real data) is never named or touched.
- Ports are loopback-only, default API **18001** / web **15174**. If busy, pick the
  next free ones (Part A does this automatically; Part B shows how).
- Inference is **real**: embeddings by the in-compose Ollama (`bge-m3`, the only
  model this stack installs — there is intentionally **no local chat LLM**), chat
  by the real API key/model from your `.env`. Data is mock (sample docs + generated
  notes), never your real corpus.
- Every built image is version-tagged (`browser-intelligence-api:1.0.0`,
  `browser-intelligence-web:1.0.0`) — never bare `:latest`.
- Disk: first run downloads bge-m3 (~1.2 GB) into the E2E volume and builds two
  images (layers mostly cached/shared with production). Teardown deletes the
  volumes; images stay cached for the next run.

---

## Part A — Automated: `scripts/e2e.py`

### A0. One-time prerequisite (first run only)

```powershell
backend\venv\Scripts\python.exe -m pip install -r backend/requirements-e2e.txt
backend\venv\Scripts\python.exe -m playwright install chromium
```

*Observe:* both complete without error. (If a Chromium is already in
`%LOCALAPPDATA%\ms-playwright\`, the runner finds and reuses it.)

### A1. Run it

```powershell
# Standard run — headless (no visible browser), 25 seeded documents:
backend\venv\Scripts\python.exe scripts\e2e.py
```

*Observe, step by step:* a timestamped transcript —

1. `E2E ports: api=18001 web=15174 …` (auto-increments if busy)
2. `step 1/6 — infrastructure up` → PASS lines for postgres+ollama, then
   `step 2/6` bge-m3 pull (skipped quickly if already in the volume),
   `step 3/6` full stack + `api ready`, `step 4/6` seeding to 25 docs and
   `all chunks embedded`, `step 5/6` browser flows (a dozen PASS lines),
   `step 6/6` report, then `tearing down ephemeral stack…`
3. Final line reads `RESULT: N/N checks passed — report: …\e2e-report\report.json` (N varies with the run)

Total: ~3–6 minutes (first run longer: image build + model download).

### A2. Watch the browser instead (headed mode)

```powershell
backend\venv\Scripts\python.exe scripts\e2e.py --headed --seed 6
```

*Observe:* identical run, except a real Chromium window opens on your
screen and you watch it click through Library → collection create →
reading mode → chat → feedback → Settings. Screenshots are saved either way.

### A3. Useful variants

```powershell
backend\venv\Scripts\python.exe scripts\e2e.py --seed 10        # smaller, faster run
backend\venv\Scripts\python.exe scripts\e2e.py --keep-alive     # leave the stack UP afterwards for manual poking
backend\venv\Scripts\python.exe scripts\e2e.py --skip-browser   # API/seed checks only (no Playwright)
```

*Observe:* `--keep-alive` prints the stack URLs instead of tearing down;
stop it yourself with the Part B teardown command (Step B8). Exit code is
`0` only when every check passed — failures print the failing step name and
leave screenshots in `e2e-report\`.

---

## Part B — Manual: raw Docker commands, step by step

Run these yourself, in order. Expected output is noted under each step.

### B1. Prerequisites + choose free ports

```powershell
docker version
foreach ($p in 18001,15174) { if ((Test-NetConnection 127.0.0.1 -Port $p -WarningAction SilentlyContinue).TcpTestSucceeded) { "$p BUSY" } else { "$p free" } }
```

*Observe:* Docker version prints; ports report `free`. **If busy:** never kill
the holder — pick the next numbers and export them for every command below:

```powershell
$env:E2E_API_PORT = 18002; $env:E2E_WEB_PORT = 15175
```

(With the env vars set, URLs below become `localhost:18002` / `:15175`.)

### B2. Start infrastructure only (database + Ollama)

```powershell
docker compose -p bi-e2e -f docker-compose.e2e.yml up -d postgres ollama
docker compose -p bi-e2e -f docker-compose.e2e.yml ps
```

*Observe:* `bi-e2e-postgres` → `healthy`, `bi-e2e-ollama` → `Up`.
(The API is deliberately not started yet — it can't be “ready” until B3.)

### B3. Pull the embedding model (bge-m3 only)

```powershell
docker compose -p bi-e2e -f docker-compose.e2e.yml exec ollama ollama pull bge-m3
docker compose -p bi-e2e -f docker-compose.e2e.yml exec ollama ollama list
```

*Observe:* pull progress, then a table listing `bge-m3:latest  ~1.2 GB`.
This is the only model this stack installs — chat goes to the real API in B6.

### B4. Start the full stack and wait for health

```powershell
docker compose -p bi-e2e -f docker-compose.e2e.yml up -d --build
curl.exe -s http://localhost:18001/api/health/ready
```

*Observe:* containers start; the curl returns `{"status":"ok",…}` within a
minute or two (first `--build` is slower). Frontend: `http://localhost:15174/`.

### B5. Seed mock data through the real API

```powershell
# Built-in sample set (6 documents, real bge-m3 embeddings)
Invoke-RestMethod -Method Post http://localhost:18001/api/sample/load

# Top up with generated notes to ~25 documents total
1..19 | ForEach-Object {
  Invoke-RestMethod -Method Post -Uri http://localhost:18001/api/ingest/text -ContentType "application/json" -Body (@{
    title = "E2E seed note $_ — chunking notes"
    text  = "We keep chunk overlap at 15 percent so sentences are never split across chunks. Generated note number $_.";
    tags  = @("e2e-seed")
  } | ConvertTo-Json -Compress) | Out-Null
}
Invoke-RestMethod http://localhost:18001/api/stats
```

*Observe:* `documents` climbs to 25; `chunks_embedded` catches up to
`chunks` within a minute or so (watch it tick up — that's real embedding).

### B6. Exercise it in YOUR browser

Open **http://localhost:15174/** and click through:

1. **Library** — seeded docs listed; search `chunking` finds the sample doc.
2. Create a collection (“E2E manual” → Add) — chip appears in the rail.
3. Open a document → **Reading mode** button → clean article view, `Esc` exits.
4. **Chat** — ask “What do my notes say about chunk overlap?” → answer
   mentions **15 percent** with citations; click `[1]` (highlight syncs with
   the rail), click 👍 Good answer (stays highlighted after reload).
5. **Settings** — Webhooks + API recipes cards render; **Status** — Activity
   shows the seeding saves.

### B7. Verify via API (same answers the browser got)

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:18001/api/chat -ContentType "application/json" -Body '{"message": "What do my notes say about chunk overlap?"}'
Invoke-RestMethod http://localhost:18001/api/sample
```

*Observe:* chat `answer` contains “15 percent”, `model` is your `.env`
chat model; sample status shows `loaded: 25`.

### B8. Teardown (always — even if a step above failed)

```powershell
docker compose -p bi-e2e -f docker-compose.e2e.yml down -v --remove-orphans
docker volume ls --filter name=bi-e2e        # expect: (nothing)
docker ps --filter name=bi-postgres          # production: still Up, untouched
Invoke-RestMethod http://localhost:8003/api/health   # production: status ok, your real count unchanged
```

*Observe:* E2E containers/network/volumes removed (the ~1.2 GB model volume
is deleted too — next run re-pulls it); production health `ok`.

---

## Part C — Manual mock/clone instance (F-DEV-09): test against a copy of production

For reproducing a bug that only happens with *your* real data, without ever
touching production. The mock is a second, disposable stack
(`docker-compose.mock.yml`, project `bi-mock`) with its own database
(`browser_intelligence_mock`), volumes, and ports (API **8002**, web **5175**,
Postgres **15432** — increment if busy, never kill anything). Embeddings run
on its own in-compose Ollama (bge-m3 only); chat uses your real `.env`
API key/model. The clone is made with `pg_dump`, so vectors copy exactly —
no re-embedding, counts match production byte-for-byte.

### C1. Bring the mock stack up

```powershell
docker compose -p bi-mock -f docker-compose.mock.yml up -d postgres ollama
docker compose -p bi-mock -f docker-compose.mock.yml exec ollama ollama pull bge-m3
docker compose -p bi-mock -f docker-compose.mock.yml up -d --build
```

*Observe:* postgres healthy, api/web healthy (the API only becomes ready
once bge-m3 exists — same ordering rule as Part B).

### C2. Clone production into it

```powershell
docker exec bi-postgres pg_dump -U postgres -d browser_intelligence -Fc -f /tmp/prod.dump
docker cp bi-postgres:/tmp/prod.dump .\.kilo-temp\prod-clone.dump
docker cp .\.kilo-temp\prod-clone.dump bi-mock-postgres:/tmp/prod.dump
docker exec bi-mock-postgres pg_restore -U postgres -d browser_intelligence_mock --clean --if-exists /tmp/prod.dump
docker compose -p bi-mock -f docker-compose.mock.yml restart api
```

*Observe:* restore completes (a `--clean` warning about dropping not-yet-existing
objects on first clone is normal). The dump file contains your real data —
it lives in gitignored `.kilo-temp\`; delete it when done (Step C4).

### C3. Use and verify the clone

Open **http://localhost:5175/** — a byte-identical copy of your library
(a point-in-time measurement from 2026-12-07 — 249 docs / 2,611 embedded chunks on both sides; your counts will differ), or:

```powershell
Invoke-RestMethod http://localhost:8002/api/stats
Invoke-RestMethod -Method Post -Uri http://localhost:8002/api/chat -ContentType "application/json" -Body '{"message": "What did I save about chunk overlaps?"}'
```

*Observe:* stats match production; chat answers from the cloned corpus.
Break/fix things here freely. When a fix is verified on the mock, the same
code restart on production applies it there — production data was never
mounted, named, or stopped by this stack.

### C4. Destroy the clone

```powershell
docker compose -p bi-mock -f docker-compose.mock.yml down -v --remove-orphans
Remove-Item .\.kilo-temp\prod-clone.dump
docker volume ls --filter name=bi-mock     # expect: (nothing)
Invoke-RestMethod http://localhost:8003/api/health   # production still ok, real counts unchanged
```

---

## Troubleshooting (both parts)

| Symptom | Meaning / fix |
|---|---|
| `/api/health/ready` stays 503 after B4 | bge-m3 not pulled yet (B3) — readiness correctly refuses until embeddings exist |
| `port is already allocated` | Pick the next free ports (B1 env vars; Part A does this automatically) — never kill the holder |
| Chat returns `rate_limited` 429 | Real Gemini daily quota for that model — switch model in Settings or wait for the reset estimate in the message |
| Seed POST returns 422 mentioning never-save | A seeded URL matched your prod never-save rules copied via `.env` — check the URL in the message |
| Frontend loads but API calls fail inside E2E web | You opened a production port (5175 native / 5176 Docker dev) by mistake — E2E web is 15174 (or your chosen port) |
| `ollama pull` stalls | Network is slow, not stuck — bge-m3 is ~1.2 GB; re-running the pull resumes from cache |

## Disk footprint (measured 2026-12-07)

- Images: `browser-intelligence-api:1.0.0` (6.42 GB incl. shared layers with the
  production build cache) and `browser-intelligence-web:1.0.0` (58 MB); the
  Ollama image (`ollama/ollama:0.35.0`, 5.5 GB) is reused from your local cache.
- While running: E2E volumes hold bge-m3 (~1.2 GB) + a small throwaway database.
- After `down -v`: volumes/containers gone (~1.2 GB reclaimed); cached images
  remain for the next run (prune anytime with `docker image prune`).
