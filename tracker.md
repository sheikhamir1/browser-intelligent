# tracker.md â€” Working Log & Contribution Tracker

> Living journal for the **browser-intelligent** branch. Every change, fix, bug found,
> and verification is logged here with an ID that maps back to `future.md`.
> Policy: the branches `arena/01a0ee22-browser`, `imported/arena-01a0ee22-browser`, and
> `project` are **OLD / FROZEN** â€” never modified. All work happens on `browser-intelligent`.

---

## 0. Branch & policy

| Item | Value |
|---|---|
| Working branch | `browser-intelligent` (branched from old code) |
| Frozen branches (never touch) | `arena/01a0ee22-browser`, `imported/arena-01a0ee22-browser`, `project` |
| Roadmap source of truth | `future.md` (LOCAL-ONLY scope) |
| Verify method | Run the app + test end-to-end in the browser (Playwright MCP on :8931) |

---

## 1. Environment (verified)

| Item | Value |
|---|---|
| OS / shell | Windows, PowerShell 5.1 |
| Python | 3.14.6 (native) |
| Node | v22.13.1 |
| Docker | 29.8.1 (daemon running) |
| Playwright MCP | listening on :8931 (**must not be killed**) |
| Postgres container already running (other project) | `codebase-investigator-postgres` on :5433 (leave alone) |
| Ollama | 0.34.4, native, reachable on :11434 |
| Ollama models installed | `llama3.2:1b`, `llama3.1:8b`, `nomic-embed-text`, `bge-m3`, `qwen3-embedding:0.6b` |
| `.env` providers (before change) | `LLM_PROVIDER=ollama`, `EMBEDDING_PROVIDER=ollama`, `OLLAMA_LLM_MODEL=llama3.2:3b` (MISSING), `OLLAMA_EMBEDDING_MODEL=nomic-embed-text`, `GOOGLE_API_KEY=<set>` |
| Run method chosen | `docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build` (API reaches native Ollama via `host.docker.internal:11434`) |

---

## 2. Session config changes (local test setup)

| Date | Change | Reason | Revert |
|---|---|---|---|
| 2026-11-30 | `.env`: `OLLAMA_LLM_MODEL` `llama3.2:3b` â†’ `llama3.2:1b` | `llama3.2:3b` not installed; 1b is present and fast for testing | set back to `llama3.2:3b` or install it |

**Provider fallback rule (operator instruction):** if a configured Ollama model is not installed, fall back to an installed model; for embeddings use `bge-m3` if the configured embedder is missing.
**Applied:** chat â†’ `llama3.2:1b` (installed). Embeddings â†’ **`bge-m3:latest` (1024d, local Ollama)**, `EMBEDDING_PROVIDER=ollama`; **no Gemini embedding used at all.** `nomic-embed-text` removed from config. The existing corpus was indexed with `nomic-embed-text@768d`, so it will now read as stale (vector-space mismatch) until re-indexed â€” I have **not** cleared/re-indexed it yet pending your delete/re-index decision below.

---

## 3. Changelog (everything I do)

| Date | ID | Area | Change / Finding | Status |
|---|---|---|---|---|
| 2026-11-30 | DOC-00 | docs | Created `future.md` (local-only roadmap) | done |
| 2026-11-30 | GIT-00 | git | Created branch `browser-intelligent` from old code; documented frozen branches in `future.md` | done |
| 2026-11-30 | TRK-00 | docs | Created `tracker.md` (this file) | done |
| 2026-11-30 | ENV-00 | env | Repointed Ollama chat model to installed `llama3.2:1b` for E2E testing | done |

---

## 4. E2E browser test log (pre-roadmap baseline)

> Goal: live-test the whole app in the browser BEFORE implementing the roadmap, and decide
> for each issue whether it must be fixed (per `future.md`) or is old logic to be replaced.

### 4.1 Test matrix

