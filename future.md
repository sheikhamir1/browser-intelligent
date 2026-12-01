# Browser Intelligence RAG — Local-First Improvement & Feature Roadmap

> **Status:** planning / source of truth. **No code has been changed yet.**
> **Scope decision (confirmed): LOCAL-ONLY.** This product is a personal, single-user,
> local-first tool. It runs on the user's own machine and is never exposed to the public
> internet. There is **no** accounts/sign-in/multi-user/VPS scope.
>
> Every change we make should trace back to an ID here (e.g. `U-SEC-01`).
> Written after a full read of the backend, frontend, extension, Docker files, tests and config.

---

## Git branches — READ BEFORE CHANGING ANYTHING

> The branches below are the **old, frozen codebase**. Do **NOT** edit, commit to, merge
> into, rebase, rename, or delete them. They are historical references only. Any agent that
> picks up this project must leave them untouched.

| Branch | Status | Rule |
|---|---|---|
| `arena/01a0ee22-browser` | OLD — frozen | never modify |
| `imported/arena-01a0ee22-browser` | OLD — frozen | never modify |
| `project` | OLD — frozen | never modify |

**Working branch:** `browser-intelligent` — created fresh from the old code. **All new work
happens only here.** Never push changes back into the three old branches above.

---

## 0. How to read this document

| Field | Meaning |
|---|---|
| **ID** | Stable reference. `U-…` = Update (fix existing). `F-…` = New feature. `X-…` = Parking lot / out of scope. |
| **P0–P3** | Priority. P0 = must fix (security/correctness); P1 = should; P2 = nice; P3 = later/stretch. |
| **S / M / L** | Effort. S ≤ half a day, M = 1–3 days, L = 1+ week. |
| **Phase** | 0 = local hardening, 1 = UX polish, 2 = quality/content depth, 3 = stretch. |

**Product rules (non-negotiable):**
1. **Local-first, no login.** A fresh clone runs with no account and the zero-key offline
   mode intact. There is no sign-up and no user management.
2. **Runs fully offline** when a local model (Ollama) is used; the only optional egress is
   the user's own Gemini key.
3. **One user, one machine.** Data lives in the local Postgres volume. No cloud sync.

---

## 1. What "local-only" means for security

Local-only shrinks the threat model — it does **not** remove it. Authentication (passwords,
sessions, roles, tokens, 2FA) exists to protect a *network-exposed, multi-user* surface.
Because we are neither, **we do not build auth.** But three real, cheap, non-auth protections
stay, because a local server is still reachable by things that are not "you":

1. **Bind loopback only (`127.0.0.1`).** Today `BACKEND_HOST=0.0.0.0` and Docker publishes
   ports, so anyone on the same Wi-Fi can read/delete the whole corpus. This is the single
   most important fix.
2. **`Host` / `Origin` allowlist (DNS-rebinding & cross-origin defense).** A malicious page you
   visit can try to POST to `http://localhost:8001` (DNS rebinding bypasses CORS). A tiny
   middleware that accepts only `localhost`/`127.0.0.1` hosts and known web/extension origins
   closes this without any login.
3. **Keep the input-side guards that already exist or should:** SSRF guard on URL ingest,
   HTML/text sanitization (no stored XSS), request/body size limits, and no secrets/PII in logs.

Everything else is normal product improvement.

---

## 2. Phase overview

| Phase | Theme | Outcome |
|---|---|---|
| **0 — Local hardening** | Loopback + Origin/Host + SSRF + sanitize + size limits | Safe to leave running on a laptop; nobody on the LAN can touch it |
| **1 — UX polish** | Onboarding, states, citations, undo, a11y | A non-technical person finishes first-run alone |
| **2 — Quality & content** | PDF ingestion, multilingual retrieval, reindex-all, backups, migrations | The tool is genuinely useful, not just a demo |
| **3 — Stretch** | Reranker, metrics, PWA, optional voice | Room to grow |

---

# SECTION A — UPDATE (things that exist but are not proper / must be fixed)

## A1. Local trust boundary & security hygiene (no auth)

- [ ] **U-SEC-01 — Bind loopback by default.** Set `BACKEND_HOST=127.0.0.1`; publish Docker
      ports as `127.0.0.1:8001:8001` / `127.0.0.1:3000:3000`; never publish Postgres.
      **P0 · S · Phase 0.** Accept: the API and DB are unreachable from another machine on the LAN.
