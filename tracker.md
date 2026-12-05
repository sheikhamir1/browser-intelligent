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
| 2026-12-04 | CHAT-PRV-01 | backend | Per-request chat provider override: `llm.py` gained `coerce_provider`/`effective_provider`, and `active_model_name`/`supports_extras`/`sanitize_model_for_provider`/`get_chat_model` now take an explicit `provider`; threaded through `rag/service.py` + `chains.py` (condense/route/suggest) so a question answered by Ollama is also routed/rewritten by Ollama; `ChatRequest.provider`; conversation-scoped chat aliases now honour `model` **and** `provider`. Embeddings untouched (vector space safe). | done |
| 2026-12-04 | CHAT-PRV-02 | backend | `GET /api/providers/models` returns **both** chat engines (`chat.arms`: gemini/ollama/offline) with real availability (key / daemon reachable + installed models), each engine's options always including its current model. Probe of the Ollama chat daemon is now unconditional (cheap, cached ~10s, no generation). | done |
| 2026-12-04 | CHAT-PRV-03 | frontend | Chat composer **two dropdowns** in `ProviderModelControls.jsx`: pick the provider (the engines the backend is configured with) then that provider's configured models ONLY (backend catalog, no free-text). Sends `provider`+`model` per request via `useChatStream`; `provider` added to the overrides store keys. Replaced the earlier submenu picker; always visible in chat, no Settings trip. | done |
| 2026-12-04 | CHAT-PRV-04 | tests | User-approved test update for the new architecture (per: "tests are not the source of truth"): `test_adaptive_routing.py` mock `route_query` now accepts/records `provider` and a new test asserts the provider reaches the router; added `get_chat_model(provider=...)` cross-arm test + catalog `arms` test. Backend 192 passed / 0 failed; frontend 104 passed / 0 failed. | done |
| 2026-12-04 | CHAT-META-01 | backend | Corpus-metadata Q&A (`services/rag/corpus_meta.py`): deterministic classifier routes questions ABOUT the library ("how many documents", "which come from a URL", "what did I save recently", "ingestion status", "list my documents") to a DB-backed answer instead of RAG, so they no longer return "not enough information". Content questions still retrieve. Wired into `rag/service.py` as `mode="meta"` (answer_query + stream); model badge reports `library-metadata`. `tests/test_corpus_meta.py` (21 tests). Backend 213 passed / 0 failed. | done |
| 2026-12-04 | ING-BATCH-01 | backend | Model-aware batching + re-embed tool: `EmbeddingProvider.batch_size` (Gemini clamps near its <=100 API limit, Ollama caps small per model; exposed so it is observable); the ingestion pipeline now batches at the provider's model batch; the reranker batch is model-derived (`RERANK_CROSS_ENCODER_BATCH`/`RERANK_LLM_CANDIDATES`, cross-encoder `predict(batch_size=...)`); `GET /api/providers/models` returns a `batching` block (embedding + reranker batch/model/dimension); `POST /api/documents/reindex` re-embeds the whole corpus in those batches (roadmap U-RAG-04). Verified live: re-embedded all 20 seed docs with ollama/bge-m3@1024d batch 7, reranker ms-marco batch 16. `tests/test_model_aware_batching.py`. Backend 216 passed / 0 failed. | done |
| 2026-12-04 | ING-SEED-01 | data | Test corpus for manual QA: wiped all conversations + old documents, seeded 16 notes + 4 Wikipedia URLs (20 docs) across Islamic, biology, software engineering, DSL, machine learning, databases, physics, networking, history, economics, AI; all chunked + re-embedded (ollama/bge-m3@1024d). Servers left running (frontend :5173, backend :8002) for the user's manual UI testing. | done |
| 2026-12-04 | SPEECH-01 | backend | Chat mic: Groq Whisper speech-to-text. `services/providers/transcribe.py` + `POST /api/chat/transcribe` (multipart, key only in `.env`, never returned; `LLMUnavailable` guard when disabled/keyless). New `.env` keys: `TRANSCRIBE_PROVIDER=groq`, `GROQ_API_KEY`, `GROQ_TRANSCRIBE_MODEL=whisper-large-v3`, `GROQ_BASE_URL`, `TRANSCRIBE_MAX_BYTES`. Verified live: 200 + `whisper-large-v3` text return. `tests/test_transcribe.py`. Backend 219 passed / 0 failed. | done |
| 2026-12-04 | SPEECH-02 | frontend | Mic button in the Composer (left of Ask): records via MediaRecorder (webm/opus, ogg, or mp4 per browser), turns red + pulses while recording, a second click stops and POSTs the clip to `/api/chat/transcribe`, and drops the transcript into the prompt. `chatApi.transcribe` in `lib/api.js`; `check:api` + vitest + build green. | done |
| 2026-12-04 | UI-DIV-01 | frontend | Chat layout divider: the conversation-history ↔ thread boundary relied only on the hover-only `.separator::after` (opacity 0 at rest), so it looked missing. Added the permanent thin `border-l border-line` to the thread panel, matching the citation rail panel. | done |
| 2026-12-04 | CHAT-BADGE-01 | backend/frontend | Transcript header showed the conversation's stored model (the default `llama3.2:1b`) even after a different engine answered, because the stream's `meta` frame - which carries the answering model - was gated on `assistant_message_id`, which is only known after the answer persists. Now the `meta` (and `done`) frame always emit `model = chosen_model_name()`; `useChatStream` adopts it on `done`; the header uses the last answer's real model. Verified live: gemini → `gemini-3.5-flash-lite`, ollama → `llama3.2:1b` in meta/done/persisted. Backend 219/0; frontend 104/0; build green. | done |
| 2026-12-04 | SEC-01 | backend | Security hardening pass: `SecurityHeadersAndSizeMiddleware` (central Content-Length cap → 413 at `MAX_UPLOAD_MB`=50; hardening headers `content-security-policy: default-src 'none'…`, `x-content-type-options: nosniff`, `x-frame-options: DENY`, `referrer-policy`, `permissions-policy`, COOP/CORP, CSP exempted on dev Swagger docs). U-SEC-06 stored-text sanitisation (`core/sanitize.py`) applied to every ingested `<title>`/og:title and to derived titles; frontend render path already `rehype-sanitize` + no `innerHTML`, so defence-in-depth is complete. Live-verified: headers on, foreign Host 403, local Host/Origin allowed, scripty title stored inert. Host/Origin guard (U-SEC-02) was already shipped. `tests/test_security.py` (4). Backend 231/0. | done |
| 2026-12-04 | SEC-02 | backend/docs | Small security close-outs: U-SEC-08 log redaction extended to the log *message* text (not just `extra`); U-SEC-12 loud startup warning when `BACKEND_HOST` is not loopback; `.env.example` now documents every new key (TRANSCRIBE_*, GROQ_*, RERANK_*_BATCH/CANDIDATES, MAX_UPLOAD_MB, SECURITY_HEADERS_ENABLED, ALLOWED_HOSTS) and defaults BACKEND_HOST to 127.0.0.1; removed dead `ProviderModelMenu.jsx`. Backend 231/0, frontend 104/0, lint + build green. | done |
| 2026-12-04 | UI-RAIL-01 | frontend | **Citation rail metrics no longer overlap.** Root cause: `ScoreBar` used fixed widths (`w-9` label + `w-10` bar) inside `flex-wrap`, so at the rail's `RAIL_MIN=14rem` each metric was wider than the space left and wrapped onto its own line, stranding the `ms-auto` "source" link on a fourth line. Replaced with `ScoreMeter`: label / `flex-1` bar / right-aligned value, stacked vertically, so a narrow rail shortens the bars instead of fragmenting the row. | done |
| 2026-12-04 | UI-RAIL-02 | frontend | **Score values were meaningless.** `keyword_score` (BM25-like, unbounded) and `rerank_score` (cross-encoder logit) were both rendered as `value*100`, producing `RANK 370%`, `-1026%`, `-1052%`. Keyword is now normalised against the strongest keyword hit in the same answer (and shows the raw value in its tooltip); rerank shows the ordinal `#rank` with the logit in the tooltip; vector keeps the honest cosine percentage. | done |
| 2026-12-04 | UI-HDR-01 | frontend | **One top bar, one height.** Added `components/layout/PanelHeader.jsx` (`h-14`) and rewrote `Header.jsx` on the same token; sidebar identity block switched from `py-3.5` to `h-14`. Every rail (History, Sources, Tags, Scope, Files) now uses `PanelHeader`, so all horizontal rules across sidebar + page header + rails share one baseline instead of five different paddings (`py-2`/`py-1.5`/`py-3.5`). | done |
| 2026-12-04 | UI-HDR-02 | frontend | **Duplicate add buttons removed.** `Header` owns the single global "New page" action; Library and Dashboard each rendered their own "Add page" beside it, so one row carried two add buttons. Both page-level buttons removed (Dashboard's `Sparkles`/`openIngest` imports dropped). Dashboard/Header actions normalised to `size="sm"` so the bar stops being taller than its content. | done |
| 2026-12-04 | UI-HDR-03 | frontend | `Header` now hosts the theme toggle via the reactive `useTheme()` hook (the Settings page had the only toggle, so the constant controls jumped between routes). `HealthBadge` is rendered bare rather than wrapped in `Tooltip` - it is already its own button with its own tooltip, and nesting triggers broke the a11y chain. | done |
| 2026-12-04 | UI-VIS-01 | frontend | **Modern pass on the token layer** (`index.css`): layered shadows (hairline contact + wide ambient) instead of a single flat shadow, tighter `--line`, deeper ink, `--ring`, 14px card radius, plus a fixed two-corner radial wash on `body::before` so the canvas is not a flat fill. New `.rail-surface` (calm fill + hairline ring) applied to the sidebar and all five rails so panels read as layered rather than outlined. `App.jsx` no longer paints an opaque `bg-canvas` (it covered the wash). | done |
| 2026-12-04 | UI-VER-01 | tests | Verification for the UI pass: `eslint` clean, `vitest run` 13 files / **104 passed / 0 failed**, `vite build` green, and the generated CSS was grepped to confirm every newly introduced utility actually compiles (`.rail-surface`, `.h-14`, `letter-spacing:.08em`, `.size-4.5`, `.w-12`, logical `me-0.5`). Live browser check was **not** possible: Playwright MCP was not listening on :8931 and no browser tool was exposed in this session. | done |
| 2026-12-04 | THEME-01 | frontend | **Five themes**, selected by `<html data-theme>`, replacing the light/dark `.dark`-only swap: `light` (Daylight), `dark` (Midnight), `contrast` (pure black/white AAA), `neon` (violet+cyan gaming), `ember` (orange forge gaming). Each block in `index.css` declares all 31 tokens, so a theme is a data-attribute swap with no component changes. `.dark` is still toggled for Tailwind's `dark:` variant only; colour values come solely from data-theme. Verified: all 5 blocks present in dev-served and built CSS, 31/31 tokens each. | done |
| 2026-12-04 | THEME-02 | frontend | `lib/theme.js` rewritten as a registry (`THEMES`, `THEME_IDS`, `isThemeId`, `themeMeta`, `nextTheme`). Unknown/corrupt stored values coerce to the default instead of leaving the app unstyled; `applyTheme` is storage-failure safe. `hooks/useTheme.js` now observes `data-theme` (was: `.dark` class) and exposes `{ theme, meta, setTheme, cycle }`. `index.html` carries a synchronous inline bootstrap mirroring this logic so there is no wrong-theme flash before the CSS request resolves. | done |
| 2026-12-04 | THEME-03 | frontend | **Theme picker UI** (`components/ui/ThemeMenu.jsx`): `ThemeMenu` in every page header (icon cycles themes, caret opens a menu with live per-theme swatches rendered by scoping `data-theme` on a nested element - no colours duplicated in JS) and `ThemeGrid` in Settings (five described cards). Replaced the old 2-option `Segmented` control. Command palette action is now "Cycle theme" across all five. | done |
| 2026-12-04 | TYPE-01 | frontend | **Typography system.** Added `Space Grotesk` as `--font-display` for the wordmark, page titles, card titles, headings and stat numbers; Inter for UI. Added a real scale as tokens (`--text-micro` … `--text-display`) plus `--tracking-*`. Dark-scheme optical correction (`--type-weight-body` 380 / `--type-weight-strong` 590) because light-on-dark text reads heavier. **Root cause fixed:** Inter was declared as `@font-face` with a Google Fonts *stylesheet* URL in `src:`, which never parses - the app had silently been rendering in system-ui the whole time. Fonts now load via `<link>` with preconnect. | done |
| 2026-12-04 | VIS-02 | frontend | **Motion + depth pass** (research-informed: calm density, layered elevation, single saturated accent): drifting aurora background (`body::before`, opacity driven per theme by `--aurora`), `.accent-gradient` CTA derived from each theme's accent+brand, `.edge-glow` hairline on stat/hero cards, hover `sheen` on the New-chat CTA, `rise` entrance staggering on the hero, active-nav 2px accent bar with `accent-gradient` icon tile. Sidebar nav had a latent bug: `group-hover:` used with no `group` on the parent, so icons never reacted - fixed. All decorative motion collapses under `prefers-reduced-motion` (one consolidated rule; three duplicate blocks removed). | done |
| 2026-12-04 | VIS-03 | frontend | **Theme-correctness fixes exposed by 5 themes:** (a) removed the unconditional `highlight.js/styles/github-dark.css` import - code blocks were locked dark even in Daylight - and replaced it with `.hljs` rules mapped to tokens; (b) `Markdown.jsx` dropped `prose-slate dark:prose-invert` and `.answer` now maps Tailwind Typography's own variables (`--tw-prose-body` etc.) to tokens, so prose follows every theme; (c) Toaster theme follows the active scheme instead of hardcoded `dark`. | done |
| 2026-12-04 | THEME-04 | tests | Added `lib/__tests__/theme.test.js` (15 tests: registry shape, applyTheme writes data-theme + .dark + colorScheme, persistence opt-out, invalid-id coercion, storage-failure safety, readStoredTheme, nextTheme cycling/wrap) and `components/ui/__tests__/ThemeMenu.test.jsx` (3 tests: all themes render, aria-pressed on active, clicking applies data-theme + persists). **Contrast audited numerically**: Daylight 4.76–17.9, Midnight 6.79–17.5, Contrast 14.45–21 (AAA across the board), Neon 6.37–18.1, Ember 5.94–18.6 - every theme ≥ AA on body and muted text. `npm run verify`: lint clean, 15 files / **122 passed**, build green. | done |
| 2026-12-04 | UI-LAB-01 | frontend | **Design-direction comparison route `/design-lab`** (`pages/DesignLabPage.jsx` + `.dir-*` token scopes in `index.css`). Built because the user asked for Dribbble references and screenshots, but Dribbble serves an AWS WAF bot challenge to automated fetches and Playwright MCP was down on :8931 - so instead of describing designs in prose, three directions are rendered live in the running app using this project's real components at real density (stat tiles, citation card with the metric rows, pipeline bento, nav row): **A Linear precision** (monochrome, tonal elevation, zero shadows, hairline borders, 510-weight headings), **B Geist console** (two-background bg-1/bg-2 architecture, mono + tabular numerals for all non-prose data, status dot instead of badge, 44px rows), **C Editorial bold** (display type, CSS gradient mesh, gradient text, bento grid, saturated CTA). Each direction is a pure CSS-variable set, so the chosen one becomes the app token layer with no component rewrite. Direction A/B are positioned for the dense three-panel screens, C for landing/empty states. | done |
| 2026-12-04 | UI-LAB-02 | tests | `pages/__tests__/DesignLabPage.test.jsx` (4 tests: all three directions render, real corpus data present, "how to choose" guidance present, renders with no QueryClientProvider i.e. no network dependency). `npm run verify`: 16 files / **126 passed**, lint clean, build green; `/design-lab` route and all three `.dir-*` scopes confirmed present in the dev-served bundle. | done |
| 2026-12-04 | UI-LAB-03 | frontend | **Live browser verification** (Playwright MCP started on :8931 as a background process and left running). Navigated to `/design-lab` at 1600×1000 and 1900×1100, captured full-page screenshots, 0 console errors. **Found and fixed a real bug the tests could not catch:** `dir-bold` was scoped to the hero div only, so the bento cards and CTA buttons sat outside the variable scope - `var(--d-surface)` resolved to nothing (transparent) and the near-white `--d-ink` landed on the light page canvas, making Direction C largely unreadable. Moved the scope to the outer wrapper and gave the hero an explicit `--d-canvas` base. Also changed C's bento from 3-column to 2-column (one wide feature + two supporting) so the column heights balance against A and B. Screenshots stored in `docs/reference/` (`dl-wide.png`, `design-lab-fixed.png`, `app-dashboard.png` for side-by-side comparison). | done |
| 2026-12-04 | RAG-OVR-01 | backend | Whole-corpus summary: `corpus_meta.is_corpus_summary` detects "summarise everything / overview of my knowledge base" (NOT topic summaries) and, for those, retrieves broadly (top_k>=30) and answers with a new `OVERVIEW_SYSTEM` prompt so the model synthesises the library's breadth instead of refusing. Routing is skipped for summaries (always retrieve). Verified live: "Summarise everything…" now returns a 30-source one-paragraph overview; "summarise my saved pages on docker" stays normal RAG. `tests/test_corpus_meta.py` (+8). Backend 227/0. | done |
| 2026-12-04 | UI-HDR-04 | frontend | **Theme control was unreachable on `/`.** Home renders no `Header` (deliberate: a bar there would only duplicate the sidebar), so the landing page was the one screen with no theme switch, no health chip and - below `lg`, where the sidebar becomes a drawer - no nav affordance at all. Added `HomeTopBar` in `pages/HomePage.jsx`: `h-14` to match the sidebar identity block and every `PanelHeader`, carrying hamburger (mobile only) + logo, then Dashboard / HealthBadge / ThemeMenu in the same order as the app Header so muscle memory transfers. | done |
| 2026-12-04 | UI-HDR-05 | frontend | **Bug found live, not by tests:** the landing bar was `sticky` but scrolled away (`top` went 0 → -56 after 900px). Cause: HomePage was not a scroll container, so the outer resizable `Panel` scrolled and the sticky element's containing block was exactly one viewport tall - zero sticky travel. Fixed by making the page own its scrollport (`overflow-y-auto` on the page wrapper), which is also what Dashboard/Library/Settings already do with their inner div. Verified: `top` stays 0 while scrolling 1200px. `pages/__tests__/HomePage.test.jsx` (+5) pins the theme control, the cycle+persist path, the control ordering, live corpus numbers and the `overflow-y-auto`+`sticky` pairing. `npm run verify`: 17 files / **131 passed**, lint clean, `check:api` 37/45, build green. Screenshots: `docs/reference/home-theme-menu.png`, `home-mobile.png`, `home-topbar-light.png`, and `home-topbar-broken-sticky.png` (the bug). | done |
| 2026-12-04 | UI-RAIL-03 | frontend | **Shape mismatch in the chat History rail.** The active conversation row painted its fill *and* a 1px ring on the `<li>` (`border-radius: 0px`) while the rounded `rounded-xl` card sat inside it - so a square box showed through the corners of a rounded row, and two overlapping brand washes (8% on the wrapper + 12% on the child) doubled the tint. Measured live: `li.radius=0px`, `li.bg=brand/8%`, `child.radius=24px`, `child.bg=brand/12%`. Moved both the fill and the ring onto the rounded element as a single `ring-1 ring-inset` (38% brand) and reduced the `<li>` to a positioning/hover wrapper with no paint. Audited the other rails for the same pattern: Docs file rows and the Sidebar already paint on the rounded element, so this was isolated. `components/chat/__tests__/ConversationsRail.test.jsx` (+4) asserts the structure - the element with the radius is the element with the fill/ring, and the `<li>` has no `bg-`/`ring-` - rather than just "a background exists somewhere". **Confirmed the test fails on the old markup and passes on the fix** by temporarily reverting. `npm run verify`: 18 files / **135 passed**, lint clean, build green. Screenshots: `docs/reference/chat-history-row-fixed-dark.png`, `chat-history-row-fixed-light.png`. | done |
| 2026-12-04 | UI-LAB-04 | frontend | **Retrieval lab alignment.** The Search button sat 25px below the query input: the row used `items-end` and the `Field` wrapped label+input+*hint*, so the button aligned to the hint's bottom (177) instead of the input's (152). Moved the hint out of the `Field` to sit under the row, so the input and the 38px button share one bottom edge (`delta: 0`). The four control columns also disagreed: Strategy used a 12px heading, the sliders render their own 12.5px/ink-soft label, and LLM re-rank put a 22px switch *inside* a 19px label row, pushing that heading 2px low. Gave all four one label style and one anatomy (label row, then control); measured all four labels at `y=195`. | done |
| 2026-12-04 | RET-CHUNK-01 | frontend | **"Open chunk 31" opened chunk 1.** Two independent defects, both real: (1) the page arithmetic in `openAtChunk` was `Math.floor(index) / CHUNK_PAGE_SIZE * CHUNK_PAGE_SIZE` - the floor applied to the *index*, not the quotient, so chunk 30 produced offset **30** instead of 20; (2) `DocumentPreviewDrawer` then reset `setOffset(0)` on every open, discarding the store value entirely. `chunkOffset` was written by the store but read by **no component**. Fixed the formula, seeded the drawer from the store via `getState()` (so paging does not re-trigger the reset), added a separate `focusChunk` intent so the exact chunk can be highlighted and scrolled to, and cleared it after 2.4s so the ring is a landing marker rather than permanent decoration. Made the `chunk N` badge in search results a button, so the most specific element on a hit is also the click target. Verified live: clicking `chunk 33` opens page 2/2 (chunks 21-37), scrolls `#33` into view, shows a brand ring + `matched` badge for 2.4s. `store/__tests__/uiStore.test.js` (+8) pins the arithmetic incl. page boundaries, NaN and negative input; **confirmed 5 of them fail against the original formula**. `npm run verify`: 19 files / **143 passed**, lint clean, build green. Screenshots: `docs/reference/retrieval-chunk-focus.png`, `retrieval-search-aligned.png`. Test docs created during verification were deleted; corpus restored to 20 docs / 179 chunks. | done |
| 2026-12-05 | DASH-01 | backend | **Every ingestion-job row on the dashboard read "local".** `/api/ingest/jobs` returned only `document_id` (a UUID) and never the document, so the frontend's `hostOf(job.url)` fell through to its `"local"` fallback for every row - eight identical "local" entries. `job_payload` now takes an optional `document` and appends `title`/`url`/`source`; the jobs router eager-loads it with `joinedload(IngestionJob.document)`. The nested `document_payload` call keeps passing no document (it already has the outer one). Tests: `test_api_integration.py::test_bulk_endpoint_and_job_listing` now asserts the job row carries `title`/`url`/`source`. | done |
| 2026-12-05 | DASH-02 | frontend | **Dashboard UI pass.** (a) Job feed: replaced the bordered per-job card + full-width progress bar - which rendered eight identical green bars for finished jobs - with a compact one-line row (status dot, title, host, `embedded/total`, duration) where the bar appears *only* while a job is running. (b) Pipeline health: three rows stretched to match the job feed, so filled the card with the runtime facts the check already returns (pgvector version, vector dim, embed model, chat model) plus a latency per check; `llm` now renders as `LLM` (CSS `capitalize` produced "Llm"). (c) Corpus card: a stacked distribution bar, then the status list, then six derived figures (chunks/doc, avg tokens, coverage, vectors, jobs, last ingest); the card is `justify-between` so it fills the height beside the tall config card. (d) Fixed a real pre-existing bug: `Bar` passed an already-0-100 value to `percent()`, which scales by 100 by default, so a full bar rendered **"10000%"**. (e) `DIMENSION` read `config.embeddings.dimension`, which does not exist (the API key is `dimensions`, plural) - now sourced from the live health check / corrected key. | done |
| 2026-12-05 | SET-01 | frontend | **Settings layout: ~220px of empty canvas each side.** The page was a single `max-w-4xl` (896px) column inside a 1340px scroll area and ran ~4000px tall across seven cards. Rebuilt as a two-column grid (`xl:grid-cols-2`, `max-w-[1500px]`) with balanced columns - Interface + Overrides + Diagnostics + Keyboard on the left, Model providers + Models + Server defaults on the right - measured at 2292px vs 2274px (18px difference). Collapses to one full-width column below `xl`. Also: removed an override badge that rendered in both the card header and `OverrideControls`; theme grid 3-col -> 2-col (five themes left a ragged final row); added section dividers; `Server defaults` gained `max_message_chars`, `max_tags` and dropped the non-existent `RRF_K`/`ENABLE_API_DOCS` pseudo-rows. | done |
| 2026-12-05 | SET-02 | frontend | **Three settings bugs found by reading the payloads.** (1) The "Backend reachable" diagnostic compared `value.status !== "ok"`, but `/api/health` reports `{ok: true}`, so a healthy backend was called **degraded** on every run - now accepts both shapes. (2) `Server defaults` and the "Configuration readable" step read `embeddings.dimension`; the API field is `embeddings.dimensions` (plural), so **Vector dimension always showed `-`** - fixed to render `1024`. (3) The "API docs" link pointed at `/docs` on the frontend origin, which returns the SPA HTML (verified: `content-type: text/html`, React bundle), not Swagger - now `${API_BASE}/docs` → the backend. `npm run verify`: 19 files / **143 passed**, backend **227 passed**, lint clean, build green, 0 console errors. | done |
| 2026-12-05 | SET-03 | frontend | **Settings provider matrix UI polish.** Replaced boxed full-width 'Re-probe' button with a clean icon button in the card header; restructured the re-index warn box so icon, message and 'Go to Library' button all sit on one horizontal row (flex-nowrap instead of flex-wrap); replaced the 'Globe2' icon on the Apply button with 'Send' (Globe2 rendered like an emoji). Kept the 'Refuse the switch if the provider is not ready' toggle - it is relevant because provider switching runs against the live backend and refusing an unreachable daemon/missing model prevents leaving the app unable to answer; it only runs a probe, it never writes to disk. Bottom row (toggle + badge + Apply) also uses flex-nowrap so all three controls share one line. | done |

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
| 2026-12-02 | DATA-02 | ops | **U-DATA-02 backup/restore shipped** (roadmap P0): `scripts/backup.ps1` + `backup.sh` — pg_dump inside the `bi-postgres` container (version-matched, no credentials in scripts), timestamped dumps in git-ignored `backups/`, retention, empty-dump refusal | Live: dump 0.03 MB, retention kept newest 2 | done |
| 2026-12-02 | DATA-02b | ops | `scripts/restore.ps1` + `restore.sh`: pre-restore safety dump, confirmation gate (`-Yes` / `RESTORE=yes`), `pg_restore --clean --if-exists`, row-count self-verification + rollback hint | Live: restore → `documents=2 chunks=2`, exit 0; backend health ok afterwards (pool self-recovered — script note corrected from "restart required" to "restart if errors") | done |
| 2026-12-02 | DOC-12 | docs | README gains a "Backups" section (section 12, retention/rollback/pool notes); STARTUP.md gains a back-up-one-liner; future.md marks U-DATA-02 done | — | done |
| 2026-12-03 | F-UX-17 | docs dock | **Docs dock shipped.** Backend `routers/docs.py`: `GET /api/docs` (list root `*.md` with title+blurb) + `GET /api/docs/{name}` (raw text, basename-matched → traversal-safe 404); `DOCS_DIR` config (repo root default, `docs_path` computed). Registered in `main.py` (+ OpenAPI tag + root index). Frontend: `docsApi` (api.js), `queryKeys.docs/doc`, `useDocsList/useDoc`, `DocsPage.jsx` (resizable collapsible file rail on ≥1024px via `useDefaultLayout`, dropdown on narrow; shared `Markdown`), `/docs` route in App.jsx, "Docs" nav item in Sidebar. | Verified: `/api/docs` 200 (5 files), `/api/docs/STARTUP.md` 200, traversal 404, `/docs` SPA 200; 3 new DocsPage tests green (97/99, only the 2 known ChatMessage tests fail); lint clean, build passes, check:api 36/43 | done |
| 2026-12-03 | BUG-10 | health | **Health badge refresh did nothing (probe cache).** `GET /api/health` caches each provider probe for 20s (`cached_probe`) + the Ollama daemon probe 10s; the badge's refresh button called react-query `refetch()` → same cached endpoint → kept showing the stale "error" until the TTL expired, so it looked like "only a full page reload works". Fix: `GET /api/health?fresh=true` clears both caches and probes live, then re-seeds the cache; `healthApi.check({fresh})`, `useHealth().refresh` mutation writes the fresh result into the cache, badge `onClick` uses it (poll stays cached). | Verified: `?fresh=true` → 540ms live, `embeddings.ok=true`, `llm reply=OK`, no `cached` field | done |
| 2026-12-03 | BUG-11 | markdown | **`node="[object Object]"` leaked onto rendered tables/links.** react-markdown v10 passes a `node` (hast) prop to custom renderers; the `table`/`a` overrides spread `...rest` onto the DOM element, producing an invalid `node="[object Object]"` attribute (visible in the Docs "Piece\|Stack" table). Fix: `Markdown.jsx` renderers now destructure only what they use and drop `node`. Also: Docs content widened (max-w 900→1440px) and tables made full-width with a `min-width` first column so the label column stops collapsing. | Verified: lint clean, build passes, DocsPage tests green | done |
| 2026-12-03 | BUG-12 | markdown | **Table-of-contents links opened a new tab instead of scrolling.** The `a` renderer forced `target="_blank"` on every link, and headings had no `id`s. Fix: added a `rehypeHeadings` plugin (GitHub-style slug ids, de-duplicated, runs after sanitize) + `slugify`; `a` now renders `#fragment` links same-page (no new tab, no external icon) and only external links get `_blank`. Added `scroll-smooth` to the Docs scroll container and `scroll-margin-top` on headings for the sticky header. Also added cell padding via `th`/`td` utility renderers (prose utilities were overriding the component-layer padding, leaving text flush to the border). | Verified: lint clean, build passes, 97/99 tests | done |
| 2026-12-03 | F-UX-01 | command palette | **Command palette (Ctrl/⌘+K) shipped.** New `CommandPalette.jsx` (Radix Dialog): grouped Navigate / Actions / Conversations, filter-as-you-type, ↑/↓ + Enter, Esc. Actions: new chat, save page, toggle theme, toggle sidebar. Global `mod+k` hotkey; rendered once in App. | Verified: 2 new tests green, 101/101 total, lint/build clean | done |
| 2026-12-03 | U-SEC-01 | security | **Docker half done.** Published ports now bind loopback: `docker-compose.yml` postgres/api/frontend → `127.0.0.1:…`, `docker-compose.prod.yml` web → `127.0.0.1:…`. | Verified: compose files edited | done |
| 2026-12-03 | BUG-13 | tests | **2 known ChatMessage tests fixed.** Updated to the current contract: `onSelectCitation(message, n)` and the sources-rail eye button (`onShowSources(message)`) instead of the removed inline list. | Verified: 99/99 → now 101/101 with palette tests | done |
| 2026-12-03 | DOC-13 | agents | **`AGENTS.md` created** with the port rule: never kill to free a port; increment by 1 until free (all services); Playwright :8931 never killed; frozen branches; git ask-first. | done |
| 2026-12-03 | BUG-15 | tests | **`test_embedding_labels_and_settings_agree` failed on any custom `EMBEDDING_DIMENSION`.** The test hardcoded a 768-d expectation while `settings` loads the developer's `.env`, so a legitimate bge-m3 1024-d config made the suite look broken for a reason unrelated to the code. Fixed by pinning `embedding_dimension = 768` inside the test and restoring every mutated `settings` attribute in a `finally` (it also leaked 768 into later tests). | Verified: `test_providers_matrix.py` 34 passed; full suite green | done |
| 2026-12-03 | BUG-16 | tests | **All 35 HTTP integration tests were fatally broken.** They POST with `Host: testserver`, which the API's DNS-rebinding guard (HostOriginGuard) correctly rejects with 403 "host not allowed" — so the very tests that "prove clone it, run it, it works" could never execute (they errored at setup whenever a DB was reachable, and silently skipped when it was not). Fixed in the test environment only: `conftest.py` pins `ALLOWED_HOSTS=…,testserver` under `ENVIRONMENT=test`. Production allowlist untouched. | Verified: 35 integration tests now execute and pass against real Postgres+pgvector; full backend suite **183 passed, 11 skipped, 0 failed** | done |
| 2026-12-03 | BUG-14 | rag | **Diagnosis only (not fixed): "hello" → repeated `[n] Title › Section` wall.** The 1B model (llama3.2:1b) echoed the built context block because the permissive similarity floor (0.20) let 6 weak chunks through for a greeting. Not a duplication code bug (SourceList maps 1:1; sources.length caps at top_k). Fix options: raise `MIN_SIMILARITY`, use a larger chat model, or add a greeting/short-query guard. Awaiting user choice. | open |
| 2026-12-03 | U-RAG-06 | adaptive routing | **LLM router shipped (fixes BUG-14).** The model now decides per question: `retrieve` (RAG), `direct` (answer from model + history, no retrieval), or `clarify` (ask back). Heuristic greeting fast-path (no LLM call) + tiny router call otherwise; `DIRECT_SYSTEM_PROMPT`/`CLARIFY_ANSWER`; `enable_adaptive_routing` config + per-request `adaptive_routing` override + Settings toggle; ChatMessage shows a `chat` badge and suppresses the not-grounded warning for direct/clarify. | Verified live: "hello"→direct 1s 0 sources; "who are you"→direct; page question→retrieve 6 sources grounded+cited. 6 backend unit tests + 1 frontend ChatMessage test + Markdown anchor test; 104/104 frontend, lint/build clean | done |
| 2026-12-03 | U-RAG-06b | router/Gemini | **Router hardened + Gemini chat.** (1) Router now uses LangChain `with_structured_output(RouteDecision)` (framework-native, typed) with a one-word text fallback. (2) Direct fast-path expanded to assistant/memory/capability questions ("what is in your memory", "tell me what is in the database", "who are you") → `direct` (model-independent). (3) `LLM_PROVIDER=gemini` in `.env` (key already present); embeddings stay local Ollama bge-m3. | Verified live (Gemini): memory/database/identity→direct 0 sources; "what did I save about rate limits"→retrieve 6 sources cited; health llm=gemini ok. 6/6 backend tests | done |

---

## 7. Session log — 2026-12-02 (streaming, layout, sources rail, model selection)

### 7.1 Changelog

| Date | ID | Area | Change / Finding | Verified in UI? | Status |
|---|---|---|---|---|---|
| 2026-12-02 | BUG-08 | chat | **Streaming was broken in dev only:** `useChatStream`'s `unmountedRef` is set to `true` by the cleanup, and React StrictMode's simulated unmount/remount **reuses the same ref**, so the flag stayed true forever and every `flush()` (i.e. every `setPending`) early-returned. All 342 token frames arrived (logged) but nothing rendered until the whole answer committed to the cache. Fix: re-arm the flag on every mount | Browser, 150ms sampling: bubble grew 0→118→184→291→371→436 chars | done |
| 2026-12-02 | BUG-09 | shell | **Panels overflowed the viewport:** `<main>` in App.jsx had no `min-h-0`, so as a flex item it could not shrink below its content height — the chat's panel group measured 1381px on an 893px viewport, the composer sat below the fold, and the transcript had a 496px dead gap. Fix: `min-h-0 min-w-0` on `<main>` | All 5 routes now 893px with 0 document scroll; void 496px → 8px | done |
| 2026-12-02 | UX-10 | chat | Sources are collapsed for **every** answer (the last one included) — an expanded citation list turned short replies into page-long transcripts | Verified: no inline lists render | done |
| 2026-12-02 | UX-11 | chat | **Per-message sources rail.** The eye icon on any answer (and any `[n]` citation click) pins *that* message's sources into the right-hand rail instead of expanding inline; the rail opens itself if it was hidden, follows the newest answer by default, and releases the pin when the transcript grows. ChatMessage's inline SourceList removed | Verified: older answer "5 sources" → rail shows 5 cards; newest → 6 cards | done |
| 2026-12-02 | MODEL-01 | config | Multi-model configuration, ENV-driven and nothing hardcoded: `OLLAMA_LLM_MODELS`, `OLLAMA_EMBEDDING_MODELS`, `GEMINI_LLM_MODELS`, `GEMINI_EMBEDDING_MODELS`, `RERANKER_MODELS` (comma-separated, CSV before-validator) | Live: options + current + widths returned | done |
| 2026-12-02 | MODEL-02 | api | `GET /api/providers/models` — the model catalog (per-arm options, current choice, embedding widths vs the live column width, reranker options, `?probe=true` adds installed-model detection) | Live: llama3.1:8b installed, qwen2.5:7b flagged not installed | done |
| 2026-12-02 | MODEL-03 | api | `ChatRequest.model` + threading through `answer_query`/`stream_query`/`_prepare` — a per-request model override that beats the conversation's default | Live: request with `model=llama3.1:8b` answered as llama3.1:8b | done |
| 2026-12-02 | MODEL-04 | frontend | `useModelCatalog` + `ModelPicker` card in Settings: chat model selectable per question (persisted, sent with each request), embedding options with width-conflict warning, reranker options with their env vars | Live: selection persisted, option shows pressed | done |
| 2026-12-02 | DOC-13 | docs | future.md gains a "START HERE — the next session's queue" block; new items `F-UX-17` (docs dock) and `U-DOC-05` (supported-models prompt); U-RAG-01 marked done | — | done |
| 2026-12-02 | DOC-14 | docs | Port references corrected in future.md (U-SEC-01) and README: dev Docker frontend is **5174** / native **5173**, prod nginx **3000**, API 8001, Postgres **5434** — the old "3000" in U-SEC-01 was the prod web port, not the dev frontend | — | done |
| 2026-12-02 | TEST-KNOWN | tests | 2 ChatMessage tests still assert the OLD inline-sources behaviour and **fail** (94/96): the `[n]` click now calls `onCitation(message, number)` (to pin the rail) and the inline SourceList is gone. Fix instructions written into future.md's START HERE queue; not fixed because coding stopped here at the user's request | lint clean · build passes · 94/96 | known |

---

## 8. End-of-session state (2026-12-02, coding stopped by the user)

**Where to pick up:** `future.md` → **"▶ START HERE — the next session's queue"** (top of the
file). It lists, in order: docs dock (F-UX-17), command palette (F-UX-01), supported-models
prompt (U-DOC-05), the model-badge check, the 2 ChatMessage test fixes, the U-SEC-01 Docker
port-binding half, then the roadmap order.

**Verified working this session (browser, Playwright MCP :8931):** streaming token-by-token ·
all 5 pages at exactly viewport height (no overflow) · per-message sources rail · model picker
selection persisted · per-request model override answering (llama3.1:8b) · backup + restore
cycle against the live container.

**Known open:** the 2 ChatMessage tests above · backup scripts + this session's changes are
**uncommitted** (no commit was requested).

**Environment:** backend :8001 (`--reload`) · Vite :5173 · Postgres :5434 (Docker) ·
Playwright MCP :8931 — all left running.

### 7.2 Carried into the next session (not started)

- **F-UX-17 Docs dock** — repo `.md` files readable inside the app.
- **F-UX-01 Command palette (Ctrl/⌘+K)** — nothing written yet; overlay primitives already read.
- **U-DOC-05** — the copy-paste prompt listing which models this codebase supports.
- Model badge display check after a model switch (user deferred model tuning).

### 7.3 Definition of done for this round

- [x] Streaming verified token-by-token in the browser · layout verified on all 5 routes
- [x] Per-message sources rail verified · model override verified live
- [x] `npm run lint` clean · `npm run build` passes · **94/96 tests** (2 ChatMessage tests
      knowingly left failing — they assert the replaced inline-sources behaviour; the fix is
      the first item in future.md's queue)
- [x] Coding stopped at the user's request; state documented in future.md's START HERE queue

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