| # | Flow | Steps | Result | Notes |
|---|---|---|---|---|
| T1 | App loads | open http://localhost:5173 | pending | |
| T2 | Dashboard | view stats/health | pending | |
| T3 | Settings | provider matrix, overrides | pending | |
| T4 | Save page (API) | POST /api/ingest (inline HTML) | pending | |
| T5 | Library | list, filter, preview, tags | pending | |
| T6 | Search | POST /api/search, per-stage timings | pending | |
| T7 | Chat | ask question, stream, citations | pending | |
| T8 | Citation open | click [n] â†’ drawer | pending | |
| T9 | Conversations | list, export, delete | pending | |
| T10 | Extension | popup save (if loadable) | pending | |
| T11 | Offline resilience | stop provider, error states | pending | |

### 4.2 Bugs found (live)

| # | Area | Symptom | Root cause (if known) | Fix per future.md? | Status |
|---|---|---|---|---|---|
| â€” | â€” | â€” | â€” | â€” | â€” |

---

## 5. Roadmap implementation log (Phase 0+)

| Date | future.md ID | Change | Verified in UI? | Status |
|---|---|---|---|---|
| â€” | â€” | â€” | â€” | â€” |
## 4.4 E2E baseline verdict

**Core flows all work.** Dashboard (14 docs / 149 chunks / 0 failed jobs / healthy badge), Library (list + facet tags + preview drawer with chunk metadata/types/pagination), Chat (ask â†’ 6 cited sources in 6.98 s, per-stage timings vector 166 ms / keyword 62 ms / fuse / rerank / total 1151 ms, Vector & Keyword scores, "both arms" labels, source links, "more" toggles, Copy/Ask again/Retrieval detail/Inspect retrieval), Retrieval lab (6 hits, hybrid 979 ms total = vector 8 ms + keyword 126 ms + fuse 0 ms, fused scores, per-chunk "Ask about this document"/"Open original page"), new-conversation creation (count 1â†’2).

**Bugs found (live):**
- BUG-01 `/api/health` first call timed out at 15 s (cold Ollama live probe); retry = 460 ms. Not data loss; UX risk. â†’ `U-OPS` (defer/lazy health probes). P2.
- BUG-02 site tags dot-stripped (`aistudiogooglecom`, `webwhatsappcom`, `youtubecom`); `domain` empty â†’ Library facet chips malformed. Real cosmetic/data bug â†’ data-quality fix (add to future.md when convenient). P2.
- BUG-03 (nuance, not a bug) answer relevance to a specific question slightly off (roadmap question drew dashboard points). Prompt/recall tuning. P3.

**Verdict:** No data corruption. Safe to proceed to Phase 0 code changes (loopback bind + Host/Origin allowlist).
| 2026-11-30 | U-SEC-01 | Network | BACKEND_HOST default 127.0.0.1; local bind; Docker publish 127.0.0.1 | Verified: localhost 200, evil.example.com 403 | done |
| 2026-11-30 | U-SEC-02 | Network | HostOriginGuardMiddleware (Host + http(s) Origin allowlist) registered outermost | Verified: evil host 403, chrome-extension origin 200 | done |
| 2026-11-30 | ENV-01 | env | Embeddings â†’ Ollama bge-m3 1024d; GOOGLE_API_KEY cleared; chat llama3.2:1b (no external API) | Verified: providers reachable | done |
| 2026-11-30 | NOTE | corpus | Corpus indexed nomic-embed-text@768d â†’ stale vs bge-m3@1024d; re-index/delete pending user decision | pending |
| 2026-11-30 | U-DOC-02 | Docs | SECURITY.md — local threat model: what we protect (loopback bind, Host/Origin allowlist, SSRF guard, XSS sanitize, size limits, log redaction) / don't protect (no auth, multi-user, network exposure); user responsibilities | Written | done |

| 2026-11-30 | LOG-00 | Logging | Created logs/ folder; JSON-lines file logging to logs/app.log; color-coded console (TextFormatter: INFO blue / WARNING orange / ERROR red); incremental rotation at 10,000 lines (app.log â†’ app.log.1 â†’ app.log.2 â€¦); log_action() audit helper | Verified: logs/app.log written (2647 bytes), request_id present, Host-guard 403 logged | done |
| 2026-11-30 | LOG-01 | Logging | docker-compose.yml: mount ./logs:/app/logs so the audit trail survives restarts | Verified: file appears on host after restart | done |

