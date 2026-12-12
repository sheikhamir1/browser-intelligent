# Design reference screenshots

These PNGs are the **UI reference targets** — the page layouts this app is built and
visually verified against. They are testing artifacts, not marketing assets.

> **Not to confuse with `docs/reference/`**: that folder holds as-built captures
> for theming review; this one holds the layout targets the app is built against.

> **Not to confuse with `docs/reference/`**: that folder holds as-built captures
> for theming review; this one holds the layout targets the app is built against.

| File | Page it describes |
|---|---|
| `layout-home.png` | Home — sidebar + product landing content |
| `layout-chat.png` | Chat — thread with the citation rail |
| `layout-library.png` | Library — document table + stats |
| `layout-search.png` | Retrieval lab — query + results |
| `layout-dashboard.png` | Dashboard — corpus + pipeline health |
| `layout-settings.png` | Settings — interface + provider controls |
| `layout-home-viewport.png` | Home as seen in a browser viewport |

During UI work, the page is screenshotted in the browser (Playwright MCP on :8931) and
compared with the matching reference here before a change is called done.