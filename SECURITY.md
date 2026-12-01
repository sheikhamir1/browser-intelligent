# Security model — Browser Intelligence RAG (local-only)

## Threat model
This product runs on a **single user's machine** and is bound to `127.0.0.1` only. It is **not** a multi-user service and is **not** designed to be exposed to the public internet.

## What we protect against

| Threat | Defense |
|---|---|
| DNS rebinding / cross-origin POST from a page you visit | `HostOriginGuardMiddleware` rejects any `Host`/`http(s) Origin` not in the local allowlist (`localhost`, `127.0.0.1`) → 403 before any handler runs |
| SSRF via `/api/ingest/url` | scheme (`http`/`https` only), redirect cap, private-range block both as a string and after DNS resolution (rebinding-safe) |
| Stored XSS from ingested pages | server-side HTML sanitization; frontend re-renders through `rehype-sanitize` |
| Oversized request bodies | central body/upload byte limits |
| Secrets / PII in application logs | `log_data` never records keys; `/api/config` masks secrets |

## What we intentionally do NOT protect

- **No authentication, no multi-user isolation.** One user, one machine by design.
- **No network exposure.** The API binds `127.0.0.1`. Do **not** publish ports to the LAN or put it behind a public reverse proxy without adding authentication first.
- **No encryption at rest** beyond the host operating system.

## Provider model (local-only — no external API)

- Chat: Ollama (`llama3.2:1b`) running locally.
- Embeddings: Ollama (`bge-m3`, 1024d) running locally.
- `GOOGLE_API_KEY` is intentionally empty; nothing calls a remote model.

## User responsibilities

- Keep `BACKEND_HOST=127.0.0.1`; do **not** change it to `0.0.0.0` without adding authentication.
- Keep Docker ports bound to `127.0.0.1` only.
- Back up the Postgres volume — the corpus is the product's value.
- Never commit `.env` with real keys.