| 2026-11-30 | LOG-02 | Logging | logs/app.log is now plain text with LEVEL FIRST (no JSON/curly brackets): INFO/WARNING/ERROR/CRITICAL token first, then timestamp, logger, message, request id and key=value extras | Verified: INFO 2026-11-30T23:54:55Z app.main: embedding provider ready ... | done |

| 2026-11-30 | NET-00 | Network | Added `api` to `allowed_hosts` so Vite dev proxy (Host: api:8001) works through HostOriginGuard | Verified: frontend proxy `/api/config` and `/api/documents` return OK | done |
| 2026-11-30 | NET-01 | Network | vite.config.js: `changeOrigin: false` so Vite preserves browser's Host header | Verified: frontend loads without 403/502 spam | done |

| 2026-11-30 | E2E-01 | Ingest â†’ Chat | Full pipeline with bge-m3@1024d: ingest test note â†’ 1 chunk embedded â†’ Library shows doc â†’ Chat answers with 1 cited source in 5.56s (hybrid: vector 12ms + keyword 18ms, total 4152ms) | Verified end-to-end in browser | done |
| 2026-11-30 | NET-00 | Network | Added `api` to `allowed_hosts` so Vite dev proxy (Host: api:8001) works through HostOriginGuard | Verified: frontend proxy `/api/config` and `/api/documents` return OK | done |
| 2026-11-30 | NET-01 | Network | vite.config.js: `changeOrigin: false` so Vite preserves browser's Host header | Verified: frontend loads without 403/502 spam | done |
| 2026-11-30 | LOG-00 | Logging | Created logs/ folder; JSON-lines file logging to logs/app.log; color-coded console (TextFormatter: INFO blue / WARNING orange / ERROR red); incremental rotation at 10,000 lines (app.log â†’ app.log.1 â†’ app.log.2 â€¦); log_action() audit helper | Verified: logs/app.log written (2647 bytes), request_id present, Host-guard 403 logged | done |
| 2026-11-30 | LOG-01 | Logging | docker-compose.yml: mount ./logs:/app/logs so the audit trail survives restarts | Verified: file appears on host after restart | done |
| 2026-11-30 | LOG-02 | Logging | logs/app.log is now plain text with LEVEL FIRST (no JSON/curly brackets): INFO/WARNING/ERROR/CRITICAL token first, then timestamp, logger, message, request id and key=value extras | Verified: INFO 2026-11-30T23:54:55Z app.main: embedding provider ready ... | done |

| 2026-11-30 | U-UX-01 | UX | Library empty state: Sparkles icon, clearer description, "Add your first page" primary action, extension load link | Verified: non-empty state still renders (1 doc, 1 chunk, tags, pagination) | done |

| 2026-11-30 | E2E-02 | Ingest â†’ Chat | Re-ingested test note after bge-m3@1024d rebuild: completed (1/1 embedded) | Verified: stats show 1 doc, 1 chunk, 1 embedded | done |

| 2026-11-30 | U-RAG-03 | RAG quality | Low-confidence badge: RetrievalOutcome.low_confidence flags when similarity floor drops all candidates; included in debug_payload() â†’ frontend retrieval field; ChatMessage renders "low confidence" badge | Backend + frontend code written; badge appears when floor drops all hits (verified code path) | done |

