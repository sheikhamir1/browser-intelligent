# Chrome extension (Manifest V3)

Captures pages from your browser and sends them to the local API for chunking + embedding, including
a whole bookmark folder at a time.
Dependency-free: no build step, no bundler, no `npm install` — Chrome runs these files as they are.

## Load it

1. Start the app first (it is what the popup's green dot means): the Docker stack
   (`docker compose up -d`, web on `http://localhost:3002` proxying `/api`) or a native backend
   (`python -m uvicorn app.main:app`, this repo's `.env` ports it to `:8003`). The production
   compose `api` service publishes no host port — go through the web origin.
2. Open `chrome://extensions`.
3. Enable **Developer mode** (top-right).
4. **Load unpacked** → select **this folder** (`extension/`, the one with `manifest.json`).
5. Pin the icon (puzzle-piece menu → pin).

To reload after editing any file here: `chrome://extensions` → the extension's **↻** button.
(MV3 service workers also restart on their own after ~30s idle, which is why the code keeps no
state in module-level variables except the in-flight job map.)

## Files

```
manifest.json                  MV3 manifest: permissions, worker, popup, options, icons
background/service-worker.js   the only place that talks to the API; owns job polling, badge,
                               context menus, and the message router the popup/options use
shared/api.js                  fetch + error normalisation (FastAPI `detail`, 422 lists, HTML replies)
shared/bookmarks.js            bookmark-tree flattening + Netscape HTML export for folder import
shared/defaults.js             DEFAULT_SETTINGS, storage helpers (sync = settings, local = save log + app-lock token)
shared/extract.js              extractPage(): injected into the tab, picks the content root by
                               paragraph density and strips nav/footer/comments/forms
popup/popup.*                  page card + tags + Save page / selection / N tabs / URL + save log
options/options.*              settings form, "Test connection" with the server's own answer
icons/                         16/32/48/128 PNGs
```

## Settings that matter

| Setting | Default | Why you would change it |
| --- | --- | --- |
| API base URL | `http://localhost:3002` | Docker stack (single origin; nginx proxies `/api`). Native backend → `http://localhost:8003`; another machine → its address |
| Dashboard URL | `http://localhost:3002` (Docker) | where the popup's "open dashboard" arrow goes; native Vite dev is `http://localhost:5175` |
| Capture mode | `html` | `text` sends only visible text (smaller payload, loses headings, so citations get vaguer) |
| Max characters | `400000` | must stay ≤ the backend's `MAX_HTML_CHARS`, otherwise huge pages 422 |
| Bulk tab save | `scrape` | `fetch` lets the server download the URLs (loses logged-in pages, no JS rendering) |
| Default tags / auto tags | `""` / on | everything you save gets these, and the site host as a tag |

## Permissions (why each one exists)

| Permission | Why |
|---|---|
| `storage` | Settings (sync) + recent-save log (local) |
| `tabs` | Read the active tab's title/URL and enumerate tabs for bulk save |
| `scripting` | Inject the extractor into the tab you explicitly save |
| `contextMenus` | "Save this page/selection/link" right-click entries |
| `alarms` | Periodic badge refresh while saves are indexing |
| `bookmarks` | List bookmark folders in the popup and import one folder's links |
| hosts `http://*/*`, `https://*/*` | Script injection + API calls for pages **you choose to save**. No `file://` or `<all_urls>` broader grant (U-EXT-01); file pages save via paste-text instead |

## Never-save list

Options → **Never save these sites**: one host per line (`example.com` or
`*.example.com`). Matching pages are refused by the worker for popup saves,
context-menu saves, URL saves, and bulk saves (bulk reports them as skipped).
Selection notes saved from a blocked host are refused too.

## Packaging (U-EXT-04)

```powershell
./scripts/package-extension.ps1   # writes dist/browser-intelligence-extension.zip
```

The zip is the upload artifact for the Chrome Web Store; see `PRIVACY.md`
in this folder for the store listing privacy disclosures.

## Verify without Chrome

```bash
node scripts/check_extension.mjs
```

It parses the manifest, syntax-checks every module, resolves every relative import, and asserts the
popup/options message types are all handled by the worker (plus that no declared permission is
unused). The extraction heuristic itself is unit-tested from the frontend suite:
`frontend/src/__tests__/extension.test.js`.

## Bookmark-folder import

The popup's **Import a bookmark folder** panel lists the live bookmark tree.
Choosing a folder rebuilds that subtree as a Netscape bookmark file and posts it
to `POST /api/ingest/bookmarks`; the server fetches and embeds every page in the
background and folder names become tags. Only http(s) links are sent, duplicates
and never-save hosts are dropped, and the result reports how many were queued.

A right-click "import this bookmark folder" entry is impossible: neither Chrome
nor Firefox lets an extension add context-menu items to bookmark folders or the
bookmarks manager.

## Known limits (deliberate, not bugs)

- Browser and store pages (`chrome://…`, the Web Store, PDFs) cannot be injected into. The popup
  says so; use **Save by URL**, which posts to `POST /api/ingest/url` and lets the server fetch.
- `chrome://` pages are also why there is no permanently installed content script — extraction is
  injected on demand, so a tab opened before you installed the extension still works.
- The save log lives in `chrome.storage.local` (last 30) so the popup can show progress after being
  closed; "Clear save log" never touches your documents.
- Jobs survive a service-worker restart via `chrome.storage.session` + a 30s `chrome.alarms` tick,
  but if you quit Chrome mid-index the badge resets; the document itself keeps processing when the
  API is still running, and the dashboard shows it.
