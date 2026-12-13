# Security model — Browser Intelligence RAG (local-only)

## Threat model

This product runs on a **single user's machine** and binds to `127.0.0.1` only.
It is **not** a multi-user service and is **not** designed to be exposed to the
public internet. There are no accounts, sessions, or authorization levels beyond the
optional app lock — see the *Casual local access* row above for the single passphrase
gate: anyone who can reach the loopback API *is* the user. Everything below defends
that machine against the ways a browser session — or a malicious page — could
reach the API or the corpus without being the user.

## What we protect against

| Threat | Defense |
|---|---|
| DNS rebinding / cross-origin POST from a page you visit | `HostOriginGuardMiddleware` rejects any `Host`/`http(s) Origin` outside the local allowlist → 403 before any handler runs |
| SSRF via `/api/ingest/url` | http(s) only; private/loopback hosts blocked by string *and* after DNS resolution (rebinding-safe); redirects followed manually with the same checks on every hop |
| Stored XSS from ingested pages | Server-side tag stripping / text sanitization at ingest (`sanitize.py` is deliberately not a full HTML sanitizer); frontend re-renders through `rehype-sanitize` |
| Oversized request bodies | Central body/upload byte cap (`MAX_UPLOAD_MB`) → 413 before handlers run |
| Secrets / PII in logs or config responses | `log_data` is a pass-through (callers must not pass secrets); `/api/config` excludes secrets entirely (reports `api_key_configured` booleans, never the value); error responses are structured envelopes with no stack traces |
| Casual local access (shared laptop) | Optional app lock (`APP_LOCK_PASSPHRASE`): API rejects calls without the unlock token; lock screen in the UI. Off by default |
| Accidental destructive actions | Deletes are soft (Trash + Undo/restore); permanent erase and delete-all require explicit confirmation |

## What we intentionally do NOT protect

- **No authentication or multi-user isolation** beyond the optional app lock.
  Anyone with local process access owns the data — by design.
- **No network exposure.** Keep `BACKEND_HOST=127.0.0.1` and compose ports
  loopback-bound. The API container binds `0.0.0.0` inside with
  `LOCAL_ONLY_OVERRIDE=true` behind the loopback proxy; do not publish the ports
  or put a public reverse proxy in front without adding real authentication first.
- **No encryption at rest** beyond the host OS / volume encryption. The
  Postgres volume *is* the corpus — back it up.
- **No protection against a malicious local process** already running as
  your user (it can read `.env` and the database directly).

## Providers and data egress

- **Local when no key is configured:** offline extractive chat + hashed embeddings,
  and nothing leaves the computer. Ollama is opt-in, not the default — `.env.example`
  pre-selects NVIDIA chat + Ollama embeddings.
- **Optional hosted arms:** if you set a Google, NVIDIA or OpenAI key, question text sent for
  generation/embedding goes to that provider. The extension never sends cookies, form
  values, or other tabs' content to anyone.
- Reranking is opt-in (`ENABLE_RERANKING`, off in code by default): a local
  cross-encoder folder when `RERANKER_MODEL_PATH` is set, else the LLM-listwise
  fallback uses whichever chat provider is configured.

## Credentials hygiene

- Set a random `POSTGRES_PASSWORD` in `.env` before first database init
  (the backend warns at startup while the well-known default or a short
  value is in use). Rotate with `ALTER USER ... PASSWORD` on the live DB,
  then update `.env` and restart.
- Never commit `.env`; `.env.example` is the template.

## Supported versions

| Version | Supported |
| --- | --- |
| Latest `browser-intelligent` branch (frontend/extension 1.0.0) | :white_check_mark: |
| Older snapshots / forks | :x: (best effort via issues) |

Security fixes land on the default branch first; there is no long-term-support
release line for this local-first project.

## Reporting a vulnerability

This is a personal local-first project, so there is no dedicated security team or
SLA — reports are read by the maintainer in spare time.

1. **Preferred, when enabled:** use GitHub's *Private vulnerability reporting*
   (**Security → Report a vulnerability** on the repository) so details stay
   private until a fix exists. (Enabling it is a repository-settings toggle;
   if the button is not visible, use option 2.)
2. **Otherwise:** open a GitHub issue describing the problem **without exploit
   payloads**, secrets, `.env` contents, or saved-page/corpus content. Say
   plainly if data could be destroyed by the bug — data-loss bugs are treated
   as security bugs here. A maintainer will move sensitive details to a private
   channel.

Please never test exploits against anyone else's instance — by design the
software only ever runs on the reporter's own machine.
