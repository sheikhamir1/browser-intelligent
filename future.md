# Browser Intelligence RAG — Local-First Improvement & Feature Roadmap

> **Status (2026-12-08): v1.0.0 released.** **Implementation complete.** `F-UX-16
> (Installable PWA)` was built and browser-verified and F-DEV-08's ephemeral E2E
> runner shipped — every roadmap item is now done or explicitly dropped. Everything
> below marked DROPPED was closed by user decision; Section C is a closed parking lot.
> **Scope decision (confirmed): LOCAL-ONLY.** This product is a personal, single-user,
> local-first tool. It runs on the user's own machine and is never exposed to the public
> internet. There is **no** accounts/sign-in/multi-user/VPS scope.
>
> Every change we make should trace back to an ID here (e.g. `U-SEC-01`).
> Written after a full read of the backend, frontend, extension, Docker files, tests and config.

---

## ▶ START HERE — the next session's queue (updated 2026-12-02)

**Pick up at the top of this list and work down. Each entry says where to resume.**

**Completed 2026-12-01/02 (do not redo — details in `tracker.md` §6):**
VS Code-style panel shell (sidebar/chat/library/lab, persisted + collapsible) · nav-only sidebar
with `ConversationsRail` · per-message sources rail (eye icon pins any answer's sources) ·
**chat streaming fixed** (StrictMode `unmountedRef` swallowed every `setPending`) · **layout
overflow fixed** (`<main>` lacked `min-h-0`, panels grew past the viewport) · product home page ·
logo everywhere · **multi-model config** (`OLLAMA_LLM_MODELS` etc. → `GET /api/providers/models`
catalog → per-request `model` override, verified live) · `ModelPicker` in Settings ·
backup/restore scripts (U-DATA-02) · README/STARTUP/tracker/docs refresh.

**Completed 2026-12-04 (CHAT-PRV-01/02/03 — details in `tracker.md` §3):** per-request
**provider + model picker in the chat composer**. `ChatRequest.provider` (gemini|ollama|offline)
+ `get_chat_model(provider=...)` let the backend answer a question with the *other* engine than
the server default (so if Gemini is down the user switches to Ollama for that question — and back);
`GET /api/providers/models` now advertises **both** engines with real availability + each engine's
models (`chat.arms`). The chat UI `ProviderModelControls` - two dropdowns: pick the provider, then that
provider's configured models only - is driven entirely by that backend catalog, so nothing is
hardcoded. Embeddings are untouched, so switching the chat engine never disturbs the vector space.

**Completed 2026-12-04 (CHAT-META-01):** corpus-**metadata** questions ("how many documents",
"which pages came from a URL", "what did I save recently", "ingestion status", "list my documents")
are answered from the document table (`corpus_meta.py`, `mode="meta"`) instead of RAG, because those
facts live in metadata, not page text - previously they always returned "not enough information".
Content questions still retrieve and answer with citations.

**Completed 2026-12-04 (ING-BATCH-01):** model-aware **batching + re-embed**. Embedding runs in
batches sized by the *embedding model in use* (`EmbeddingProvider.batch_size` - Gemini clamps near
its ≤100 API limit, Ollama caps small; the pipeline batches at that size); the *reranker* batch is
model-derived too (`RERANK_CROSS_ENCODER_BATCH` / `RERANK_LLM_CANDIDATES`). `GET /api/providers/models`
exposes a `batching` block, and `POST /api/documents/reindex` re-embeds the whole corpus in those
batches (roadmap **U-RAG-04**). Verified live on the 20-doc seed corpus (ollama/bge-m3@1024d, batch 7;
reranker ms-marco, batch 16).

**Completed 2026-12-04 (SPEECH-01/02 + UI-DIV-01):** chat **microphone → text**. A mic button in
the composer records a clip (MediaRecorder), sends it to `POST /api/chat/transcribe`, which calls Groq's
Whisper `whisper-large-v3`, and drops the transcript into the prompt — the red pulsing button toggles
recording. Key lives only in `.env` (`TRANSCRIBE_PROVIDER`/`GROQ_API_KEY`/...) and is never returned.
Also restored the permanent thin divider between the chat-history and the main chat column.

**Completed 2026-12-04 (CHAT-BADGE-01):** the transcript header now shows the engine/model that
*actually answered* (Gemini 3.5 flash-lite vs Llama, per request) instead of the conversation's stored
default. Root cause: the streaming `meta`/`done` frames only carried the answering model after the
assistant message was persisted, so the header silently fell back to the default. The model is now
emitted up-front on both frames and shown from the last answer.

**Completed 2026-12-05 (CHAT-MODEL-01):** Gemini 3.1 Flash-Lite is now the default chat
model and a first-class pick. `gemini-3.5-flash-lite` is returning 503 UNAVAILABLE
(high demand), so `.env`/`.env.example` set `GEMINI_LLM_MODEL` and `GEMINI_FAST_MODEL`
to `gemini-3.1-flash-lite` and list it first in `GEMINI_LLM_MODELS` (3.5, 2.5-flash,
flash-lite-latest and 2.5-pro stay selectable); the backend defaults match. While here,
fixed a latent config bug: the list settings were documented as comma-separated but
pydantic-settings JSON-decoded them before the CSV validator ran, so a plain
`GEMINI_LLM_MODELS=a,b` failed at import - the five list fields are now
`Annotated[list[str], NoDecode]`, so the readable CSV form works. Verified
`gemini-3.1-flash-lite` answers (HTTP 200); after restarting the API, both the live
catalog and the Vite proxy report it as current with 3.5 still offered.

**Completed 2026-12-05 (CHAT-HANDOFF-01):** the retrieval lab's chunk → "Ask about this
document" hand-off now answers. Under React StrictMode the chat hook's mount cleanup aborted the
in-flight request in the same tick (the stream `fetch` was issued already-aborted, so no
`/api/chat/stream` request ever left the client) and the second attempt was swallowed by the
one-at-a-time guard, leaving an empty "Writing the answer" bubble forever. The unmount abort is now
deferred one tick and cancelled by the immediate StrictMode remount (a real unmount still aborts),
and a stop before the first token shows "stopped before any output" instead of hanging. Regression
test mounts the hook in `<StrictMode>` and hands off a question from an effect.

**Completed 2026-12-05 (CHAT-SCOPE-01):** the retrieval lab can now send **only the
chunk(s) you pick**. Ticking a hit's checkbox (or clicking "Ask about this chunk") stores
the exact chunk ids as the scope; the backend fetches them by id and skips ranking, the
similarity floor, corpus-metadata shortcuts, whole-corpus summary mode and adaptive
routing, so the model cannot answer from the rest of the document or its own knowledge.
With nothing selected the old document/corpus behaviour is unchanged. The composer and
chat header say "asking N chunk(s)", and the retrieval preview uses the same ids. Verified
end-to-end through the Vite proxy: the outgoing `/api/chat/stream` body carried
`chunk_ids` (one selected id) and no `document_ids`.

**Completed 2026-12-08 (CHAT-PIN-01):** the chat bar now always names the engine that
will really answer. A stale `provider`/`model` pin in localStorage was overriding a moved
server default forever (and survived a refresh); it is now shown as a visible "override"
with a one-click "Use server default", cleared automatically when "Apply to this process"
changes the arm, and self-healed only when the backend provably cannot honour it (not while
the model catalog is still loading). The model catalog refreshes in 15s / on window focus and
is invalidated on a switch (was up to 60s stale), and `/api/config`'s `llm.fast_model` no
longer reports a Gemini model for the nvidia/openai arms (new `fast_model_name()` single
source). Details in `tracker.md`.

**Completed 2026-12-05 (SEARCH-TRIGGER-01 + RERANK-GPU-01):** the retrieval lab no
longer searches while you type. The query is held locally and submitted only by the
Search button or Enter (changing strategy/top_k/scope/rerank also no longer refetches);
two new `SearchPage` tests pin both the no-typing behaviour and the Enter path. The
Re-rank switch is labelled "Re-rank" (it drives the configured local cross-encoder
when `RERANKER_MODEL_PATH` is set, LLM listwise otherwise), defaults on from the backend
setting, and now always sends an explicit boolean, so "off" in the lab no longer falls back to the backend's
`ENABLE_RERANKING=true` default and rerank anyway - that hidden rerank was the ~0.7 s
CPU spike (and ~10 s on the first, cold, cross-encoder load). LLM listwise reranking
was implemented but broken (missing `get_chat_model`/`supports_extras` imports ->
`NameError`, silently swallowed); imports fixed, and the retriever now reports
"…returned no scores" instead of "applied" when a reranker yields nothing. GPU
diagnosis: embeddings (`bge-m3`) and chat (`llama3.2:1b`) already run 100% GPU via
Ollama; pgvector NN search is CPU-only by design but only ~12-55 ms on this corpus;
the cross-encoder was CPU because the pinned torch wheel is CPU-only. `RERANKER_DEVICE`
(`auto|cuda|cpu`) now selects a CUDA device when a CUDA torch build is installed, and
`backend/requirements-gpu.txt` documents that optional install. Verified live on a
third backend `:8003`: hybrid with rerank off = 77 ms total; vector with rerank on =
779 ms (725 ms cross-encoder). Frontend 147 passed, lint/build green; backend suite green.

**Completed 2026-12-04 (SEC-01):** security hardening. Central request-body/upload cap
(`MAX_UPLOAD_MB` → 413) and hardening response headers (lock-down CSP, nosniff,
X-Frame-Options, Referrer-Policy, Permissions-Policy, COOP/CORP); server-side
`sanitize_text` strips markup from every ingested `<title>`/og:title and derived title
(render path already `rehype-sanitize`, so this is defence-in-depth). U-SEC-02
(Host/Origin allowlist) was already shipped. 4 new tests; backend 231/0.

**Completed 2026-12-04 (RAG-OVR-01):** whole-corpus summaries now work. "Summarise everything in my
knowledge base" retrieves broadly (top_k ≥ 30) and answers with a synthesising `OVERVIEW_SYSTEM`
prompt, so it produces a one-paragraph overview of the library's breadth instead of the previous
"not enough information" refusal. Topic summaries ("summarise my saved pages on X") are untouched -
still scoped RAG.

**Queue — unfinished, in order:**

1. **F-UX-17 — Docs dock (DONE 2026-12-03).** A side panel listing the repo's
   root Markdown files (README, STARTUP, tracker, future, SECURITY) and rendering
   the selected one inside the app. Shipped as a dedicated `/docs` route
   (`DocsPage.jsx`): a resizable, collapsible file-list rail on wide screens
   (persisted via `useDefaultLayout`, Library-facets pattern) + a dropdown on
   narrow ones, content rendered with the shared `Markdown`. Backend
   `GET /api/docs` + `GET /api/docs/{name}` (`routers/docs.py`, `DOCS_DIR` config,
   repo root by default, path-traversal-safe). Verified: API 200, traversal 404,
   3 new tests green, lint/build clean. **Resume:** none — done.
2. **F-UX-01 — Command palette, Ctrl/⌘+K (DONE 2026-12-03).** `CommandPalette.jsx`
   (Radix Dialog, `mod+k`): grouped Navigate / Actions / Conversations, filter + ↑/↓/Enter,
   actions (new chat, save page, toggle theme, toggle sidebar). **Resume:** none — done.
3. **U-DOC-05 — "Which models are supported" reference prompt (DONE 2026-12-05).** Shipped as
   root `MODELS.md` (copy-paste prompt + per-arm tables + hard constraints, sourced from
   `config.py` defaults and `KNOWN_EMBEDDING_WIDTHS`), listed in the Docs dock, and linked
   from the Settings Models card ("Supported models" → `/docs?doc=MODELS.md`).
   **Resume:** none — done.
4. **Model badge check (DONE 2026-12-04).** Resolved by CHAT-BADGE-01: the chat header now
   shows the engine/model that actually answered (from the streamed `meta`/`done` frames), not
   the conversation's stored default — verified live for gemini-3.5-flash-lite and llama3.2:1b.
5. **Update the 2 ChatMessage tests (DONE).** The frontend suite is now 104/104 green across
   13 files (these were updated in an earlier session to assert the per-message sources rail).
   Stale note kept for traceability only.
   `src/components/chat/__tests__/ChatMessage.test.jsx` has 2 tests still asserting the OLD
   behaviour that the per-message sources rail replaced:
   - *"calls onCitation with the marker number when it is clicked"* — the callback is now
     `(message, number)` (it pins the message's sources first), so the assertion must
     expect two arguments;
   - *"lists the cited passage and its scores so a claim can be verified"* — the inline
     `<SourceList>` was removed on purpose; sources now live in the right rail, so the test
     should assert the eye button and an `onShowSources(message)` callback instead.
   Everything else is green: 94/96 tests, lint clean, build passes. **Fix these two, then re-run
   `npm test`.**
6. **Finish U-SEC-01's Docker half (DONE 2026-12-03).** Compose published ports are now
   prefixed with `127.0.0.1:` (postgres/api/frontend in `docker-compose.yml`, web in
   `docker-compose.prod.yml`). **Resume:** none — done.
5. **Then the roadmap below**, in this order: ~~F-UX-02 global search~~ **(DONE 2026-12-05 — the
   command palette server-searches documents + conversations in one box)**, ~~U-UX-01 first-run onboarding~~ **(DONE 2026-12-05 — 4-step setup wizard, auto-opens on an empty library, reopenable from Home)**, ~~U-DATA-05 + U-ING-05 bulk re-index with progress~~ **(DONE 2026-12-05 — one bulk
   call for the selection / whole corpus, confirm-first, jobs-pill progress)**, ~~U-DATA-03 + U-UX-07 soft-delete + undo toast~~ **(DONE 2026-12-06 — Trash with restore/permanent + Undo toast)**, ~~U-UX-03 state audit~~ **(DONE 2026-12-06 — Settings/Chat skeleton+error gaps fixed)**, ~~U-UX-04 a11y audits~~ **(DONE 2026-12-06 — skip link, mobile nav dialog trap/Esc/focus-return, drawer-tab arrows)**,
   then the approved implementation scope (user decisions 2026-12-06): Phase-1 stragglers in
   order (~~U-UX-02~~ DONE 2026-12-06 → ~~U-UX-06~~ DONE 2026-12-06 → ~~U-UX-08~~ DONE 2026-12-06 → ~~U-UX-09~~ DONE 2026-12-06 → ~~U-UX-10~~ DONE 2026-12-06 → ~~U-UX-11~~ DONE 2026-12-06), then Ingestion
   (~~U-ING-02~~ DONE 2026-12-06 → ~~U-ING-03~~ DONE 2026-12-06 → ~~U-ING-04~~ DONE 2026-12-06). ~~Security (U-SEC-01/03/05/09/10/11/13)~~ DONE 2026-12-06, ~~Data (U-DATA-01/04/06/07/08)~~ DONE 2026-12-06,
   ~~Architecture (U-ARCH-01..04)~~ DONE 2026-12-06, RAG quality (~~U-RAG-03~~ DONE 2026-12-06, ~~U-RAG-04~~ DONE 2026-12-06, ~~U-RAG-05~~ DROPPED 2026-12-06), ~~UX polish (U-UX-12/13/15/16/17/18)~~ DONE 2026-12-06,
   ~~Ops/testing (U-OPS-01/02/03, U-TEST-01, U-TEST-03)~~ DONE 2026-12-06 and ~~Extension/docs (U-EXT-01..04,
   U-DOC-01..04)~~ DONE 2026-12-06. DROPPED by user
   decision 2026-12-06: U-RAG-02 (multilingual FTS — English RAG is sufficient), U-RAG-05
   (multilingual embeddings preset — no multilingual RAG), U-ING-01
   (PDF/Office ingestion), U-TEST-02 (Playwright E2E).

**Port reference (corrected 2026-12-02):** dev frontend **5174** in Docker / **5173** native ·
API **8001** · prod nginx **3000** (prod only) · Postgres **5434** (Docker, never published on
all interfaces) · Ollama **11434**.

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

- [x] **U-SEC-01 — Bind loopback by default.** `BACKEND_HOST` already defaults to
      `127.0.0.1` in `backend/app/core/config.py` (done). **Remaining:** publish the Docker
      ports on the loopback interface explicitly instead of every interface —
      dev: `127.0.0.1:${BACKEND_PORT:-8001}:8001` (API) and
      `127.0.0.1:${FRONTEND_PORT:-5174}:5174` (Vite; the *native* frontend is 5173);
      prod: `127.0.0.1:${WEB_PORT:-3000}:3000` (nginx — 3000 is the **prod** web port only)
      and `127.0.0.1:8001:8001`; Postgres is never published (local dababase only,
      `127.0.0.1:5434:5432` at most). **P0 · S · Phase 0.**
      Accept: the API and DB are unreachable from another machine on the LAN. *Done 2026-12-06 ? verified loopback defaults (backend host + all compose ports 127.0.0.1-bound) with regression test.*
- [x] **U-SEC-02 — `Host`/`Origin` allowlist middleware (DNS-rebinding / CSRF defense).** *Done — see SEC-01.*
      Accept only `localhost`/`127.0.0.1` in `Host`; allow only the configured web origins and
      (optionally) the known extension id. Reject others with 403. **P0 · S · Phase 0.**
- [x] **U-SEC-03 — Narrow the extension CORS wildcard.** `chrome-extension://.*` is currently
      allowed for every extension. Keep it only if you use the extension, and document it; a
      config flag to disable it. *Done 2026-12-06 ? CORS_ALLOW_CHROME_EXTENSIONS flag governs the extension wildcard (startup warning when on); tested both states.* **P1 · S · Phase 0.**
- [x] **U-SEC-04 — Security response headers.** *Done 2026-12-04 — see SEC-01.* CSP, `X-Content-Type-Options: nosniff`,
      `X-Frame-Options: DENY` (or CSP frame-ancestors), `Referrer-Policy`, `Permissions-Policy`.
      (No HSTS — that is a server-only concern.) **P1 · S · Phase 0.**
- [x] **U-SEC-05 — SSRF hardening.** The guard is string/host-based: also reject redirects to
      private ranges, resolve DNS then re-check (rebinding), allow only http/https, cap redirects.
      Keep `ALLOW_PRIVATE_URLS=false` default. *Done 2026-12-06 ? manual redirect following with per-hop scheme/private/DNS-resolution validation in the fetcher.* **P1 · M · Phase 1.**
- [x] **U-SEC-06 — Stored-XSS defense.** *Done 2026-12-04 (server title sanitisation + already-sanitised render path) — see SEC-01.* Sanitize ingested HTML/text and page titles server-side;
      keep `rehype-sanitize` on every render path (confirm the preview drawer too). **P0 · S · Phase 0.**
- [x] **U-SEC-07 — Central body/upload size limits.** *Done 2026-12-04 (`MAX_UPLOAD_MB` → 413) — see SEC-01.* Enforce max bytes on multipart and JSON
      bodies centrally, not only `MAX_HTML_CHARS`. **P1 · S · Phase 1.**
- [x] **U-SEC-08 — No secrets/PII in logs.** *Redaction shipped; message-text redaction closed 2026-12-04 — see SEC-01.* Audit `log_data(...)` calls; ensure API keys and
      tokens never print, and full page URLs can be redacted in production. **P1 · S · Phase 0.**
- [x] **U-SEC-09 — Error output.** Confirm stack traces never leak to the browser; keep the
      structured error envelope. *Done 2026-12-06 ? structured error envelope verified leak-free (no tracebacks) by test.* **P1 · S · Phase 0.**
- [x] **U-SEC-10 — Harmless cleanup.** Remove the duplicated/orphaned docstring in
      `embedding/service._looks_unreachable`. *Done 2026-12-06 ? merged duplicated docstring in embedding.service._looks_unreachable.* **P2 · S · Phase 0.**
- [x] **U-SEC-11 — Local Postgres credentials.** Defaults to `postgres/postgres`. Even on
      loopback, set a random password in the local `.env` (cheap hygiene). *Done 2026-12-06 ? weak/default Postgres password detected at startup (Settings.postgres_password_is_weak) with rotation guidance in .env.example; live DB password not rotated automatically.* **P2 · S · Phase 1.**
- [x] **U-SEC-12 — Loopback guard rail.** *Done 2026-12-04 (loud startup warning on non-loopback BACKEND_HOST) — see SEC-01.* If someone sets a non-loopback `BACKEND_HOST`, log a
      loud startup warning ("this exposes your corpus to the network — local-only expects
      127.0.0.1"). **P2 · S · Phase 0.**
- [x] **U-SEC-13 (OPTIONAL) — App-lock passphrase.** A single local passphrase gate for shared
      laptops. Empty = off. Not authentication, just a lock screen. **P3 · S · Phase 3.**
 *Done 2026-12-06 ? optional APP_LOCK_PASSPHRASE gate: middleware + /api/auth/unlock + lock screen (off by default).*
## A2. Data, storage & durability

- [x] **U-DATA-01 — Schema migrations (Alembic).** Today schema is `create_all` in `init_db`.
      Add versioned migrations so upgrades don't require dropping data. *Done 2026-12-06 ? versioned migration runner (schema_migrations) in init_db; step 1 = deleted_at column. Lightweight runner, not the Alembic library.* **P1 · L · Phase 2.**
- [x] **U-DATA-02 — Backup / restore.** `scripts/backup.ps1` + `backup.sh` (pg_dump inside the
      container, timestamped custom-format dumps into `backups/`, retention via `-Keep`/arg) and
      `scripts/restore.ps1` + `restore.sh` (pre-restore safety dump, confirmation gate,
      row-count self-verification, rollback hint). Documented in README → Backups.
      Verified live: dump → restore → `documents=2 chunks=2`, pg_restore exit 0, backend pool
      recovered without a restart. **P0 · S · Phase 1.**
- [x] **U-DATA-03 — Soft-delete + undo.** *Done 2026-12-06 — `deleted_at` trash (init_db
      migration for existing DBs), soft-by-default deletes with restore/permanent endpoints,
      trashed docs excluded from list/search/retrieval/stats, re-saving a trashed URL
      resurrects it. Delete/restore handlers commit before responding so immediate
      follow-up reads cannot race the teardown commit.* **P1 · M · Phase 1.**
- [x] **U-DATA-04 — Whole-corpus export/import.** Only per-conversation export exists. Add a
      full export (JSONL/Markdown zip) and import. *Done 2026-12-06 ? GET /api/documents/export + POST /import (chunk text, no embeddings; import re-embeds) with Library buttons.* **P1 · M · Phase 2.**
- [x] **U-DATA-05 — Stale vector-space remediation UI.** *Done 2026-12-05 — Settings stale
      banner now runs a real one-click whole-corpus re-embed (`POST /api/documents/reindex`,
      no ids) with the jobs pill + Library rows as the progress surface.* **P1 · M · Phase 1.**
- [x] **U-DATA-06 — Duplicate URL handling.** Re-saving the same URL should update/dedupe, not
      create a second document silently. *Done 2026-12-06 ? cross-URL content-hash dedupe in upsert (refresh in place, resurrects trashed); regression tests.* **P1 · M · Phase 1.**
- [x] **U-DATA-07 — Local data deletion / retention.** "Delete all my data" and a retention
      policy for jobs/logs. *Done 2026-12-06 ? guarded POST /documents/delete-all (confirm; soft default, permanent opt-in) + Settings danger zone; terminal-job retention cleanup at startup (JOB_RETENTION_DAYS, default 90).* Permanent erase now also wipes chat conversations/messages (previously documents only) and reports their counts — user-reported 2026-12-08. **P2 · S · Phase 2.**
- [x] **U-DATA-08 — Durability of in-flight jobs.** A crash mid-import loses jobs; surface an
      "interrupted, will retry" state (optional durable queue is Phase 3 / Section C).
      **P2 · M · Phase 2.**
 *Done 2026-12-06 ? interrupted jobs re-queue and resume on startup instead of failing (queued-job reschedule in lifespan).*
## A3. Reliability & architecture correctness

- [x] **U-ARCH-01 — Document the single-worker requirement.** In-flight tasks live in a module
      set, the embedding provider is a process singleton, throttling is per-process. State
      "run 1 worker" in the README and the startup log. *Done 2026-12-06 ? single-worker requirement documented in README + startup log (workers=1).* **P0 · S · Phase 0.**
- [x] **U-ARCH-02 — Runtime settings mutation race.** `/api/providers` POST mutates a
      `lru_cache`d `Settings` object read everywhere; make provider switching atomic
      (per-request resolution or a lock). *Done 2026-12-06 ? provider switches serialized under an asyncio lock (validate/probe/apply/reset atomic).* **P1 · M · Phase 1.**
- [x] **U-ARCH-03 — Provider singleton reset under load.** `reset_embedding_provider()` during
      an active ingest needs a safe handoff. *Done 2026-12-06 ? embedding singleton create/reset under a threading lock; in-flight calls keep their instance.* **P2 · M · Phase 2.**
- [x] **U-ARCH-04 — Shutdown drain.** The 10s drain can abandon jobs; make the interrupted state
      explicit and recoverable. **P2 · S · Phase 1.**
 *Done 2026-12-06 ? shutdown drain timeout requeues running jobs (pending) for resume on next start.*
## A4. Retrieval quality

- [x] **U-RAG-01 — Optional local cross-encoder reranker.** Shipped (tracker RER-00/01/02):
      `ms-marco-MiniLM-L12-v2` in `reranker_models/`, preferred by `retrieve()` when
      `RERANKER_MODEL_PATH` is set; weights git-ignored. **P1 · M · Phase 3.**
- [ ] **U-RAG-02 — Keyword arm is English-hardcoded. DROPPED 2026-12-06 (user decision: English RAG is sufficient for this deployment).** `to_tsvector('english')` + English
      stopwords. Add language-aware FTS and a `simple`/trigram fallback so Arabic/Urdu/Chinese
      keyword search works. **P1 · L · Phase 2.**
- [x] **U-RAG-03 — Surface weak answers.** *Done (verified 2026-12-06) — backend
      ``low_confidence`` (similarity floor dropped every candidate) rides the
      debug payload into a warn badge on the answer ("low confidence" + tooltip)
      instead of pretending the answer is grounded. Pinned by ChatMessage test.*
      **P1 · S · Phase 1.**
- [x] **U-RAG-04 — Optional query expansion / HyDE** for vague questions (opt-in).
      *Done 2026-12-06 ? opt-in HyDE (chains.hyde_query + vector_query in retrieve; lab toggle + chat override, default off).* **P2 · M · Phase 3.**
- [x] **U-RAG-06 — Adaptive routing (LLM router).** The model decides per question:
      `retrieve` / `direct` / `clarify`, with a greeting fast-path. Shipped 2026-12-03
      (`chains.route_query`, `service._prepare`, `enable_adaptive_routing`, Settings
      toggle). Fixes the "greeting → garbage RAG wall" bug. **P1 · M · Phase 1.**
- [ ] **U-RAG-05 — Multilingual embeddings preset. DROPPED 2026-12-06 (user decision: no multilingual RAG support; the incumbent BGE-M3 already covers the deployment's needs).** Add a documented BGE-M3 / multilingual-e5
      option (works locally via Ollama) for Urdu/Arabic/Chinese. **P1 · M · Phase 2.**

## A5. Ingestion coverage

- [ ] **U-ING-01 — PDF / Office ingestion. DROPPED 2026-12-06 (user decision).** `/api/ingest/url` rejects non-HTML and the
      extension can't read PDF viewers. Add file upload + PDF/Office text extraction.
      **P1 · L · Phase 2.**
- [x] **U-ING-02 — JS-rendered / SPA / login pages** save thin content. Keep the clear error;
      add an optional headless-render path later. *Done 2026-12-06 ? JS-shell detection in fetcher + optional Playwright render (INGEST_RENDER_JS); clear extension/install error otherwise. Live-verified rendered SPA ingest.* **P2 · L · Phase 3.**
- [x] **U-ING-03 — YouTube / media transcripts** not captured. Add URL → transcript ingest.
      *Done 2026-12-06 ? YouTube transcript ingestion via youtube-transcript-api (timedtext scrape fallback). Live-verified end-to-end.* **P2 · M · Phase 3.**
- [x] **U-ING-04 — Ingestion progress is poll-only.** Add a live status stream/push so users
      don't refresh. *Done 2026-12-06 ? GET /api/ingest/jobs/stream SSE; useJobWatcher prefers stream with polling fallback.* **P2 · M · Phase 2.**
- [x] **U-ING-05 — Bulk reindex UX.** *Done 2026-12-05 — Library selection re-indexes via one
      bulk call (`POST /api/documents/reindex` with `ids`, confirm step first) instead of
      N single requests; "Re-index all" button for the whole corpus.* **P1 · M · Phase 1.**

## A6. Frontend / UX correctness

- [x] **U-UX-01 — First-run onboarding.** *Done 2026-12-05 — 4-step wizard in the app shell
      (connection health check → provider pick applied via the providers API → inline save
      up to 3 pages with embedding explained → first question handed to Chat). Auto-opens
      once for an empty, never-dismissed library; reopenable from the Home hero
      ("Run setup guide").* **P1 · M · Phase 1.**
- [x] **U-UX-02 — Offline/lexical embeddings warning is log-only.** *Done 2026-12-06 —
      persistent shell banner (`OfflineEmbeddingBanner`) whenever the embedding arm is the
      local hashed fallback (provider or vector space), with a Settings shortcut and a
      session dismiss. Hidden for real providers (Ollama BGE-M3 / Gemini).* **P1 · S · Phase 1.**
- [x] **U-UX-03 — State audit.** *Done 2026-12-06 — audited Library/Chat/Search/Dashboard/
      Settings/Docs/Home + preview drawer; Library/Search/Dashboard/Docs/drawer/rail already
      had skeleton+empty+error/retry. Gaps fixed: ProviderMatrix & ModelPicker now skeleton
      while loading and ErrorState+retry on first-load failure (were defaulted controls /
      bare error text); Chat shows ErrorState+retry when a conversation fails to load
      (was misleading empty starters); Settings server-defaults skeleton/error/retry.*
      **P1 · M · Phase 1.**
- [x] **U-UX-04 — Accessibility pass.** *Done 2026-12-04 (THEME-01..04, VIS-02) + completed
      2026-12-06 (keyboard/focus audit).*
      Reduced-motion is now honoured by every decorative animation (aurora, hero glows, entrance
      rises, sheen, nav indicator) through one consolidated rule; the theme picker is a real
      `aria-pressed` button group; the sidebar exposes `aria-current="page"`; Contrast theme is
      AAA-verified numerically (14.45–21:1). Keyboard/focus audit done: skip link to
      `#main-content`; mobile navigation is now a Radix dialog (focus trap, Esc, focus return);
      shared Modal/Drawer + command palette explicitly capture and restore focus on close
      (controlled opens have no Radix Trigger); preview-drawer tabs use roving tabindex with
      Left/Right/Home/End. **P1 · M · Phase 1.**
- [x] **U-UX-14 — Five themes + a real type system.** *Done 2026-12-04 (THEME-01..04, TYPE-01).*
      Daylight / Midnight / Contrast / Neon / Ember, all 31 tokens each, contrast-audited, with a
      picker in the header and Settings. Display face (Space Grotesk) + tokenised type scale; the
      broken `@font-face` that had been silently falling back to system-ui is fixed.
      **P1 · M · Phase 1.**
- [x] **U-UX-15 — Per-theme asset tuning.** The logo SVG and favicons are single-colour and read
      fine in all five themes, but the brand mark could pick up `--brand` per theme (Neon violet,
      Ember orange) for a stronger identity. *Done 2026-12-06 ? logo mark gradients/strokes now use var(--brand)/var(--accent) so the mark follows the theme.* **P3 · S · Phase 3.**
- [x] **U-UX-16 — Theme-aware chart palette.** No charts exist yet; when dashboard trend charts are
      added (U-VIS-*), build the series palette per theme rather than inverting a light palette
      (dark-first data-viz). *Done 2026-12-06 ? per-theme --chart-1..5 tokens in index.css + lib/chartPalette.js accessor for future charts.* **P2 · S · Phase 3.**
- [x] **U-UX-17 — Pick a direction from `/design-lab` and promote it.** Three directions are
      rendered live (UI-LAB-01): A Linear precision, B Geist console, C Editorial bold. Once chosen,
      promote the winner's `.dir-*` variables into the real theme blocks and apply it to the shell.
      Current recommendation: **B for app chrome + C for landing/empty states** (quiet tool,
      expressive marketing - what modern SaaS actually ships). Then delete the dev route or gate it
      behind a build flag so it is not shipped. *Done 2026-12-06 ? decision recorded (B chrome + C landing/empty); /design-lab route gated off unless VITE_ENABLE_DESIGN_LAB=true.* **P1 · M · Phase 1.**
- [x] **U-UX-18 — Reference capture for design review.** Dribbble and similar galleries block
      automated fetching (AWS WAF). If visual references are needed again, capture them manually
      into `docs/reference/` rather than relying on a fetch tool. *Done 2026-12-06 ? docs/reference/README.md indexes captures + manual capture guidance.* **P3 · S · Phase 3.**
- [x] **U-UX-05 — Responsive layout.** *Partially done 2026-12-04 (UI-RAIL-01/02, UI-HDR-01/02/03,
      UI-VIS-01) — see `tracker.md`.* The citation rail's metric rows no longer overlap at
      `RAIL_MIN` (14rem) because they stack instead of wrapping fixed-width meters; every top bar
      (sidebar identity, page `Header`, and the History/Sources/Tags/Scope/Files rails) now shares
      one `h-14` token via `PanelHeader`, so the rules line up at any panel width; the duplicate
      "Add page" buttons are gone (one global "New page" in `Header`). The home route now carries its
      own `h-14` landing bar (`HomeTopBar`, UI-HDR-04/05) so it too has a theme switch, a health chip
      and a mobile nav toggle, and its top edge lines up with the rail beside it. The responsive pass is complete (decided 2026-12-08): the shell, rails and Library/transcript behave from phone width up through small-laptop.
      **P2 · M · Phase 2.**
- [x] **U-UX-12 — Panel resize behaviour below the rail minimums.** The rails can be dragged to
      14rem, where source cards are cramped even with stacked metrics. Consider raising
      `RAIL_MIN`/`HISTORY_MIN`, or collapsing a rail to an icon stub below ~16rem.
      *Done 2026-12-06 ? rail/panel minimums raised (history/source 14->16rem, docs/library facets/search scope up).* **P2 · S · Phase 2.**
- [x] **U-UX-13 — Score semantics in the UI.** Keyword (BM25-ish) and rerank (logit) are now shown
      as a normalised bar + ordinal rank rather than a percentage (UI-RAIL-02). A follow-up could
      label them explicitly ("relative to best match", "position after rerank") on hover only, so
      the cards stay quiet. *Done 2026-12-06 ? score tooltips on lab hits (cosine vs relative keyword vs fusion vs rerank logit); rail meters already hinted.* **P3 · S · Phase 2.**
- [x] **U-UX-06 — Global 404 / offline / server-unreachable pages.** *Done 2026-12-06 ? NotFoundPage (path + exits) and OfflinePage swapped in on health-probe failure with Try again.* **P2 · S · Phase 1.**
- [x] **U-UX-07 — Destructive-action confirmation + undo.** *Done 2026-12-06 — Library deletes
      confirm first, land in Trash with an Undo toast action, and the Trash view offers
      Restore / Delete permanently (permanent re-confirms with cannot-be-undone copy).*
      **P1 · S · Phase 1.**
- [x] **U-UX-08 — Settings clarity.** Keep the 3 ownership levels (interface / per-browser /
      server) but rewrite copy so a non-technical user understands what is saved where.
      *Done 2026-12-06 ? Where-settings-live explainer card (browser / this run / .env lifetimes).* **P1 · S · Phase 1.**
- [x] **U-UX-09 — i18n + RTL (Arabic/Urdu).** Extract strings, add language switch, RTL layout.
      *Done 2026-12-06 ? EN/AR shell i18n (sidebar, search, skip link, banners) + dir=rtl switching; page bodies remain English.* **P2 · L · Phase 3.**
- [x] **U-UX-10 — Fully offline UI assets.** No remote/CDN fonts or scripts at runtime.
      *Done 2026-12-06 ? fonts self-hosted via Fontsource; zero remote UI assets (verified in build output).* **P2 · S · Phase 1.**
- [x] **U-UX-11 — Consistent toast/undo system.** **P2 · S · Phase 1.**
 *Done 2026-12-06 ? lib/toast.js helpers incl. toastWithUndo, adopted across mutation hooks/Library/Settings/onboarding.*
## A7. Observability & local operations

- [x] **U-OPS-01 — In-app System/Status page.** Surface `/api/health` checks (DB, LLM,
      embeddings, vector-space status) in the UI. *Done 2026-12-06 ? /status page (health checks, corpus tiles, vector space) in sidebar + palette.* **P1 · S · Phase 2.**
- [x] **U-OPS-02 — Recent-actions feed** (local audit of deletes/reindex/bulk), single-user.
      *Done 2026-12-06 ? durable audit_events feed (deletes/restores/re-index/import) on the Status page.* **P2 · M · Phase 2.**
- [x] **U-OPS-03 — Optional metrics endpoint** (Prometheus-style) for power users.
      *Done 2026-12-06 ? GET /api/metrics Prometheus-text counters (documents/chunks/jobs/trashed/uptime).* **P3 · M · Phase 3.**
- [x] **U-OPS-04 — Health badge refresh must bypass the probe cache.** The badge's
      refresh button hit the same 20s-cached `/api/health` (plus the 10s Ollama daemon
      cache), so a just-started Ollama kept showing a stale error until the TTL expired
      (looked like "only a page reload works"). Fixed 2026-12-03: `GET /api/health?fresh=true`
      clears both caches and probes live; the badge uses it. **P2 · S · Phase 1.**

## A8. Testing & CI

- [x] **U-TEST-01 — Regression tests for the new local guards** (loopback bind, Host/Origin
      rejection, SSRF block, sanitization, size limits). *Done 2026-12-06 ? guard regression suite (host guard, size cap, sanitization) + loopback/SSRF coverage in sibling suites.* **P1 · M · Phase 1.**
- [ ] **U-TEST-02 — End-to-end tests (Playwright). DROPPED 2026-12-06 (user decision).** Extension save → library → ask → citation
      opens. **P1 · L · Phase 2.**
- [x] **U-TEST-03 — CI workflow.** `make check`/`check_*` scripts exist; add a real CI file.
      **P1 · S · Phase 0.**
 *Done 2026-12-06 ? GitHub Actions CI (backend pytest vs pgvector service + frontend lint/test/build).*
## A9. Chrome extension polish

- [x] **U-EXT-01 — Minimize permissions.** `host_permissions` is `<all_urls>`/`file:///*`.
      Keep the required scope but document it; add optional per-site allow/deny.
      *Done 2026-12-06 ? manifest host_permissions narrowed (file:// dropped); per-permission justification documented in extension README.* **P1 · S · Phase 1.**
- [x] **U-EXT-02 — Connection test in the options page** ("connected to <server> / v…").
      *Done 2026-12-06 ? options-page connection test verified present and wired via worker TEST_CONNECTION.* **P1 · S · Phase 1.**
- [x] **U-EXT-03 — "Never save this site" list** (privacy). *Done 2026-12-06 ? never-save host list (options + worker enforcement incl. bulk skip), node-tested matcher.* **P2 · S · Phase 2.**
- [x] **U-EXT-04 — Store packaging + privacy policy** if you ever publish it. **P3 · M · Phase 3.**
 *Done 2026-12-06 ? PRIVACY.md + scripts/package-extension.ps1 store packaging.*
## A10. Documentation

- [x] **U-DOC-01 — State the single-worker constraint** in README (currently omitted).
      *Done 2026-12-06 ? single-worker constraint documented in README (see U-ARCH-01).* **P1 · S · Phase 0.**
- [x] **U-DOC-02 — `SECURITY.md` with the local threat model** (what local-only protects
      against and what it doesn't). *Done 2026-12-06 ? SECURITY.md expanded (threat model, egress, credential hygiene, app-lock, reporting).* **P0 · S · Phase 0.**
- [x] **U-DOC-03 — Local deployment guide** (bind loopback, run offline with Ollama, backups).
      *Done 2026-12-06 ? DEPLOYMENT.md (native/Docker/offline modes, backups, ports, operations notes).* **P1 · S · Phase 1.**
- [x] **U-DOC-04 — Architecture diagram + data-flow** (ingest → chunk → embed → retrieve →
      answer). *Done 2026-12-06 ? ARCHITECTURE.md (system map, data flow, key decisions, failure behaviour).* **P2 · S · Phase 1.**
- [x] **U-DOC-05 — "Which models are supported" reference prompt.** *Done 2026-12-05 — root
      `MODELS.md` (from `config.py` defaults + `KNOWN_EMBEDDING_WIDTHS`), Docs-dock listed,
      linked from Settings → Models.* **P1 · S · Phase 1.**

---

# SECTION B — NEW FEATURES (proposed additions)

## B1. User experience

- [x] **F-UX-01 — Command palette (Ctrl/⌘+K).** Jump to pages, search, ask, create.
      **P1 · M · Phase 1.**
- [x] **F-UX-17 — Docs dock.** A resizable rail listing the repository's root Markdown
      files (README, STARTUP, tracker, future, SECURITY) and rendering the selected one
      inside the app, so the full spec is readable without opening an editor. The user is
      a developer reading this repo before shipping it to GitHub; the doc surface should
      be in the product. Pattern to copy: the Library's tags facets rail. **P2 · M · Phase 1.**
- [x] **F-UX-02 — Global search** across documents **and** conversations in one box. *Done
      2026-12-05 — the Ctrl+K palette server-searches documents (title/URL/site/tags) and
      conversations (`q` on the existing list endpoints) alongside Navigate/Actions;
      document hits open the Library drawer at the document; top bars carry a Search button with the Ctrl+K hint.* **P1 · M · Phase 1.**
- [x] **F-UX-03 — Collections / folders** for saved pages (beyond tags). **P1 · M · Phase 2.**
- [x] **F-UX-04 — Saved views / saved filters.** **P2 · M · Phase 2.**
- [x] **F-UX-05 — Drag-and-drop file/PDF dropzone.** **P1 · M · Phase 2.**
- [x] **F-UX-06 — Citation hover-preview** (peek the passage without leaving chat).
      **P1 · S · Phase 1.**
- [x] **F-UX-07 — Highlight the matched passage** when a citation opens (scroll to text).
      **P1 · M · Phase 1.**
- [x] **F-UX-08 — Answer feedback (👍/👎 + "wrong citation").** Feeds a local quality loop.
      **P1 · M · Phase 2.**
- [x] **F-UX-09 — Suggested follow-up questions** after an answer. **P2 · S · Phase 2.**
- [x] **F-UX-10 — Star / favorite documents** + "starred first" sort. **P2 · S · Phase 1.**
- [x] **F-UX-11 — Export an answer** as Markdown/PDF. **P1 · S · Phase 2.**
- [x] **F-UX-12 — Reading mode** (clean, distraction-free view of a saved page). **P2 · M · Phase 3.**
- [x] **F-UX-13 — Dark / light / system theme toggle** (verify + persist). **P2 · S · Phase 1.**
- [x] **F-UX-14 — Keyboard shortcut cheat-sheet (press `?`).** **P2 · S · Phase 1.**
- [x] **F-UX-15 — Activity/timeline feed** of recent saves/imports/answers. **P2 · M · Phase 2.**
- [x] **F-UX-16 — Installable PWA** (offline app shell + add-to-homescreen). **P2 · M · Phase 3.**
      *Done 2026-12-07 — `public/manifest.webmanifest` (standalone, `/` scope, `#070b14`
      Midnight theme/background, 192/512 any + 512 maskable icons) + hand-written
      `public/sw.js` (no build plugin): versioned shell cache discovered from the
      served HTML (hashed JS/CSS/fonts), skipWaiting + claim, old caches pruned,
      navigations network-first → cached shell offline, static assets cache-first;
      **`/api/*` bypassed entirely** (never stale, never buffered SSE) along with
      Vite dev paths. Registration is production-only (`src/lib/pwa.js` on
      `window load`) so `npm run dev` keeps HMR. nginx serves `/sw.js` `no-cache`
      (so the immutable-asset regex cannot pin a stale worker) and the manifest as
      `application/manifest+json`. Browser-verified in Chromium 17/17: SW active at
      root scope, 69 shell entries precached (woff2-only fonts), manifest valid + icons 200,
      offline reload **and** offline deep-links open the shell, offline `/api` is
      a genuine network error, online flows unaffected, no console errors. A
      post-review hardening pass (shell-only navigation re-cache, bounded-parallel
      install, font-URL resolution, nginx security headers on both new locations,
      drift-guard tests) is regression-proven in-browser — see tracker.md. Also
      refreshed the product mark (see UI-LOGO-01 in tracker.md), whose geometry
      the PWA icons are rasterized from.*

## B2. Safety & privacy for a local user (no auth)

- [x] **F-SAFE-01 — Clear local-only status badge** in the header ("Local • offline • not
      exposed"). **P1 · S · Phase 1.**
- [x] **F-SAFE-02 — "Incognito" / do-not-save site list** (also in the extension).
      **P2 · S · Phase 2.**
- [x] **F-SAFE-03 — One-click data export-all + delete-all.** **P1 · M · Phase 2.**
- [x] **F-SAFE-04 — Optional encrypted local export** (passphrase-protected zip).
      **P2 · M · Phase 3.**
- [x] **F-SAFE-05 — Secrets sanity check at startup** (warn if `.env` is world-readable or still
      has the example key). **P2 · S · Phase 1.**
- [x] **F-SAFE-06 — Connection/health self-check screen** ("DB ok, embeddings ok, LLM ok").
      Ties to `U-OPS-01`. **P1 · S · Phase 2.**

## B3. Normal (non-technical) user

- [x] **F-USR-01 — Guided first-run** ("Save your first page" → "Ask your first question").
      **P1 · M · Phase 1.**
- [x] **F-USR-02 — Human-readable job status** (Queued → Reading → Embedding → Ready/Failed
      with plain-language retry). **P1 · M · Phase 1.**
- [x] **F-USR-03 — Glossary / help tooltips** ("What is an embedding? Why re-index?").
      **P2 · S · Phase 1.**
- [x] **F-USR-04 — One-click "Re-index everything" with progress** (ties to `U-DATA-05`).
      *Done 2026-12-05 via U-DATA-05/U-ING-05.* **P1 · M · Phase 1.**
- [x] **F-USR-05 — Import browser bookmarks / exported HTML.** **P1 · M · Phase 2.**
- [x] **F-USR-06 — Sample/demo dataset** so the empty app isn't confusing. **P1 · S · Phase 1.**
- [x] **F-USR-07 — Friendly error messages** with a "how to fix" line. **P1 · M · Phase 1.**
- [x] **F-USR-08 — Finish-notification for large imports** (local toast). **P2 · S · Phase 2.**
- [x] **F-USR-09 — Clear "offline vs online (Gemini)" indicator** in the header.
      **P2 · S · Phase 2.**

## B4. Developer / power user (local)

- [x] **F-DEV-01 — Local API documented (OpenAPI) + `/api/version`.** **P1 · S · Phase 1.**
- [x] **F-DEV-02 — Bulk ingest API with status.** **P1 · M · Phase 2.**
- [ ] **F-DEV-03 — Pluggable extractors / hooks** (custom cleaners, custom chunkers).
      **P2 · L · Phase 3.** DROPPED 2026-12-06 (user decision: built-in pipeline stays the
      only ingestion path in this version; revisit only if a specific site/format demands it).
- [ ] **F-DEV-04 — Compose profiles**: `local` and `offline` (one file, chosen profile).
      **P1 · S · Phase 1.** DROPPED 2026-12-06 (user decision: existing dev/prod/local compose
      files are sufficient; profiles deferred to a later version).
- [ ] **F-DEV-05 — Seed / reset commands** (`make seed`, `make reset`). **P2 · S · Phase 1.**
      DROPPED 2026-12-06 (user decision: the in-app sample dataset load/remove via F-USR-06
      covers the need; no CLI seed/reset commands).
- [x] **F-DEV-06 — curl / SDK snippets** for the extension and scripts. **P2 · S · Phase 2.**
- [x] **F-DEV-07 — Opt-in local webhooks** (ingest-complete) for personal automation.
      **P3 · M · Phase 3.**
- [x] **F-DEV-08 — Ephemeral Docker E2E environment (one-click, self-destructing).**
      Shipped 2026-12-07. One command (`backend\venv\Scripts\python.exe scripts\e2e.py`)
      brings up a fully isolated stack, seeds data through the real API, runs Playwright
      end-to-end tests in a real browser, emits a report, and destroys everything
      (`end-to-end-testing.md` is the manual reproduction path). Flags: `--seed N`,
      `--headed`, `--keep-alive`, `--skip-browser`. Design (as built):
      - `docker-compose.e2e.yml` with its **own compose project name, volume, and database
        name** (`browser_intelligence_e2e`) — never shares the prod stack's `pgdata` volume,
        so `down -v` physically cannot touch production data. Loopback ports that don't
        clash with prod (e.g. API 18001), following the increment-if-busy port rule.
      - Mock data: a generator producing **20–30 varied documents** (parameterised,
        default 25 — sized so a full run finishes in a genuine 5–10 minutes, not a
        marathon), ingested **through the API** (real fetch-simulation → chunking →
        jobs → embeddings), not direct DB inserts — the pipeline itself is under test.
      - Embedding profiles: **fast** (default, `EMBEDDING_PROVIDER=local` hash vectors —
        deterministic, 25 docs ingested in well under a minute) and **real**
        (manual/nightly profile with an `ollama` service in the same compose file, true
        bge-m3 vectors, several minutes).
      - Playwright flows: library loads → collection create/move/copy → file dropzone →
        bookmark import → ask with citations + highlight → feedback persists → never-save
        blocks → encrypted export round-trip → activity feed → settings security cards.
      - Report: Playwright HTML report + JUnit XML + failure screenshots kept in
        `e2e-report/` after teardown; exit code propagates success/failure.
      - Lifecycle safety: runner uses try/finally so `docker compose -p <e2e-project> down -v
        --remove-orphans` runs even when tests fail; prod containers/volumes are never named
        or referenced. **P2 · L · Phase 2.** (Build order agreed 2026-12-06: fast profile
        first, real-Ollama profile second.)
      - **How it will be built (agreed design, 2026-12-06):** (1) `docker-compose.e2e.yml`
        reuses the existing prod images/entrypoints but with project name `bi-e2e`, its own
        pgvector block, own volume, `POSTGRES_DB=browser_intelligence_e2e`, loopback-only
        ports (API 18001 / frontend 15174, increment-if-busy); the running production stack
        (:8001/:5174 + its `pgdata` volume) is never named, shared, or stopped. (2) A built-in
        seeder (API-only) generates 20–30 varied mock documents
        (default 25; topics/tags/folders, some deliberately duplicate/dead-link edge cases)
        and ingests them via `POST /api/ingest/text` so chunking, jobs, the embedding gate,
        and search are all exercised for real; fast profile uses hash embeddings
        (deterministic, ~1 min for the seed), real profile adds an `ollama` service
        (bge-m3, several minutes). (3) Playwright (official container image or host npx,
        matching our probe pattern) drives the E2E frontend through the flows above plus
        theme-contrast spot checks, writing an HTML report, JUnit XML, and failure
        screenshots to `e2e-report/`. (4) `scripts/e2e.py` orchestrates: preflight
        (docker present, ports free) → `compose up -d --build` → wait healthy → seed →
        run tests → print summary → **always** `down -v` in `finally`.
      - **Automation + visibility (clarified 2026-12-06):** fully automated — one command
        runs the whole lifecycle with no manual steps; the runner streams a timestamped
        transcript live (stack start → seed counts → each flow PASS/FAIL as it happens).
        Default browser mode is headless (fast, logs only), but `--headed` opens a real
        Chromium window on your screen visibly clicking through every flow, and
        `--keep-alive` leaves the stack running afterwards for manual poking. Screenshots
        are captured per flow regardless of mode and kept in the report.
      - **How it is used / what you observe:** run one command
        (`backend\venv\Scripts\python.exe scripts\e2e.py`, optionally `--seed 25`,
        `--headed`, `--keep-alive`, `--skip-browser`). You observe a numbered, timestamped
        transcript (stack starting → 25 docs ingested with job progress → each Playwright
        flow passing or failing with its step name; with `--headed` you additionally
        *watch* the browser do it), then a final report path and PASS/FAIL exit code.
        Total wall-clock target: **5–10 minutes** end-to-end. Because the database is
        throwaway, every run starts from absolute zero — a failure can never be "leftover
        state", and production data is structurally unreachable from this stack (separate
        project/volume/DB name/ports).
      - **Status 2026-12-07:** stack built and smoke-proven (`docker-compose.e2e.yml` +
        consolidated 2-file Docker layout; real Ollama bge-m3 embeddings + real Gemini API
        chat verified inside it, then torn down with production untouched). Built since:
        `scripts/e2e.py` one-click runner (infra → pull bge-m3 → full stack → seed 25 →
        Playwright flows headless/`--headed` → `e2e-report/report.json` + screenshots →
        `down -v`), proven 13/13 in both modes, plus `end-to-end-testing.md` as the manual
        reproduction path with every command step-by-step. Working as designed (13/13 flows pass headless and headed); additional Playwright flows can be added incrementally without changing the runner.
- [x] **F-DEV-09 — Manual mock/clone instance for UI testing against a copy of prod data.**
      Discussed 2026-12-06 alongside F-DEV-08; separate from automated E2E. A second,
      disposable instance (`browser_intelligence_mock`, backend :8002, frontend :5175
      proxied to it) cloned from production (JSON corpus export/import, or pg_dump restore),
      so real bugs can be reproduced and fixed against identical-shaped data without ever
      touching production. Rules: clone is created on demand and deleted afterwards; agents
      inspect only counts/statuses on cloned personal content, never print bodies; fixes are
      verified on the mock, then the identical code restarts on prod. Complements the pytest
      guarantee (`browser_intelligence_test` + conftest refusal guard). **P2 · S · Phase 2.**

## B5. Platform (local)

- [ ] **F-PLAT-01 — Scheduled local backups** (`make backup` + restore test). Ties to
      `U-DATA-02`. **P1 · M · Phase 1.** DROPPED 2026-12-06 (user decision: manual
      backup/restore scripts + exports are sufficient; no scheduler).
- [ ] **F-PLAT-02 — Versioned migrations** (Alembic). Ties to `U-DATA-01`.
      **P1 · L · Phase 2.** DROPPED 2026-12-06 (user decision: the lightweight versioned
      migration runner stands; Alembic not adopted).
- [ ] **F-PLAT-03 — Multilingual retrieval profile** (BGE-M3) as a first-class preset.
      **P1 · M · Phase 2.** DROPPED 2026-12-07 (user decision: English-only retrieval
      stands; no multilingual profile).
- [ ] **F-PLAT-04 — PDF / Office ingestion pipeline.** Ties to `U-ING-01`.
      **P1 · L · Phase 2.** DROPPED 2026-12-07 (user decision: no PDF/Office pipeline;
      dropped-file PDFs via the dropzone remain the only PDF path).
- [ ] **F-PLAT-05 — Optional local voice input** (Whisper/local STT) in the chat box.
      **P3 · L · Phase 3.** DROPPED 2026-12-06 (user decision: cloud Groq voice input is
      sufficient; no local Whisper).
- [ ] **F-PLAT-06 — Optional durable job queue** (DB-backed or Redis/ARQ) for very large
      imports. **P3 · L · Phase 3.** DROPPED 2026-12-06 (user decision: in-process jobs are
      sufficient for this local deployment).

---

# SECTION C — PARKING LOT / OUT OF SCOPE (kept for reference, not built)

These are intentionally **not** part of the local-only product. Preserved here so we don't
re-litigate them and so a future fork *could* adopt them.
**Closed 2026-12-07 (user decision): every X item below is DROPPED — not planned, not
to be built. They are kept as a record only.**

- [x] **X-01 (DROPPED) — Authentication for a public server** (accounts, sessions, roles, API keys,
      password reset, 2FA). Only relevant if the product ever becomes online/VPS.
- [x] **X-02 (DROPPED) — Multi-user / shared instance / SSO (OIDC/SAML)/RBAC.**
- [x] **X-03 (DROPPED) — TLS reverse proxy, HSTS, secure-cookie deployment guide.**
- [x] **X-04 (DROPPED) — Kubernetes / Helm / cloud scaling.** (Single local node only.)
- [x] **X-05 (DROPPED) — Desktop wrapper (Tauri/Electron)** — the web app + extension already covers it.
- [x] **X-06 (DROPPED) — Native mobile app.** PWA (`F-UX-16`) is enough.
- [x] **X-07 (DROPPED) — Real-time collaboration / shared cursors.**
- [x] **X-08 (DROPPED) — GraphRAG / knowledge graph.** Heavy; not core.
- [x] **X-09 (DROPPED) — Podcast / audio-overview generation.** Competitor feature, not the mission.
- [x] **X-10 (DROPPED) — Dwell-time auto-capture of browsing** (RECAP-style) — privacy-sensitive, opt-in.
- [x] **X-11 (DROPPED) — Agentic workflows / tool-using agents / MCP server.**
- [x] **X-12 (DROPPED) — Content connectors (Slack, Notion, Confluence, Drive).**
- [x] **X-13 (DROPPED) — Billing / multi-tenant SaaS.**
- [x] **X-14 (DROPPED) — Load-testing harness.**
- [x] **X-15 (DROPPED) — At-rest database encryption (pgcrypto)** — evaluate with `F-SAFE-04`.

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
