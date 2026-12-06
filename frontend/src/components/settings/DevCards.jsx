/**
 * Developer cards (F-DEV-06 snippets, F-DEV-07 webhooks).
 *
 * WebhooksCard manages outbound subscriptions; deliveries are signed
 * HMAC-SHA256 when a secret is set (auto-generated otherwise and shown
 * once in the save toast — copy it into your receiver then).
 * ApiSnippetsCard holds copy-paste curl/Python/JavaScript recipes against
 * the same-origin API; the base URL prefers the canonical backend port.
 */
import { useState } from "react";
import { Check, Code2, Copy, Send, Webhook, X } from "lucide-react";

import { copyText } from "@/lib/format.js";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { Field, Input, Select, Segmented, Switch } from "@/components/ui/Forms.jsx";
import { Card, CardBody, CardHeader, EmptyState, ErrorState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import {
  errorMessage,
  useCreateWebhook,
  useDeleteWebhook,
  useTestWebhook,
  useUpdateWebhook,
  useWebhooks,
} from "@/hooks/queries.js";

const EVENT_TYPES_FALLBACK = ["document.saved", "embedding.completed", "embedding.failed", "document.deleted"];

export function WebhooksCard() {
  const webhooks = useWebhooks();
  const createWebhook = useCreateWebhook();
  const updateWebhook = useUpdateWebhook();
  const deleteWebhook = useDeleteWebhook();
  const testWebhook = useTestWebhook();
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [events, setEvents] = useState(["document.saved", "embedding.completed"]);
  const eventTypes = webhooks.data?.event_types?.length ? webhooks.data.event_types : EVENT_TYPES_FALLBACK;

  const toggleEvent = (event) =>
    setEvents((previous) => (previous.includes(event) ? previous.filter((e) => e !== event) : [...previous, event]));

  const submit = (event) => {
    event.preventDefault();
    if (!url.trim() || !events.length) return;
    createWebhook.mutate(
      { url: url.trim(), events, secret: secret.trim() || undefined },
      {
        onSuccess: () => {
          setUrl("");
          setSecret("");
        },
      },
    );
  };

  return (
    <Card>
      <CardHeader
        icon={<Webhook className="size-4" aria-hidden />}
        title="Webhooks"
        subtitle="The app POSTs a small JSON event to your URL whenever something happens (saved, embedded, failed, deleted). Optional HMAC secret signs each delivery (X-BI-Signature). Payloads carry titles/URLs/counts only — never page text."
      />
      <CardBody className="space-y-3">
        {webhooks.isLoading ? (
          <SkeletonRows rows={2} />
        ) : webhooks.isError ? (
          <ErrorState title="Could not load webhooks" error={errorMessage(webhooks.error)} onRetry={() => webhooks.refetch()} />
        ) : !webhooks.data?.items?.length ? (
          <EmptyState
            icon={Webhook}
            title="No webhooks yet"
            description="Add your receiver URL below — e.g. a tiny local server or a notification relay — and pick which events it should hear about."
          />
        ) : (
          <ul className="space-y-1.5">
            {webhooks.data.items.map((hook) => (
              <li key={hook.id} className="rounded-xl border border-line bg-surface-2 px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink" title={hook.url}>{hook.url}</span>
                  <Switch
                    bare
                    label={`Enable webhook ${hook.url}`}
                    checked={Boolean(hook.enabled)}
                    onCheckedChange={(enabled) => updateWebhook.mutate({ id: hook.id, enabled })}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Send className="size-3.5" />}
                    loading={testWebhook.isPending}
                    onClick={() => testWebhook.mutate(hook.id)}
                  >
                    Test
                  </Button>
                  <IconButton
                    label={`Delete webhook ${hook.url}`}
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => deleteWebhook.mutate(hook.id)}
                  >
                    <X className="size-3.5" />
                  </IconButton>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1">
                  {(hook.events ?? []).map((event) => (
                    <Badge key={event} tone="neutral" mono>{event}</Badge>
                  ))}
                  {hook.secret ? (
                    <span className="font-mono text-[10.5px] text-muted" title={hook.secret}>
                      secret {hook.secret.slice(0, 6)}…
                    </span>
                  ) : (
                    <span className="text-[10.5px] text-muted">unsigned</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={submit} className="space-y-2.5 border-t border-line pt-3">
          <Field
            label="Receiver URL"
            hint="Where events are POSTed, e.g. http://localhost:9999/hook — use a URL you control and trust."
          >
            <Input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="http://localhost:9999/hook"
              aria-label="Webhook receiver URL"
            />
          </Field>
          <Field label="Events">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Webhook events">
              {eventTypes.map((event) => {
                const active = events.includes(event);
                return (
                  <button
                    key={event}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleEvent(event)}
                    className={
                      active
                        ? "rounded-full border border-[color:var(--brand)] bg-[color:var(--accent-soft)] px-2.5 py-1 font-mono text-[11px] text-ink"
                        : "rounded-full border border-line px-2.5 py-1 font-mono text-[11px] text-muted hover:text-ink"
                    }
                  >
                    {event}
                  </button>
                );
              })}
            </div>
          </Field>
          <Field label="Signing secret (optional)" hint="Leave empty to auto-generate one — it's shown once in the confirmation toast. Verify it in your receiver with HMAC-SHA256 over the raw body.">
            <Input
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              placeholder="Leave empty to auto-generate"
              aria-label="Webhook signing secret (optional)"
            />
          </Field>
          <Button type="submit" size="sm" variant="secondary" icon={<Webhook className="size-3.5" />} loading={createWebhook.isPending}>
            Add webhook
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}

// --------------------------------------------------------------------------- //
// API recipes (F-DEV-06)
// --------------------------------------------------------------------------- //

function apiBase() {
  if (typeof window === "undefined") return "http://localhost:8001";
  const host = window.location.hostname || "localhost";
  return `http://${host}:8001`;
}

function recipeSnippets(base) {
  // curl recipes are deliberately ONE line each: they paste-run identically in
  // bash, zsh, cmd, and PowerShell (as curl.exe — plain `curl` in PowerShell is
  // Invoke-WebRequest and rejects -X/-H/-d; multi-line \ continuations break it).
  // PowerShell quotes JSON arguments badly when calling native exes, so Windows
  // users get a native Invoke-RestMethod tab instead (q.v. API-RECIPES.md).
  return [
    {
      id: "save-url",
      label: "Save a page by URL",
      curl: `curl -X POST ${base}/api/ingest/url -H "Content-Type: application/json" -d '{"url": "https://en.wikipedia.org/wiki/HTTP"}'`,
      powershell: `Invoke-RestMethod -Method Post -Uri ${base}/api/ingest/url -ContentType "application/json" -Body '{"url": "https://en.wikipedia.org/wiki/HTTP"}'`,
      python: `import requests

r = requests.post("${base}/api/ingest/url", json={
    "url": "https://en.wikipedia.org/wiki/HTTP",
})
r.raise_for_status()
print(r.json())  # {"document_id": "...", "job_id": "...", ...}`,
      javascript: `const r = await fetch("${base}/api/ingest/url", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: "https://en.wikipedia.org/wiki/HTTP" }),
});
console.log(await r.json());`,
    },
    {
      id: "save-text",
      label: "Save pasted text / a note",
      curl: `curl -X POST ${base}/api/ingest/text -H "Content-Type: application/json" -d '{"title": "Release notes", "text": "...", "tags": ["release"]}'`,
      powershell: `Invoke-RestMethod -Method Post -Uri ${base}/api/ingest/text -ContentType "application/json" -Body '{"title": "Release notes", "text": "...", "tags": ["release"]}'`,
      python: `import requests

r = requests.post("${base}/api/ingest/text", json={
    "title": "Release notes",
    "text": "...",
    "tags": ["release"],
})
r.raise_for_status()
print(r.json())`,
      javascript: `const r = await fetch("${base}/api/ingest/text", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ title: "Release notes", text: "...", tags: ["release"] }),
});
console.log(await r.json());`,
    },
    {
      id: "ask",
      label: "Ask a question (non-streaming)",
      curl: `curl -X POST ${base}/api/chat -H "Content-Type: application/json" -d '{"message": "What did I save about chunk overlaps?"}'`,
      powershell: `Invoke-RestMethod -Method Post -Uri ${base}/api/chat -ContentType "application/json" -Body '{"message": "What did I save about chunk overlaps?"}'`,
      python: `import requests

r = requests.post("${base}/api/chat", json={
    "message": "What did I save about chunk overlaps?",
})
r.raise_for_status()
data = r.json()
print(data["answer"])
print(data["sources"])  # cited passages`,
      javascript: `const r = await fetch("${base}/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ message: "What did I save about chunk overlaps?" }),
});
const data = await r.json();
console.log(data.answer);`,
    },
    {
      id: "search",
      label: "Search passages directly",
      curl: `curl -X POST ${base}/api/search -H "Content-Type: application/json" -d '{"query": "chunk overlap", "top_k": 3, "hybrid": true}'`,
      powershell: `Invoke-RestMethod -Method Post -Uri ${base}/api/search -ContentType "application/json" -Body '{"query": "chunk overlap", "top_k": 3, "hybrid": true}'`,
      python: `import requests

r = requests.post("${base}/api/search", json={
    "query": "chunk overlap", "top_k": 3, "hybrid": True,
})
r.raise_for_status()
for hit in r.json()["hits"]:
    print(hit["similarity"], hit["title"])`,
      javascript: `const r = await fetch("${base}/api/search", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ query: "chunk overlap", top_k: 3, hybrid: true }),
});
const data = await r.json();
console.log(data.hits.map((h) => h.title));`,
    },
    {
      id: "export",
      label: "Export the whole library (JSON)",
      curl: `curl ${base}/api/documents/export -o browser-intelligence-export.json`,
      powershell: `Invoke-WebRequest -Uri ${base}/api/documents/export -OutFile browser-intelligence-export.json`,
      python: `import requests

r = requests.get("${base}/api/documents/export")
r.raise_for_status()
open("browser-intelligence-export.json", "wb").write(r.content)`,
      javascript: `const r = await fetch("${base}/api/documents/export");
const blob = await r.blob();
// save blob with your favourite download helper`,
    },
  ];
}

export function ApiSnippetsCard() {
  const [language, setLanguage] = useState("curl");
  const [recipeId, setRecipeId] = useState("save-url");
  const [copied, setCopied] = useState(false);
  const base = apiBase();
  const recipes = recipeSnippets(base);
  const recipe = recipes.find((r) => r.id === recipeId) ?? recipes[0];
  const code = recipe[language] ?? recipe.curl;

  const copy = async () => {
    await copyText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <Card>
      <CardHeader
        icon={<Code2 className="size-4" aria-hidden />}
        title="API recipes"
        subtitle={`Copy-paste calls against this backend (${base}). On Windows PowerShell use the PowerShell tab (plain curl there is Invoke-WebRequest, and it mangles quoted JSON to curl.exe). The same recipes live in API-RECIPES.md in the Docs dock. No API key needed on this loopback-only app.`}
      />
      <CardBody className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={recipeId} onChange={(event) => setRecipeId(event.target.value)} aria-label="API recipe" className="w-56">
            {recipes.map((r) => (
              <option key={r.id} value={r.id}>{r.label}</option>
            ))}
          </Select>
          <Segmented
            value={language}
            onValueChange={setLanguage}
            aria-label="Snippet language"
            items={[
              { value: "curl", label: "curl" },
              { value: "powershell", label: "PowerShell" },
              { value: "python", label: "Python" },
              { value: "javascript", label: "JavaScript" },
            ]}
          />
          <Button size="sm" variant="secondary" icon={copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} onClick={() => void copy()}>
            {copied ? "Copied" : "Copy"}
          </Button>
        </div>
        <pre className="overflow-x-auto rounded-xl border border-line bg-surface-2 p-3 font-mono text-[11px] leading-relaxed text-ink-soft" aria-label={`${recipe.label} (${language})`}>
          {code}
        </pre>
        <p className="text-[11.5px] leading-relaxed text-muted">
          Full streaming chat, pagination, conversations and encrypted export/import are documented in
          {" "}<span className="font-mono text-ink-soft">API-RECIPES.md</span> (Docs dock) and the live OpenAPI
          page at <span className="font-mono text-ink-soft">{base}/docs</span>.
        </p>
      </CardBody>
    </Card>
  );
}
