# Use the browser extension ("Save to Knowledge Base")

One-click saving into your Browser Intelligence library: save the current page,
a text selection, all readable tabs, or any URL — without opening the Library
first. Chrome 116 or newer is required (Edge and Brave work the same way).

## Before you start

The app itself must be running:

- **Docker (recommended):** `.\scripts\docker-up.ps1` — web app on
  `http://localhost:3002` (its nginx also proxies the API, which is what the
  extension talks to).
- **Native local dev:** backend on `http://localhost:8001` by default (this repo's `.env`
  pins `:8003`; see `START-SERVER.md`), frontend on `http://localhost:5173` (`:5175` with
  `frontend/.env`).

If your backend has an app lock (`APP_LOCK_PASSPHRASE` set), you also need that
passphrase in step 3 below.

## 1. Install the extension (unpacked)

1. Open your browser's extensions page:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select the **`extension`** folder inside this project
   (the folder that contains `manifest.json`).
5. "Save to Knowledge Base" appears in your toolbar. (Pin it if you don't see
   it: click the puzzle-piece icon → pin it.)
6. The "developer mode extensions" warning banner is normal for unpacked
   extensions — you can dismiss it.

To update the extension later: repeat steps 3–4 after pulling new code
(Chrome asks to replace the loaded copy).

## 2. Point it at your backend (first time only)

