# Privacy policy — Save to Knowledge Base extension

_Last updated: 2026-12-12._

This extension saves web pages you explicitly choose into **your own**
Browser Intelligence backend (by default `http://localhost:3002` on your
machine). It has no analytics, no ads, no membership, and no servers of its
own.

## What it collects, and only when you act

- **Page content you save:** title, URL, byline/author if present, language,
  and either the cleaned page HTML or visible text (per your Capture mode
  setting) — sent only to the API base URL configured in the extension
  options (your machine by default).
- **Selections you save as notes:** the selected text, its title, and the
  page URL.
- **Bookmark folders you import:** the folder's titles and http(s) URLs,
  read only when you choose a folder and click **Import**; folder names
  become tags. No other bookmarks are read.
- **Settings:** API base URL, dashboard URL, capture preferences, default
  tags, theme, and your never-save host list — stored in
  `chrome.storage.sync` (follows your Chrome profile; Google syncs it
  between your signed-in browsers).
- **Recent-save log:** job ids, document ids, titles, URLs, statuses, and
  timestamps — stored only in `chrome.storage.local` on this machine.

## What it never collects

- Cookies, passwords, form values, browsing history beyond the tab you
  explicitly save, content from tabs you did not ask to save, or bookmarks
  outside the folder you explicitly import.
- Anything leaves your machine except the save request to **your configured
  backend**. There are no third-party endpoints, trackers, or beacons.

## Your controls

- **Never-save list** (Options): hosts that are always refused, including
  for bulk saves.
- **Clear save log** (Options) deletes the local recent-save history.
  Deleting the extension deletes all of its stored data.
- Uninstalling the extension removes its sync/local storage.

## Data retention

Saved content lives in your backend's database under your control (Library →
Move to Trash / permanent delete applies). The extension itself retains only
the settings and save log described above.