- [ ] **U-SEC-02 — `Host`/`Origin` allowlist middleware (DNS-rebinding / CSRF defense).**
      Accept only `localhost`/`127.0.0.1` in `Host`; allow only the configured web origins and
      (optionally) the known extension id. Reject others with 403. **P0 · S · Phase 0.**
- [ ] **U-SEC-03 — Narrow the extension CORS wildcard.** `chrome-extension://.*` is currently
      allowed for every extension. Keep it only if you use the extension, and document it; a
      config flag to disable it. **P1 · S · Phase 0.**
- [ ] **U-SEC-04 — Security response headers.** CSP, `X-Content-Type-Options: nosniff`,
      `X-Frame-Options: DENY` (or CSP frame-ancestors), `Referrer-Policy`, `Permissions-Policy`.
      (No HSTS — that is a server-only concern.) **P1 · S · Phase 0.**
- [ ] **U-SEC-05 — SSRF hardening.** The guard is string/host-based: also reject redirects to
      private ranges, resolve DNS then re-check (rebinding), allow only http/https, cap redirects.
      Keep `ALLOW_PRIVATE_URLS=false` default. **P1 · M · Phase 1.**
- [ ] **U-SEC-06 — Stored-XSS defense.** Sanitize ingested HTML/text and page titles server-side;
      keep `rehype-sanitize` on every render path (confirm the preview drawer too). **P0 · S · Phase 0.**
- [ ] **U-SEC-07 — Central body/upload size limits.** Enforce max bytes on multipart and JSON
      bodies centrally, not only `MAX_HTML_CHARS`. **P1 · S · Phase 1.**
- [ ] **U-SEC-08 — No secrets/PII in logs.** Audit `log_data(...)` calls; ensure API keys and
      tokens never print, and full page URLs can be redacted in production. **P1 · S · Phase 0.**
- [ ] **U-SEC-09 — Error output.** Confirm stack traces never leak to the browser; keep the
      structured error envelope. **P1 · S · Phase 0.**
- [ ] **U-SEC-10 — Harmless cleanup.** Remove the duplicated/orphaned docstring in
      `embedding/service._looks_unreachable`. **P2 · S · Phase 0.**
- [ ] **U-SEC-11 — Local Postgres credentials.** Defaults to `postgres/postgres`. Even on
      loopback, set a random password in the local `.env` (cheap hygiene). **P2 · S · Phase 1.**