1. Click the extension icon → gear icon (or right-click the icon → Options).
2. **API base URL** — leave the default for Docker:
   - Docker stack: `http://localhost:3002` (already the default)
   - Native backend: `http://localhost:8001` (code default; this repo's `.env` pins `:8003`)
   - Other machine / LAN: `http://<host>:<port>` of wherever the backend runs
3. **Dashboard URL** — where the popup's "open dashboard" arrow goes.
   Default `http://localhost:3002` (Docker); native Vite dev:
   `http://localhost:5173`.
4. Click **Test connection**. You should see
   `Reachable at ... - ok`.
   - If it says the backend is **locked**, do step 3 (below), then test again.
   - If it cannot connect, the backend/Docker stack is not running or the
     port is wrong — fix that first, then test again.
5. Click **Save options**.

> Already had the extension installed before? Your saved settings win over the
> new defaults. If saves fail with "Cannot reach", open Options and update the
> API base URL by hand (Docker `http://localhost:3002` / native
> `http://localhost:8001` (or `:8003` with this repo's `.env`)), then Save + Test connection.

## 3. Unlock (only if your backend has an app lock)

If you set `APP_LOCK_PASSPHRASE` on the backend, do this once per browser:

1. In Options, find the **App lock** section.
2. Type the passphrase and click **Unlock**.
3. You should see "Unlocked - saves will carry the token."

Notes:

- Wrong passphrase → "Incorrect passphrase". Try again.
- The passphrase itself is never saved. Only the resulting token is stored,
  and only on this machine (`chrome.storage.local`) — it is never synced.
- Skip this section entirely if your backend has no lock.

## 4. Optional: file every save into a collection

By default, extension saves are **unfiled** (they show under "All documents"
in the Library; you can move them into collections there).

To file them automatically:

1. In Options → **Default collection for new saves**, pick a collection.
   (The list loads from your backend — if it's empty, unlock first, step 3.)
2. Click **Save options**.

Every page, selection, URL fetch, bulk save and bookmark-folder import now
lands in that collection. Clear it back to "No collection" any time to save
unfiled again.

## 5. Optional: capture & safety settings

In Options you can also set:

- **Capture mode** — cleaned page HTML (recommended; keeps headings for
  citations) or visible text only (smaller, less structure).
- **Maximum characters per page** — very long pages are cut off before sending.
- **Bulk tab save** — scrape each tab in your browser (works for logged-in
  pages) or let the server fetch each URL.
- **Default tags** — comma-separated tags added to every save.
- **Never save these sites** — one host per line (`*.example.com` allowed).
  Matching pages are refused everywhere (popup, right-click menu, bulk).
- **Theme** — popup/options appearance.

Click **Save options** after any change.

## 6. Save things

Click the extension icon on any normal web page:

- **Save this page** — saves the readable article on the current tab.
- **Save selection** — select some text on the page first, then save just
  that text as a note (also: right-click → "Save selection as a note").
- **Save N tabs** — saves the other readable tabs in this window in one go
  (it asks first when there are more than three).
- **Fetch** — type any URL and let the server fetch + index it (useful for
  pages an extension cannot read, e.g. PDFs or browser pages).
- **Tags for this save** — optional tags for this one save (max 12 total,
  including your default/auto tags).
- Right-click any page/link for the three context-menu saves.

After saving:

- The popup shows **Recent saves** with live progress; the toolbar badge
  counts saves still indexing. Closing the popup does not cancel a save.
- The dashboard (grid icon, top-right of the popup) opens the Library.
  Documents appear there once indexing finishes (usually seconds).

Pages the extension cannot read (browser pages like `chrome://…`, the Web
Store, PDFs) show a friendly message — use **Fetch** (paste the URL) or
select text and use **Save selection** for those.

## 7. Import a whole bookmark folder

You can import every page from one of your browser's bookmark folders in a
single step:

1. Open the popup and expand **Import a bookmark folder**.
2. Pick the folder (indented under its parent folder; a filter box appears when
   there are more than six folders). The number of importable links is shown.
3. Click **Import** on that row.

What happens:

- Folder names become tags on the imported documents, so an import arrives
  organized instead of flat.
- Pages are fetched and indexed **in the background** by the backend — the
  popup returns immediately. Open the dashboard → Library (or its jobs list) to
  watch progress; a large folder can take a while.
- Only `http(s)` links are imported; duplicates and browser-internal links
  (`chrome://…`) are skipped. Hosts on your **Never save** list are skipped
  too, and the popup reports how many were.
- The import is filed into your **Default collection** (step 4), when one is
  set.
- Folders with more than 50 links ask for confirmation first.

> There is no "Save this folder" right-click menu: Chrome and Firefox do not let
> extensions add context-menu items to bookmark folders or the bookmarks
> manager. This popup panel is the supported way to do it.
>
> Firefox note: the same panel works in Firefox (load the folder as a temporary
> add-on from `about:debugging`); folder names from Firefox are used as tags the
> same way.

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| "Cannot reach …" / Test connection fails | Backend not running, or wrong API base URL. Start the stack (`.\scripts\docker-up.ps1` or the native backend), then set API base URL in Options (Docker `http://localhost:3002`, native `http://localhost:8001` (or `:8003` with this repo's `.env`)), Save, Test again. |
| Saves fail / "App is locked…" | Your backend has an app lock and the extension has no token. Options → App lock → passphrase → **Unlock** (step 3). |
| "Incorrect passphrase" | Typo, or the backend's `APP_LOCK_PASSPHRASE` changed. The token is per-passphrase — unlock again after any change. |
| "This page cannot be read by an extension…" | Browser/store/PDF page. Use the URL box + **Fetch**, or select text → **Save selection**. |
| Saves land unfiled | Set **Default collection** in Options (step 4), or move them in the Library afterwards. |
| Green dot but saves fail with 401 | Locked backend (health is exempt from the lock, saves are not). Unlock per step 3. |
| Extension won't load / red errors on `chrome://extensions` | Developer mode must be ON, and Load unpacked must point at the `extension/` folder (the one containing `manifest.json`). Chrome 116+ required. |
| Old settings stuck after updating | Saved settings override new defaults. Re-enter API base URL / Dashboard URL in Options (step 2 note). |

## Privacy, in short

- Page content goes only to **your** backend at the URL you configured.
  Nothing is sent anywhere else; no cookies, form values or passwords are sent.
- The app-lock token (if any) stays in this browser profile on this machine.
- "Never save" hosts are checked before anything is scraped or sent.
