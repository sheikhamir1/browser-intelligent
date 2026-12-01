# Design reference screenshots

These PNGs are the **UI reference targets** — the page layouts this app is built and
visually verified against. They are testing artifacts, not marketing assets.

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