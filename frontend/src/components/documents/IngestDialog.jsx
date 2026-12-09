/**
 * "Add to knowledge base" dialog - the manual counterpart of the extension.
 *
 * Four modes, because the four ways content reaches you are different:
 *   URL      - server-side fetch (`POST /api/ingest/url`); blocked for private IPs
 *              unless ALLOW_PRIVATE_URLS is on, which is why that error is explained.
 *   HTML     - you paste markup, the server cleans it (`POST /api/ingest`);
 *              this is the same path the extension uses, so behaviour matches.
 *   Text     - notes, emails, PDF copy-paste (`POST /api/ingest/text`).
 *   Bulk     - many URLs at once (`POST /api/ingest/bulk`, max 50), fetched server
 *              side; per-item accept/reject is reported rather than lost.
 *
 * Every mode returns 202 with a job id: embedding happens in the background, so
 * the dialog reports "queued" and hands the job to the parent's watcher instead of
 * pretending to be done.
 */
import { useRef, useState } from "react";
import { ClipboardPaste, FileUp, Folder, Loader2, Zap } from "lucide-react";
import { toast } from "sonner";

import { ingestApi } from "@/lib/api.js";
import { errorMessage, useCollections, useConfig } from "@/hooks/queries.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Field, Input, Segmented, Textarea } from "@/components/ui/Forms.jsx";
import { Modal } from "@/components/ui/Overlays.jsx";
import { useLibraryStore } from "@/store/uiStore.js";

const MAX_TAGS = 12;