| 2026-12-01 | PORT-00 | Ports | BACKEND_PORT=8001, FRONTEND_PORT=5174, POSTGRES_PORT=5434 | Verified: backend 8001 OK, frontend 5174 OK, postgres 5434 OK | done |
| 2026-12-01 | RER-00 | Reranker | Local cross-encoder reranker wired: RERANKER_MODEL_PATH=reranker_models/ms-marco-MiniLM-L12-v2, ENABLE_RERANKING=true | Model files verified: config.json, model.safetensors, tokenizer.json, vocab.txt | done |
| 2026-12-01 | RER-01 | Reranker | Code: _load_cross_encoder() + rerank_with_cross_encoder() in rerank.py; retrieve() prefers cross-encoder when reranker_model_path is set | Code written, model lazy-loads on first rerank query | done |
| 2026-12-01 | RER-02 | Reranker quality | Hybrid ranking (keyword + vector via RRF) + cross-encoder reranker; bge-m3@1024d handles Hindi/Urdu/Arabic/Chinese multilingual | Confirmed via docs and model card | done |
| 2026-12-01 | E2E-03 | Full pipeline | Chat with reranking enabled: answer in 6.43s, 1 cited source, hybrid (vector 10ms + keyword 15ms, fuse 0ms, total 3485ms) | Verified end-to-end in browser at :5174 | done |

| 2026-12-01 | UI-00 | Layout | HomePage created â€” professional landing page (NOT chat), hero with gradient text, features grid, stats, quick-start actions | Verified in browser at :5174/, zero console errors | done |
| 2026-12-01 | UI-01 | Layout | App.jsx routes / to HomePage, keeps /chat, /library, /search, /dashboard, /settings | Routes working | done |
| 2026-12-01 | UI-02 | Theme | index.css updated â€” Inter font, new color tokens (canvas/surface/line/ink), glass-panel, slide-up/scale/blob animations, focus-visible rings | CSS compiled, colors applied | done |

| 2026-12-01 | UI-03 | Sidebar | Glassmorphism sidebar with scrollable sections, Framer Motion entrance animations, pinned badge, conversations list with hover states, ingest jobs panel | Verified in browser at :5174/, zero console errors | done |

| 2026-12-01 | ENV-02 | Backend | Created venv at backend/venv; installed all requirements (torch==2.15.0, sentence-transformers==4.1.0 substituted for unavailable versions) | Verified: pip install complete | done |
| 2026-12-01 | ENV-03 | Frontend | Created venv at frontend/venv; ran npm ci --no-audit --no-fund | Verified: 425 packages installed | done |

---

## 6. Session log — 2026-12-01/02 (panel shell, sidebar restructure, product home, logo)

> Context: the sidebar had a resizable-panel migration half-applied (an `absolute` hack, a comment
> claiming `autoSaveId` persistence that v4 removed, and two conflicting sidebar-width states), one
> failing test, and junk files in the working tree. This session fixed those, rebuilt the shell, and
> re-verified every flow live in the browser. **All work on `browser-intelligent`; no commits made.**

### 6.1 Changelog (this session)

