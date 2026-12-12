# API recipes (curl / Python / JavaScript)

Copy-paste calls against a running Browser Intelligence backend. The same
recipes are in **Settings → API recipes** inside the app. Base URL below is
`http://localhost:8003` (this repo's native-port pin — the code default is `:8001`;
if your backend runs elsewhere, swap it). Against the Docker stack, use the web origin
`http://localhost:3002` instead (nginx proxies `/api`). No API key is needed on this
loopback-only app.
Interactive schema: `http://localhost:8003/docs`.

> **Windows PowerShell:** plain `curl` there is an alias for `Invoke-WebRequest`
> and rejects `-X/-H/-d`; and PowerShell also mangles quoted JSON when calling
> `curl.exe` directly. The reliable native form is `Invoke-RestMethod`
> (single line, paste anywhere):
>
> ```powershell
> Invoke-RestMethod -Method Post -Uri http://localhost:8003/api/ingest/url -ContentType "application/json" -Body '{"url": "https://en.wikipedia.org/wiki/HTTP"}'
> ```
>
> All curl examples below are single-line on purpose, so they paste-run in bash,
> zsh, and cmd alike; never use `\` line continuations in PowerShell.

## Save a page by URL

```bash
curl -X POST http://localhost:8003/api/ingest/url -H "Content-Type: application/json" -d '{"url": "https://en.wikipedia.org/wiki/HTTP"}'
# PowerShell: curl.exe -X POST http://localhost:8003/api/ingest/url -H "Content-Type: application/json" -d '{"url": "https://en.wikipedia.org/wiki/HTTP"}'
# → 202 {"document_id": "...", "job_id": "...", "status": "queued", ...}
```

Poll progress: `GET /api/ingest/status/{job_id}`.

## Save pasted text / a note

```bash
curl -X POST http://localhost:8003/api/ingest/text -H "Content-Type: application/json" -d '{"title": "Release notes", "text": "...", "tags": ["release"]}'
```

## Ask a question (non-streaming)

```bash
curl -X POST http://localhost:8003/api/chat -H "Content-Type: application/json" -d '{"message": "What did I save about chunk overlaps?"}'
```

For token-by-token answers use `POST /api/chat/stream` (Server-Sent Events;
the app's own chat box uses this).

## Search passages directly

```bash
curl -X POST http://localhost:8003/api/search -H "Content-Type: application/json" -d '{"query": "chunk overlap", "top_k": 3, "hybrid": true}'
# → {"hits": [{"title": "...", "similarity": 0.71, ...}], ...}
```

## List / inspect documents

```bash
curl "http://localhost:8003/api/documents?limit=25&sort=newest"
curl http://localhost:8003/api/documents/{document_id}/preview
```

## Export / import the whole library

```bash
curl http://localhost:8003/api/documents/export -o export.json
curl -X POST http://localhost:8003/api/documents/import -H "Content-Type: application/json" -d @export.json
# Passphrase-encrypted variant (Settings → Library → Encrypted…):
curl -X POST http://localhost:8003/api/documents/export/encrypted -H "Content-Type: application/json" -d '{"passphrase": "correct horse battery"}'
```

## Python (requests)

```python
import requests

BASE = "http://localhost:8003"

r = requests.post(f"{BASE}/api/ingest/url", json={"url": "https://example.com/a"})
r.raise_for_status()

r = requests.post(f"{BASE}/api/chat", json={"message": "Summarise my saved pages"})
print(r.json()["answer"])
```

## JavaScript (fetch)

```js
const r = await fetch("http://localhost:8003/api/search", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ query: "chunk overlap", top_k: 3, hybrid: true }),
});
const data = await r.json();
```

## Webhooks (F-DEV-07)

Subscribe in **Settings → Webhooks**. The app POSTs JSON to your URL when
events happen — `document.saved`, `embedding.completed`, `embedding.failed`,
`document.deleted` — with headers `X-BI-Event` and, when a secret is set,
`X-BI-Signature: sha256=<hmac hex of the raw body>`. Payloads carry ids,
titles, URLs and counts only — never page text.

Minimal receiver (Python):

```python
import hashlib, hmac, json
from http.server import BaseHTTPRequestHandler, HTTPServer

SECRET = b"your-secret-from-settings"

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        expected = "sha256=" + hmac.new(SECRET, body, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, self.headers.get("X-BI-Signature", "")):
            return self.send_response(401), self.end_headers()
        event = json.loads(body)
        print("got", event["event"], event["data"])
        self.send_response(204); self.end_headers()

HTTPServer(("127.0.0.1", 9999), Handler).serve_forever()
```

Use **Test** on the subscription row to verify delivery + signature before
relying on real events.
