# Architecture — Browser Intelligence RAG

Local-first RAG over pages you save: ingest → chunk → embed → hybrid
retrieve → rerank → grounded answer with citations. Everything runs on one
machine (Postgres + Ollama + one backend process); see `MODELS.md` for the
model slots and `DEPLOYMENT.md` for how to run it.

## System map

```
┌──────────────────────────── one machine ────────────────────────────┐
│                                                                     │
│  Chrome extension ──▶ POST /api/ingest ──┐                          │
│  Browser (Vite SPA) ─▶ POST /api/ingest/url/text/bulk              │
│         │                                ▼                          │
│         │                       ingestion pipeline                  │
│         │                  fetch → clean → extract → chunk          │
│         │                                │                          │
│         │                                ▼                          │
│         │                       PostgreSQL + pgvector               │
│         │                  documents · chunks · jobs · audit        │
│         │                                ▲                          │
│  Chat / Search / Library ──▶ retrieval: embed query                 │
│                                 → vector arm (pgvector HNSW)        │
│                                 → keyword arm (Postgres FTS)        │
│                                 → RRF fusion → rerank → diversify   │
│         │                                │                          │
│         └──────── grounded answer + citations ◀── LLM (Ollama/Gemini)│
│                                                                     │
│  LLM (multi-provider: Gemini/NVIDIA/OpenAI/Ollama/Offline)           │
└─────────────────────────────────────────────────────────────────────┘
```

## Data flow

1. **Ingest** — extension scrape, URL fetch (SSRF-guarded; YouTube links
   become caption transcripts; JS shells optionally render headlessly), or
   pasted text. The pipeline cleans HTML, extracts typed blocks with
   heading breadcrumbs, and chunks them (~400-word blocks). Duplicate URLs
   refresh in place; identical content under a new URL dedupes by hash.
2. **Embed (background job per document)** — chunks are embedded in
   model-sized batches (Ollama/Gemini, width = EMBEDDING_DIMENSION) by asyncio tasks owned by
   the single backend process. Progress lives in the `ingestion_jobs`
   table; the UI follows it via the SSE jobs stream (polling fallback).
   Interrupted jobs re-queue and resume after a restart.
3. **Retrieve** — the query is condensed with conversation history (chat),
   optionally expanded (HyDE), embedded once, then both arms run:
   pgvector cosine nearest-neighbours and Postgres full-text search.
   Reciprocal-rank fusion merges them; an optional cross-encoder (or LLM
   judge) re-orders; diversity rules cap chunks per document and suppress
   near-duplicates; the similarity floor can mark answers low-confidence
   instead of silently grounding on weak hits.
4. **Answer** — a budgeted, numbered context block goes to the chat model
   (streamed); citations are normalized back to the exact chunks, which
   the UI renders with their scores and full provenance.

## Key decisions

- **Single backend worker.** In-flight jobs, provider singletons, and
  runtime settings live in process memory; horizontal scaling would split
  that state. Interrupted work is made durable instead (DB job rows +
  resume on startup).
- **Jobs in the database, not files/memory.** Job state survives restarts
  and is queryable (`/api/ingest/jobs`, `/jobs/stream`); the file-based
  queue this replaced broke on every container restart.
- **Vectors are labelled by space.** Every job records the embedding
  identity (`ollama:bge-m3@1024d`); `/api/providers` compares it with the
  current space to report stale documents and `reindex_recommended`; re-index
  itself is a separate `POST /api/providers` with `reindex=true`.
- **Soft-delete everywhere destructive.** Deletes move rows to Trash
  (`deleted_at`) with restore/permanent paths; exports exclude embeddings
  so a restore re-embeds under the then-current model.
- **Versioned schema steps** run at startup (`schema_migrations` table);
  fresh databases are created from the ORM models directly.
- **Loopback trust boundary.** Host/Origin allowlist middleware, loopback
  binds in dev and compose, SSRF-guarded fetching, and an optional
  passphrase app-lock — the security model is spelled out in
  `SECURITY.md`.

## Failure behaviour worth knowing

- Backend unreachable → the shell swaps to an offline page after the
  health probe exhausts retries; partial states (`partial` documents,
  low-confidence answers) are shown honestly rather than hidden.
- Provider switches apply to the running process only (`.env` stays the
  permanent record) and are serialized under a lock with a probe-first
  refuse option.
- A missing/stale embedding model surfaces as a clear provider error with
  the daemon’s own model list, never as silently wrong vectors.