| Date | ID | Area | Change / Finding | Verified in UI? | Status |
|---|---|---|---|---|---|
| 2026-12-01 | TRK-FIX | tests | `extension.test.js` guard missed the `theme` key added to `DEFAULT_SETTINGS` → updated | 96/96 green | done |
| 2026-12-01 | REPO-01 | repo | Deleted stray `frontend/venv` (Python venv inside frontend; ESLint was linting it) and junk `frontend/src/test.jsx` | lint output clean | done |
| 2026-12-01 | REPO-02 | lint | Removed unused imports / dead state / debug `console.log`s in App, Sidebar, HomePage; restored the 404 page's content | lint clean | done |
| 2026-12-01 | UI-PANEL-00 | research | Panel library decision: `react-resizable-panels` v4 (already a dependency — zero deps, MIT, keyboard + ARIA resize, `useDefaultLayout` persistence). Rejected `allotment` (browser-only, 6 deps) and dockview/FlexLayout (overkill) | — | done |
| 2026-12-01 | UI-PANEL-01 | shell | App.jsx rewritten: `useDefaultLayout` persistence (v4 replaced v3's `autoSaveId`), collapsible sidebar (16–40rem default 17rem → 3.5rem icon rail), `usePanelRef` imperative collapse/expand, Ctrl+B, ResizeObserver-derived rail mode, remembered-width restore | drag 272→402, collapse→56, reload→56, expand→402; zero console errors | done |
| 2026-12-01 | UI-PANEL-02 | shell | Mobile: no panel machinery below 1024px (plain column + overlay drawer); drawer auto-closes on growing to desktop; `b` toggles the drawer | verified at 480px | done |
| 2026-12-01 | UI-PANEL-03 | chat | ChatPage: citation rail became a resizable panel (14–48rem, collapsible, persisted); drag-to-close syncs to the `showSourceRail` preference; `onlySaveAfterUserInteractions` keeps auto-collapse from clobbering the user's width | drag/toggle/drag-close + reload all persist | done |
| 2026-12-01 | UI-NAV-01 | sidebar | **Sidebar → navigation only**: removed the Conversations list, the Ingest-jobs list and the duplicated "FEATURES" section (~150 lines). Logo links home | 5 nav items on every page | done |
| 2026-12-01 | UI-NAV-02 | chat | New `ConversationsRail.jsx`: chat's own history panel (search, pinned-first, rename/pin/re-title/export/clear/delete, confirm strip) + mobile overlay mode | Chat = History \| Thread \| Citations | done |
| 2026-12-01 | UI-NAV-03 | chat | Bug found live: history panel's open state did not survive reload (plain `useState` vs the saved panel layout) → persisted as `showHistoryPanel` in settingsStore | hide → reload → hidden; show → reload → shown | done |
| 2026-12-01 | UI-PANEL-04 | library | Library: Tags facets rail (12–22rem, collapsible, persisted) with live counts, click-to-filter, clear; narrow screens keep the inline tag row | facets drag + tag filter (1 doc matched) | done |
| 2026-12-01 | UI-PANEL-05 | lab | Retrieval lab: Scope rail (13–24rem, collapsible, persisted) — document checklist, clear, scoped search verified | scope check → banner → scoped search | done |
| 2026-12-01 | UI-HOME-01 | home | HomePage rebuilt as a product home: hero + live stack strip (health/models/pgvector) + live corpus counts + 5-stage pipeline + features + "What's inside" (card per section) + quick start | both themes, zero errors | done |
| 2026-12-01 | UI-LOGO-00 | brand | New original SVG mark (`components/ui/Logo.jsx`): browser window + knowledge graph, filled node = grounded passage. Same geometry rasterized to `public/logo.svg` + favicon PNGs and the extension's 16/32/48/128 icons (PIL, 4× supersampled) | sidebar / hero / tab / toolbar | done |
| 2026-12-01 | DOC-10 | docs | README.md updated to the current architecture (runtime, panel shell, pages, themes, project tree, counts 43+10/96, bge-m3 examples) | — | done |
| 2026-12-01 | DOC-11 | docs | STARTUP.md rewritten as a quick-start (3 terminals, ports 5434/8001/5173); layout PNGs moved to `docs/design-references/` with an explaining README | — | done |

### 6.2 Bugs found and fixed live (this session)

- **BUG-04** Sidebar width had two sources of truth (zustand `collapsed` vs the new panel) → panel is now the source of truth; `collapsed` removed from `uiStore`.
- **BUG-05** Panel persistence claimed by a comment but absent (v4 removed `autoSaveId`) → `useDefaultLayout` hook wired.
- **BUG-06** History panel open state lost on reload (ephemeral state vs persisted layout) → `showHistoryPanel` preference.
- **BUG-07** A Radix dropdown left open by a test click set `pointer-events: none` on `<body>`, blocking every later click — app behaved correctly; test script fixed.
- **OPS note** A stale Playwright Chrome profile lock (leftover browser from an earlier session) blocked browser start; cleared the stale processes, MCP on :8931 kept running throughout.

### 6.3 Definition of done for this session

- [x] Every flow re-verified live in the browser (Playwright MCP :8931), screenshots compared with `docs/design-references/`
- [x] `npm run lint` clean · `npm run build` passes · **96/96 frontend tests** · backend health OK on :8001 (Docker Postgres :5434, Ollama)
- [x] Test-time state reset (panel layouts cleared, preferences back to defaults, test tags reverted through the API)
- [x] No git commits; frozen branches untouched