function parseTags(raw) {
  return String(raw ?? "")
    .split(/[,\s]+/)
    .map((tag) => tag.trim().toLowerCase().replace(/^#/, ""))
    .filter(Boolean)
    .slice(0, MAX_TAGS);
}

/** Mirror of the backend's http(s)-only rule, so the user is stopped early. */
function looksLikeUrl(value) {
  return /^https?:\/\/\S+$/i.test(String(value ?? "").trim());
}

export function IngestDialog({ open, onOpenChange, seed = {}, onQueued }) {
  const config = useConfig().data;
  const collections = useCollections().data?.items ?? [];
  // The Library's selected collection is the filing target: whatever is added
  // while a collection is selected lands in it, and the dialog says so instead
  // of silently filing under "All documents".
  const [targetCollectionId, setTargetCollectionId] = useState(
    () => useLibraryStore.getState().collectionId || "",
  );

  // Keep the selected collection selectable even before the collections query
  // resolves (or if it is missing from the list): otherwise a controlled
  // <select> with a value that has no matching <option> reports "" and the
  // filing target is lost. Synthesise a placeholder option for it.
  const collectionOptions = collections.some((collection) => collection.id === targetCollectionId)
    ? collections
    : targetCollectionId
      ? [...collections, { id: targetCollectionId, name: "Selected collection" }]
      : collections;
  const [mode, setMode] = useState("url");
  const [url, setUrl] = useState(seed.url ?? "");
  const [html, setHtml] = useState(seed.html ?? "");
  const [text, setText] = useState(seed.text ?? "");
  const [title, setTitle] = useState(seed.title ?? "");
  const [tags, setTags] = useState((seed.tags ?? []).join(", "));
  const [bulk, setBulk] = useState(seed.bulk ?? "");
  const [dropFiles, setDropFiles] = useState([]);
  const fileInputRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});

  const parsedTags = parseTags(tags);

  const close = () => {
    onOpenChange(false);
    // Reset after the exit animation starts so the content does not visibly blank out.
    setTimeout(() => {
      setResult(null);
      setFieldErrors({});
      setBusy(false);
      // Re-read the Library selection on the next open: the user may have
      // picked a different collection in the meantime.
      setTargetCollectionId(useLibraryStore.getState().collectionId || "");
    }, 150);
  };

  const validate = () => {
    const errors = {};
    if (mode === "url" && !looksLikeUrl(url)) errors.url = "Enter a full http(s) URL.";
    if (mode === "html" && html.trim().length < 200) errors.html = "That looks too short to be a page (min ~200 characters).";
    if (mode === "html" && !url.trim()) errors.url = "Give it a reference URL (used for citations).";
    if (mode === "text" && text.trim().length < 20) errors.text = "Notes need at least 20 characters.";
    if (mode === "files" && !dropFiles.length) errors.files = "Choose at least one file (.txt, .md, .html, .csv, .json or .pdf).";
    if (mode === "bulk") {
      const lines = bulk.split("\n").map((line) => line.trim()).filter(Boolean);
      if (!lines.length) errors.bulk = "Paste one URL per line.";
      else if (lines.length > 50) errors.bulk = `Bulk ingest accepts at most 50 URLs (got ${lines.length}).`;
      else if (lines.some((line) => !looksLikeUrl(line))) errors.bulk = "Every line must be a full http(s) URL.";
    }
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const submit = async () => {
    if (!validate()) return;
    setBusy(true);
    setResult(null);
    try {
      let response;
      if (mode === "url") {
        const payload = {
          url: url.trim(),
          tags: parsedTags.length ? parsedTags : undefined,
          ...(targetCollectionId ? { collection_id: targetCollectionId } : {}),
        };
        response = await ingestApi.url(payload);
      } else if (mode === "html") {
        response = await ingestApi.page({
          url: looksLikeUrl(url) ? url.trim() : `manual://pasted/${new Date().toISOString().slice(0, 16)}`,
          html_content: html,
          title: title.trim() || null,
          source: "manual",
          tags: parsedTags.length ? parsedTags : undefined,
          ...(targetCollectionId ? { collection_id: targetCollectionId } : {}),
        });
      } else if (mode === "text") {
        response = await ingestApi.text({
          text,
          title: title.trim() || null,
          url: looksLikeUrl(url) ? url.trim() : null,
          tags: parsedTags.length ? parsedTags : undefined,
          ...(targetCollectionId ? { collection_id: targetCollectionId } : {}),
        });
      } else if (mode === "files") {
        const form = new FormData();
        for (const file of dropFiles) form.append("files", file);
        if (parsedTags.length) form.append("tags", parsedTags.join(","));
        if (targetCollectionId) form.append("collection_id", targetCollectionId);
        response = await ingestApi.files(form);
      } else {
        const items = bulk
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => ({ url: line, ...(parsedTags.length ? { tags: parsedTags } : {}) }));
        response = await ingestApi.bulk({
          items,
          fetch: true,
          ...(targetCollectionId ? { collection_id: targetCollectionId } : {}),
        });
      }

      setResult(response);
      const jobs = response.job_id ? { [response.job_id]: response.document_id } : {};
      if (response.items?.length || response.accepted) {
        for (const item of response.accepted ?? []) if (item.job_id) jobs[item.job_id] = item.document_id;
      }
      onQueued?.(jobs, response);
      if (response.duplicate_of) {
        toast.info("Already in your library - nothing new to embed");
      } else if (response.accepted) {
        toast.success(`${response.count ?? response.accepted.length} page(s) queued`);
      } else {
        toast.success(`Queued: ${response.chunk_count ?? 0} chunk(s) are being embedded`);
      }
      if (response.warnings?.length) toast.warning(response.warnings.join(" · "));
    } catch (error) {
      const message = errorMessage(error);
      setFieldErrors(error?.fields ?? { form: message });
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const rejected = result?.rejected ?? [];
  const accepted = result?.accepted ?? (result?.job_id ? [result] : []);

  return (
    <Modal
      open={open}
      onOpenChange={(value) => (value ? onOpenChange(true) : close())}
      title="Add to the knowledge base"
      description="Pages are cleaned, chunked and embedded in the background; you can keep working."
      footer={
        <>
          <span className="me-auto text-[11.5px] text-muted">
            {parsedTags.length ? <Badge tone="brand">{parsedTags.join(", ")}</Badge> : "no tags"}
            {config?.limits?.max_html_chars ? <span className="ms-2">limit {Math.round(config.limits.max_html_chars / 1000)}k chars</span> : null}
          </span>
          <Button variant="ghost" onClick={close}>
            {result ? "Done" : "Cancel"}
          </Button>
          {!result ? (
            <Button variant="primary" onClick={submit} loading={busy} icon={busy ? <Loader2 className="size-4 animate-spin" /> : <Zap className="size-4" />}>
              {mode === "bulk" ? "Queue all" : mode === "files" ? "Add files" : "Save to knowledge base"}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="space-y-4">
        <Segmented
          value={mode}
          onValueChange={(value) => {
            setMode(value);
            setResult(null);
            setFieldErrors({});
          }}
          aria-label="Ingest mode"
          size="md"
          items={[
            { value: "url", label: "From URL" },
            { value: "html", label: "Paste HTML" },
            { value: "text", label: "Paste text" },
            { value: "files", label: "Files" },
            { value: "bulk", label: "Bulk URLs" },
          ]}
        />

        {result ? (
          <div className="space-y-2.5 rounded-xl border border-line bg-surface-2 p-3">
            <p className="text-[13px] font-medium">
              {accepted.length ? `${accepted.length} document(s) queued for embedding` : "Nothing queued"}
            </p>
            <ul className="space-y-1.5">
              {accepted.map((item) => (
                <li key={item.document_id ?? item.url} className="flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-muted">
                  <Badge tone="ok">{item.status ?? "accepted"}</Badge>
                  <span className="min-w-0 truncate">{item.url ?? item.title ?? item.document_id}</span>
                  {item.chunk_count ? <span>{item.chunk_count} chunks</span> : null}
                  {item.duplicate_of ? <Badge tone="info">duplicate</Badge> : null}
                </li>
              ))}
              {rejected.map((item) => (
                <li key={`${item.url ?? item.filename}-rejected`} className="flex flex-wrap items-center gap-2 font-mono text-[11.5px]">
                  <Badge tone="danger">rejected</Badge>
                  <span className="min-w-0 truncate">{item.filename ?? item.url}</span>
                  <span className="text-[color:var(--danger)]">{item.reason ?? item.error ?? ""}</span>
                </li>
              ))}
            </ul>
            <p className="text-[11.5px] leading-relaxed text-muted">
              Progress is in the sidebar's <em>Jobs</em> panel and on the dashboard. Close this dialog whenever you like -
              the work continues server-side.
            </p>
          </div>
        ) : (
          <>
            {mode === "files" ? (
              <Field
                label="Files to add"
                htmlFor="ingest-files"
                hint=".txt, .md, .html, .csv, .json or .pdf - up to 10 MB each, chunked and embedded in the background. You can also drop files onto the Library page."
                error={fieldErrors.files}
              >
                <div
                  className="rounded-xl border border-dashed border-line-strong bg-surface-2 p-4 text-center"
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => { event.preventDefault(); setDropFiles(Array.from(event.dataTransfer.files ?? [])); }}
                >
                  <FileUp className="mx-auto size-5 text-muted" aria-hidden />
                  <p className="mt-1.5 text-[12.5px] text-muted">
                    {dropFiles.length ? `${dropFiles.length} file(s) selected - drop more to replace` : "Drop files here, or"}
                  </p>
                  <input
                    ref={fileInputRef}
                    id="ingest-files"
                    type="file"
                    multiple
                    accept=".txt,.md,.markdown,.html,.htm,.csv,.json,.log,.pdf"
                    className="hidden"
                    aria-label="Choose files to add"
                    onChange={(event) => setDropFiles(Array.from(event.target.files ?? []))}
                  />
                  <Button type="button" size="sm" variant="secondary" className="mt-2" icon={<FileUp className="size-3.5" />} onClick={() => fileInputRef.current?.click()}>
                    Choose files
                  </Button>
                  {dropFiles.length ? (
                    <ul className="mt-3 space-y-1 text-left">
                      {dropFiles.map((file) => (
                        <li key={`${file.name}-${file.size}`} className="truncate font-mono text-[11.5px] text-ink-soft">
                          {file.name} <span className="text-muted">({Math.max(1, Math.round(file.size / 1024))} KB)</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </Field>
            ) : null}
            {mode === "url" || mode === "bulk" || mode === "files" ? null : (
              <Field
                label={mode === "html" ? "Reference URL (optional)" : "Source URL (optional)"}
                htmlFor="ingest-url"
                hint="Used for citations and the 'open original' link. The page is not re-fetched in this mode."
                error={fieldErrors.url}
              >
                <Input id="ingest-url" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/article" />
              </Field>
            )}

            {mode === "url" ? (
              <Field
                label="Page URL"
                htmlFor="ingest-fetch-url"
                hint="The backend fetches, cleans (Readability-style) and embeds this page. Private/localhost addresses are refused unless ALLOW_PRIVATE_URLS=true."
                error={fieldErrors.url}
              >
                <Input
                  id="ingest-fetch-url"
                  value={url}
                  autoFocus
                  onChange={(event) => setUrl(event.target.value)}
                  onKeyDown={(event) => event.key === "Enter" && submit()}
                  placeholder="https://en.wikipedia.org/wiki/Retrieval-augmented_generation"
                />
              </Field>
            ) : null}

            {mode === "html" ? (
              <Field
                label="HTML source"
                htmlFor="ingest-html"
                hint={`Full document markup. Cleaned server-side. Max ${Math.round((config?.limits?.max_html_chars ?? 200000) / 1000)}k characters.`}
                error={fieldErrors.html}
              >
                <Textarea id="ingest-html" value={html} onChange={(event) => setHtml(event.target.value)} rows={8} className="font-mono text-[12px]" placeholder="<html>..." />
              </Field>
            ) : null}

            {mode === "text" ? (
              <>
                <Field label="Title" htmlFor="ingest-title" hint="Shown in the library and in citations.">
                  <Input id="ingest-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Meeting notes - Q4 retrieval review" />
                </Field>
                <Field
                  label="Note body"
                  htmlFor="ingest-text"
                  hint={`${text.trim().length} characters · ~${Math.ceil(text.trim().length / 4)} tokens. Markdown headings are preserved as chunk breadcrumbs.`}
                  error={fieldErrors.text}
                >
                  <Textarea
                    id="ingest-text"
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    rows={10}
                    placeholder={"## Decision\n\nWe keep top_k at 6 because ...\n"}
                    className="font-mono text-[12.5px]"
                  />
                </Field>
              </>
            ) : null}

            {mode === "bulk" ? (
              <Field
                label="URLs (one per line, up to 50)"
                htmlFor="ingest-bulk"
                hint="Fetched server-side in sequence; failures are listed individually instead of aborting the batch."
                error={fieldErrors.bulk}
              >
                <Textarea
                  id="ingest-bulk"
                  value={bulk}
                  onChange={(event) => setBulk(event.target.value)}
                  rows={9}
                  className="font-mono text-[12px]"
                  placeholder={"https://example.com/a\nhttps://example.com/b"}
                />
              </Field>
            ) : null}

            <Field label="Tags" htmlFor="ingest-tags" hint="Comma separated, lower-cased, at most 12. Used by the library filter." error={fieldErrors.tags}>
              <Input id="ingest-tags" value={tags} onChange={(event) => setTags(event.target.value)} placeholder="research, ml, reading-list" />
            </Field>

            {/* Where this lands. Pre-filled from the Library's selected
                collection so adding while a collection is selected files it
                there; "All documents" is the explicit, visible opt-out. */}
            <Field
              label="Collection"
              htmlFor="ingest-collection"
              hint={
                targetCollectionId
                  ? "This will be filed in the selected collection."
                  : "This will be filed under All documents - pick a collection to file it."
              }
            >
              <div className="relative">
                <Folder className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
                <select
                  id="ingest-collection"
                  value={targetCollectionId}
                  onChange={(event) => setTargetCollectionId(event.target.value)}
                  className="h-9 w-full appearance-none rounded-lg border border-line bg-surface-2 pr-2.5 pl-8 text-sm text-ink outline-none transition-colors hover:border-line-strong focus:border-accent"
                >
                  <option value="">All documents (no collection)</option>
                  {collectionOptions.map((collection) => (
                    <option key={collection.id} value={collection.id}>
                      {collection.name}
                      {collection.document_count ? ` (${collection.document_count})` : ""}
                    </option>
                  ))}
                </select>
              </div>
            </Field>

            {fieldErrors.form ? (
              <p className="rounded-lg border border-[color:color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color:var(--danger-soft)] px-2.5 py-2 text-[12px] text-ink-soft">
                {fieldErrors.form}
              </p>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  );
}

/** Small trigger used by empty states and the top bar. */
export function IngestButton({ openDialog, variant = "primary", size = "md", children = "Add page" }) {
  return (
    <Button variant={variant} size={size} icon={<ClipboardPaste className="size-3.5" />} onClick={openDialog}>
      {children}
    </Button>
  );
}

export default IngestDialog;