- [ ] **U-SEC-12 — Loopback guard rail.** If someone sets a non-loopback `BACKEND_HOST`, log a
      loud startup warning ("this exposes your corpus to the network — local-only expects
      127.0.0.1"). **P2 · S · Phase 0.**
- [ ] **U-SEC-13 (OPTIONAL) — App-lock passphrase.** A single local passphrase gate for shared
      laptops. Empty = off. Not authentication, just a lock screen. **P3 · S · Phase 3.**

## A2. Data, storage & durability

- [ ] **U-DATA-01 — Schema migrations (Alembic).** Today schema is `create_all` in `init_db`.
      Add versioned migrations so upgrades don't require dropping data. **P1 · L · Phase 2.**
- [ ] **U-DATA-02 — Backup / restore.** Add `pg_dump`/restore scripts + a documented backup
      note; the entire product value is the DB volume. **P0 · S · Phase 1.**
- [ ] **U-DATA-03 — Soft-delete + undo.** Deletes are hard. Add `deleted_at` (trash) plus an
      "Undo" toast for destructive actions. **P1 · M · Phase 1.**
- [ ] **U-DATA-04 — Whole-corpus export/import.** Only per-conversation export exists. Add a
      full export (JSONL/Markdown zip) and import. **P1 · M · Phase 2.**
- [ ] **U-DATA-05 — Stale vector-space remediation UI.** Detection exists (`/api/providers`),
      but there's no guided "re-embed everything" with progress. Add a one-click bulk re-index
      job with a progress surface. **P1 · M · Phase 1.**
- [ ] **U-DATA-06 — Duplicate URL handling.** Re-saving the same URL should update/dedupe, not
      create a second document silently. **P1 · M · Phase 1.**
- [ ] **U-DATA-07 — Local data deletion / retention.** "Delete all my data" and a retention
      policy for jobs/logs. **P2 · S · Phase 2.**
- [ ] **U-DATA-08 — Durability of in-flight jobs.** A crash mid-import loses jobs; surface an
      "interrupted, will retry" state (optional durable queue is Phase 3 / Section C).
      **P2 · M · Phase 2.**

## A3. Reliability & architecture correctness

- [ ] **U-ARCH-01 — Document the single-worker requirement.** In-flight tasks live in a module
      set, the embedding provider is a process singleton, throttling is per-process. State
      "run 1 worker" in the README and the startup log. **P0 · S · Phase 0.**
- [ ] **U-ARCH-02 — Runtime settings mutation race.** `/api/providers` POST mutates a
      `lru_cache`d `Settings` object read everywhere; make provider switching atomic
      (per-request resolution or a lock). **P1 · M · Phase 1.**
- [ ] **U-ARCH-03 — Provider singleton reset under load.** `reset_embedding_provider()` during
      an active ingest needs a safe handoff. **P2 · M · Phase 2.**
- [ ] **U-ARCH-04 — Shutdown drain.** The 10s drain can abandon jobs; make the interrupted state
      explicit and recoverable. **P2 · S · Phase 1.**

## A4. Retrieval quality

- [ ] **U-RAG-01 — Optional local cross-encoder reranker** (e.g. bge-reranker) so reranking is
      cheap enough to leave on. **P1 · M · Phase 3.**
- [ ] **U-RAG-02 — Keyword arm is English-hardcoded.** `to_tsvector('english')` + English
      stopwords. Add language-aware FTS and a `simple`/trigram fallback so Arabic/Urdu/Chinese
      keyword search works. **P1 · L · Phase 2.**
- [ ] **U-RAG-03 — Surface weak answers.** When the similarity floor kills all hits, the code
      silently falls back to raw fused hits. Show a **low-confidence badge** in chat instead of
      pretending the answer is grounded. **P1 · S · Phase 1.**
- [ ] **U-RAG-04 — Optional query expansion / HyDE** for vague questions (opt-in).
      **P2 · M · Phase 3.**
- [ ] **U-RAG-05 — Multilingual embeddings preset.** Add a documented BGE-M3 / multilingual-e5
      option (works locally via Ollama) for Urdu/Arabic/Chinese. **P1 · M · Phase 2.**

## A5. Ingestion coverage

- [ ] **U-ING-01 — PDF / Office ingestion.** `/api/ingest/url` rejects non-HTML and the
      extension can't read PDF viewers. Add file upload + PDF/Office text extraction.
      **P1 · L · Phase 2.**
- [ ] **U-ING-02 — JS-rendered / SPA / login pages** save thin content. Keep the clear error;
      add an optional headless-render path later. **P2 · L · Phase 3.**
- [ ] **U-ING-03 — YouTube / media transcripts** not captured. Add URL → transcript ingest.
      **P2 · M · Phase 3.**
- [ ] **U-ING-04 — Ingestion progress is poll-only.** Add a live status stream/push so users
      don't refresh. **P2 · M · Phase 2.**
- [ ] **U-ING-05 — Bulk reindex UX** (one page at a time today). Add select-all → reindex with
      progress. **P1 · M · Phase 1.**

## A6. Frontend / UX correctness

- [ ] **U-UX-01 — First-run onboarding.** Wizard: pick provider → explain offline embeddings →
      save 3 sample pages → ask a starter question. **P1 · M · Phase 1.**
- [ ] **U-UX-02 — Offline/lexical embeddings warning is log-only.** Show a persistent banner:
      "Offline embeddings active — retrieval is keyword-based; answers are weaker."
      **P1 · S · Phase 1.**
- [ ] **U-UX-03 — State audit.** Every screen has skeleton/empty/error/retry (Library, Chat,
      Search, Dashboard, Settings). **P1 · M · Phase 1.**
- [ ] **U-UX-04 — Accessibility pass.** Keyboard nav, focus rings, ARIA labels, contrast,
      reduced-motion. **P1 · M · Phase 1.**
- [ ] **U-UX-05 — Responsive layout.** Make Library and Chat usable on a small laptop/tablet.
      **P2 · M · Phase 2.**
- [ ] **U-UX-06 — Global 404 / offline / server-unreachable pages.** **P2 · S · Phase 1.**
- [ ] **U-UX-07 — Destructive-action confirmation + undo.** Align with `U-DATA-03`.
      **P1 · S · Phase 1.**
- [ ] **U-UX-08 — Settings clarity.** Keep the 3 ownership levels (interface / per-browser /
      server) but rewrite copy so a non-technical user understands what is saved where.
      **P1 · S · Phase 1.**
- [ ] **U-UX-09 — i18n + RTL (Arabic/Urdu).** Extract strings, add language switch, RTL layout.
      **P2 · L · Phase 3.**
- [ ] **U-UX-10 — Fully offline UI assets.** No remote/CDN fonts or scripts at runtime.
      **P2 · S · Phase 1.**
- [ ] **U-UX-11 — Consistent toast/undo system.** **P2 · S · Phase 1.**

## A7. Observability & local operations

- [ ] **U-OPS-01 — In-app System/Status page.** Surface `/api/health` checks (DB, LLM,
      embeddings, vector-space status) in the UI. **P1 · S · Phase 2.**
- [ ] **U-OPS-02 — Recent-actions feed** (local audit of deletes/reindex/bulk), single-user.
      **P2 · M · Phase 2.**
- [ ] **U-OPS-03 — Optional metrics endpoint** (Prometheus-style) for power users.
      **P3 · M · Phase 3.**

## A8. Testing & CI

- [ ] **U-TEST-01 — Regression tests for the new local guards** (loopback bind, Host/Origin
      rejection, SSRF block, sanitization, size limits). **P1 · M · Phase 1.**
- [ ] **U-TEST-02 — End-to-end tests (Playwright).** Extension save → library → ask → citation
      opens. **P1 · L · Phase 2.**
- [ ] **U-TEST-03 — CI workflow.** `make check`/`check_*` scripts exist; add a real CI file.
      **P1 · S · Phase 0.**

## A9. Chrome extension polish

- [ ] **U-EXT-01 — Minimize permissions.** `host_permissions` is `<all_urls>`/`file:///*`.
      Keep the required scope but document it; add optional per-site allow/deny.
      **P1 · S · Phase 1.**
- [ ] **U-EXT-02 — Connection test in the options page** ("connected to <server> / v…").
      **P1 · S · Phase 1.**
- [ ] **U-EXT-03 — "Never save this site" list** (privacy). **P2 · S · Phase 2.**
- [ ] **U-EXT-04 — Store packaging + privacy policy** if you ever publish it. **P3 · M · Phase 3.**

## A10. Documentation

- [ ] **U-DOC-01 — State the single-worker constraint** in README (currently omitted).
      **P1 · S · Phase 0.**
- [ ] **U-DOC-02 — `SECURITY.md` with the local threat model** (what local-only protects
      against and what it doesn't). **P0 · S · Phase 0.**
- [ ] **U-DOC-03 — Local deployment guide** (bind loopback, run offline with Ollama, backups).
      **P1 · S · Phase 1.**
- [ ] **U-DOC-04 — Architecture diagram + data-flow** (ingest → chunk → embed → retrieve →
      answer). **P2 · S · Phase 1.**

---

# SECTION B — NEW FEATURES (proposed additions)

## B1. User experience

- [ ] **F-UX-01 — Command palette (Ctrl/⌘+K).** Jump to pages, search, ask, create.
      **P1 · M · Phase 1.**
- [ ] **F-UX-02 — Global search** across documents **and** conversations in one box.
      **P1 · M · Phase 1.**
- [ ] **F-UX-03 — Collections / folders** for saved pages (beyond tags). **P1 · M · Phase 2.**
- [ ] **F-UX-04 — Saved views / saved filters.** **P2 · M · Phase 2.**
- [ ] **F-UX-05 — Drag-and-drop file/PDF dropzone.** **P1 · M · Phase 2.**
- [ ] **F-UX-06 — Citation hover-preview** (peek the passage without leaving chat).
      **P1 · S · Phase 1.**
- [ ] **F-UX-07 — Highlight the matched passage** when a citation opens (scroll to text).
      **P1 · M · Phase 1.**
- [ ] **F-UX-08 — Answer feedback (👍/👎 + "wrong citation").** Feeds a local quality loop.
      **P1 · M · Phase 2.**
- [ ] **F-UX-09 — Suggested follow-up questions** after an answer. **P2 · S · Phase 2.**
- [ ] **F-UX-10 — Star / favorite documents** + "starred first" sort. **P2 · S · Phase 1.**
- [ ] **F-UX-11 — Export an answer** as Markdown/PDF. **P1 · S · Phase 2.**
- [ ] **F-UX-12 — Reading mode** (clean, distraction-free view of a saved page). **P2 · M · Phase 3.**
- [ ] **F-UX-13 — Dark / light / system theme toggle** (verify + persist). **P2 · S · Phase 1.**
- [ ] **F-UX-14 — Keyboard shortcut cheat-sheet (press `?`).** **P2 · S · Phase 1.**
- [ ] **F-UX-15 — Activity/timeline feed** of recent saves/imports/answers. **P2 · M · Phase 2.**
- [ ] **F-UX-16 — Installable PWA** (offline app shell + add-to-homescreen). **P2 · M · Phase 3.**

## B2. Safety & privacy for a local user (no auth)

- [ ] **F-SAFE-01 — Clear local-only status badge** in the header ("Local • offline • not
      exposed"). **P1 · S · Phase 1.**
- [ ] **F-SAFE-02 — "Incognito" / do-not-save site list** (also in the extension).
      **P2 · S · Phase 2.**
- [ ] **F-SAFE-03 — One-click data export-all + delete-all.** **P1 · M · Phase 2.**
- [ ] **F-SAFE-04 — Optional encrypted local export** (passphrase-protected zip).
      **P2 · M · Phase 3.**
- [ ] **F-SAFE-05 — Secrets sanity check at startup** (warn if `.env` is world-readable or still
      has the example key). **P2 · S · Phase 1.**
- [ ] **F-SAFE-06 — Connection/health self-check screen** ("DB ok, embeddings ok, LLM ok").
      Ties to `U-OPS-01`. **P1 · S · Phase 2.**

## B3. Normal (non-technical) user

- [ ] **F-USR-01 — Guided first-run** ("Save your first page" → "Ask your first question").
      **P1 · M · Phase 1.**
- [ ] **F-USR-02 — Human-readable job status** (Queued → Reading → Embedding → Ready/Failed
      with plain-language retry). **P1 · M · Phase 1.**
- [ ] **F-USR-03 — Glossary / help tooltips** ("What is an embedding? Why re-index?").
      **P2 · S · Phase 1.**
- [ ] **F-USR-04 — One-click "Re-index everything" with progress** (ties to `U-DATA-05`).
      **P1 · M · Phase 1.**
- [ ] **F-USR-05 — Import browser bookmarks / exported HTML.** **P1 · M · Phase 2.**
- [ ] **F-USR-06 — Sample/demo dataset** so the empty app isn't confusing. **P1 · S · Phase 1.**
- [ ] **F-USR-07 — Friendly error messages** with a "how to fix" line. **P1 · M · Phase 1.**
- [ ] **F-USR-08 — Finish-notification for large imports** (local toast). **P2 · S · Phase 2.**
- [ ] **F-USR-09 — Clear "offline vs online (Gemini)" indicator** in the header.
      **P2 · S · Phase 2.**

## B4. Developer / power user (local)

- [ ] **F-DEV-01 — Local API documented (OpenAPI) + `/api/version`.** **P1 · S · Phase 1.**
- [ ] **F-DEV-02 — Bulk ingest API with status.** **P1 · M · Phase 2.**
- [ ] **F-DEV-03 — Pluggable extractors / hooks** (custom cleaners, custom chunkers).
      **P2 · L · Phase 3.**
- [ ] **F-DEV-04 — Compose profiles**: `local` and `offline` (one file, chosen profile).
      **P1 · S · Phase 1.**
- [ ] **F-DEV-05 — Seed / reset commands** (`make seed`, `make reset`). **P2 · S · Phase 1.**
- [ ] **F-DEV-06 — curl / SDK snippets** for the extension and scripts. **P2 · S · Phase 2.**
- [ ] **F-DEV-07 — Opt-in local webhooks** (ingest-complete) for personal automation.
      **P3 · M · Phase 3.**

## B5. Platform (local)

- [ ] **F-PLAT-01 — Scheduled local backups** (`make backup` + restore test). Ties to
      `U-DATA-02`. **P1 · M · Phase 1.**
- [ ] **F-PLAT-02 — Versioned migrations** (Alembic). Ties to `U-DATA-01`.
      **P1 · L · Phase 2.**
- [ ] **F-PLAT-03 — Multilingual retrieval profile** (BGE-M3) as a first-class preset.
      **P1 · M · Phase 2.**
- [ ] **F-PLAT-04 — PDF / Office ingestion pipeline.** Ties to `U-ING-01`.
      **P1 · L · Phase 2.**
- [ ] **F-PLAT-05 — Optional local voice input** (Whisper/local STT) in the chat box.
      **P3 · L · Phase 3.**
- [ ] **F-PLAT-06 — Optional durable job queue** (DB-backed or Redis/ARQ) for very large
      imports. **P3 · L · Phase 3.**

---

# SECTION C — PARKING LOT / OUT OF SCOPE (kept for reference, not built)

These are intentionally **not** part of the local-only product. Preserved here so we don't
re-litigate them and so a future fork *could* adopt them.

- [ ] **X-01 — Authentication for a public server** (accounts, sessions, roles, API keys,
      password reset, 2FA). Only relevant if the product ever becomes online/VPS.
- [ ] **X-02 — Multi-user / shared instance / SSO (OIDC/SAML)/RBAC.**
- [ ] **X-03 — TLS reverse proxy, HSTS, secure-cookie deployment guide.**
- [ ] **X-04 — Kubernetes / Helm / cloud scaling.** (Single local node only.)
- [ ] **X-05 — Desktop wrapper (Tauri/Electron)** — the web app + extension already covers it.
- [ ] **X-06 — Native mobile app.** PWA (`F-UX-16`) is enough.
- [ ] **X-07 — Real-time collaboration / shared cursors.**
- [ ] **X-08 — GraphRAG / knowledge graph.** Heavy; not core.
- [ ] **X-09 — Podcast / audio-overview generation.** Competitor feature, not the mission.
- [ ] **X-10 — Dwell-time auto-capture of browsing** (RECAP-style) — privacy-sensitive, opt-in.
- [ ] **X-11 — Agentic workflows / tool-using agents / MCP server.**
- [ ] **X-12 — Content connectors (Slack, Notion, Confluence, Drive).**
- [ ] **X-13 — Billing / multi-tenant SaaS.**
- [ ] **X-14 — Load-testing harness.**
- [ ] **X-15 — At-rest database encryption (pgcrypto)** — evaluate with `F-SAFE-04`.

---

# SECTION D — Quick inventory checklist (for planning sprints)

**Must do first (Phase 0 / P0):**
`U-SEC-01,02,06` · `U-DATA-02` · `U-ARCH-01` · `U-DOC-01,02` · `U-TEST-03`

**Best UX wins (Phase 1 / P1):**
`U-UX-01,02,03,07,08` · `U-DATA-03,05` · `U-ING-05` · `U-RAG-03` ·
`F-UX-01,02,06,07` · `F-USR-01,02,04,06,07` · `F-SAFE-01,06`

**Quality & reliability (Phase 1–2 / P1):**
`U-SEC-05,07,08` · `U-DATA-01,04,06` · `U-ARCH-02` · `U-OPS-01` · `U-TEST-01,02` ·
`U-EXT-01,02` · `F-PLAT-01,02`

**Multilingual & content depth (Phase 2):**
`U-RAG-02,05` · `U-ING-01` · `F-PLAT-03,04` · `U-UX-09`

---

## Appendix A — New config keys (local-only)

```
BACKEND_HOST=127.0.0.1                 # loopback only (was 0.0.0.0)
ALLOWED_HOSTS=localhost,127.0.0.1      # Host header allowlist (rebinding defense)
ALLOW_EXTENSION_ORIGINS=true           # set false to reject chrome-extension:// calls
SECURITY_HEADERS_ENABLED=true
MAX_UPLOAD_MB=50                       # central body/upload cap
LOG_REDACT_PII=true
APP_LOCK_PASSPHRASE=                   # empty = no lock (optional, Phase 3)
BACKUP_DIR=./backups
```

## Appendix B — New endpoints (local-only, no auth)

```
GET  /api/version
GET  /api/system/status        consolidated health for the UI status page
POST /api/ingest/file          PDF/Office upload (Phase 2)
POST /api/admin/reindex-all     bulk re-embed with progress (local admin)
```

## Appendix C — Data-model changes (local-only)

```
documents.deleted_at        (soft delete / trash)
audit_log(id, action, target_type, target_id, meta, created_at)   # single-user recent-actions feed
documents.owner_id          (nullable, optional future seam — not used now)
```

## Appendix D — Definition of Done (applies to every item)

- [ ] Runs with **zero extra setup** in the default local mode (no account, no keys required).
- [ ] Binds **loopback only**; unreachable from other machines on the LAN.
- [ ] **Fully offline** with a local model; optional Gemini key works unchanged.
- [ ] Tests added/updated; `make check` green (backend + frontend + extension checks).
- [ ] No secret is logged or returned; `/api/config` stays masked.
- [ ] Documented in README + relevant guide; new config keys added to `.env.example`.
- [ ] Accessible (keyboard + screen-reader labels) for any UI change.
- [ ] UI assets load offline (no runtime CDN fonts/scripts).
