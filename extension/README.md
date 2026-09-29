# Chrome extension (Manifest V3)

Captures pages from your browser and sends them to the local API for chunking + embedding.
Dependency-free: no build step, no bundler, no `npm install` — Chrome runs these files as they are.

## Load it

1. Start the backend first (it is what the popup's green dot means): `make api`, or
   `docker compose up -d api` — then `curl -s localhost:8001/api/health` should answer.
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
shared/defaults.js             DEFAULT_SETTINGS, storage helpers (sync = settings, local = save log)
shared/extract.js              extractPage(): injected into the tab, picks the content root by
                               paragraph density and strips nav/footer/comments/forms
popup/popup.*                  page card + tags + Save page / selection / N tabs / URL + save log
options/options.*              settings form, "Test connection" with the server's own answer
icons/                         16/32/48/128 PNGs
```

## Settings that matter

| Setting | Default | Why you would change it |
| --- | --- | --- |
| API base URL | `http://127.0.0.1:8001` | Docker prod stack (single origin) → `http://localhost:3000`; another machine → its address |
| Dashboard URL | `http://127.0.0.1:5173` | where the popup's "open dashboard" arrow goes |
| Capture mode | `html` | `text` sends only visible text (smaller payload, loses headings, so citations get vaguer) |
| Max characters | `400000` | must stay ≤ the backend's `MAX_HTML_CHARS`, otherwise huge pages 422 |
| Bulk tab save | `scrape` | `fetch` lets the server download the URLs (loses logged-in pages, no JS rendering) |
| Default tags / auto tags | `""` / on | everything you save gets these, and the site host as a tag |

## Verify without Chrome

```bash
node scripts/check_extension.mjs
```

It parses the manifest, syntax-checks every module, resolves every relative import, and asserts the
popup/options message types are all handled by the worker (plus that no declared permission is
unused). The extraction heuristic itself is unit-tested from the frontend suite:
`frontend/src/__tests__/extension.test.js`.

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
