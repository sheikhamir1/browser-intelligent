/**
 * Document reader drawer (spec §15 "document preview").
 *
 * Answers three questions in one place, which is what you actually want when a
 * citation looks off:
 *   1. what did we capture? (metadata + extraction stats)
 *   2. how was it cut up?   (chunk list with heading path, block type, token size,
 *                           embedding state per chunk)
 *   3. is the text sane?    (raw chunk content, with the active search term marked)
 *
 * Chunks are paged from `GET /api/documents/{id}/preview` (default page size 20)
 * instead of shipping a 2 MB document into the client.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Clock,
  ExternalLink,
  FileText,
  Folder,
  Hash,
  Layers,
  Link2,
  RefreshCcw,
  Save,
  Search,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";

import { cn, fullTime, hostOf, number as fmtNumber, relativeTime, tokenEstimate } from "@/lib/format.js";
import { useDrawerStore } from "@/store/uiStore.js";
import { Badge, Button, IconButton, StatusBadge, TagChip } from "@/components/ui/Button.jsx";
import { Card, EmptyState, ErrorState, Progress, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { ConfirmDialog, Drawer, Tooltip } from "@/components/ui/Overlays.jsx";
import { Input } from "@/components/ui/Forms.jsx";
import { isJobActive, useCollections, useDeleteDocuments, useDocument, useDocumentPreview, useJobWatcher, useOrganizeDocument, useReindexDocument, useUpdateTags } from "@/hooks/queries.js";

const PAGE_SIZE = 20;

/** Highlight the search term inside a chunk without using innerHTML. */
function Marked({ text, term }) {
  if (!term || term.length < 2) return text;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = String(text).split(new RegExp(`(${escaped})`, "gi"));
  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className="rounded bg-[color:var(--warn-soft)] px-0.5 text-ink">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

function TagEditor({ tags, onSave, onCancel, saving }) {
  const [draft, setDraft] = useState((tags ?? []).join(", "));
  return (
    <div className="rounded-xl border border-line bg-surface-2 p-2.5">
      <label htmlFor="tag-editor" className="mb-1 block text-[12px] font-medium text-ink-soft">
        Tags (comma separated, max 12 - replaces the current set)
      </label>
      <div className="flex items-center gap-2">
        <Input
          id="tag-editor"
          value={draft}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          placeholder="research, ml, to-summarise"
          className="bg-surface"
        />
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          icon={<Save className="size-3.5" />}
          onClick={() =>
            onSave(
              draft
                .split(",")
                .map((tag) => tag.trim().toLowerCase())
                .filter(Boolean)
                .slice(0, 12),
            )
          }
        >
          Save
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel} icon={<X className="size-3.5" />}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Metadata strip; `null`/empty values are dropped so it never shows a row of dashes. */
function Meta({ icon: Icon, label, value, title }) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div className="min-w-0" title={title ?? String(value)}>
      <dt className="flex items-center gap-1 text-[10.5px] font-semibold tracking-wide text-muted uppercase">
        {Icon ? <Icon className="size-3" aria-hidden /> : null}
        {label}
      </dt>
      <dd className="mt-0.5 truncate text-[12.5px] text-ink">{value}</dd>
    </div>
  );
}

/**
 * @param {{documentId?: string|null, open: boolean, onClose: ()=>void, initialTab?: string,
 *          onDeleted?: (id: string)=>void}} props
 * Deleting/reindexing are wired here (not in the parent) because the drawer is the
 * one place that knows the full document, and the mutations already invalidate the
 * shared queries - so the table behind it updates without any prop plumbing.
 */
/** @param {{documentId, open, onClose, initialTab, onDeleted}} props */
export function DocumentPreviewDrawer({ documentId, open, onClose, initialTab = "chunks", onDeleted }) {
  const { data: document, isLoading, error, refetch } = useDocument(open ? documentId : null);
  const [offset, setOffset] = useState(0);
  const [tab, setTab] = useState(initialTab);
  const [term, setTerm] = useState("");
  const [editingTags, setEditingTags] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** F-UX-12 reading mode: distraction-free article view of the chunk text. */
  const [reading, setReading] = useState(false);
  const organizeRef = useRef(null);
  const collectionsQuery = useCollections();
  const organize = useOrganizeDocument();

  const preview = useDocumentPreview(open ? documentId : null, { limit: PAGE_SIZE, offset });
  const updateTags = useUpdateTags();
  const reindex = useReindexDocument();
  const remove = useDeleteDocuments();

  // The page the caller asked for, and the exact chunk inside it. Both live in
  // the store because `openAtChunk` is how a citation, a search hit or a job row
  // says "show me *this* chunk" - and the drawer used to drop that intent on the
  // floor by resetting to offset 0 on every open, landing the user on chunk 1 of
  // a 74-chunk page with no way to tell which chunk they had clicked.
  const pendingAction = useDrawerStore((state) => state.pending);
  const clearPending = useDrawerStore((state) => state.clearPending);
  const focusChunk = useDrawerStore((state) => state.focusChunk);
  const clearFocusChunk = useDrawerStore((state) => state.clearFocusChunk);
  const setStoreOffset = useDrawerStore((state) => state.setChunkOffset);

  useEffect(() => {
    // Seed from the requested page, not 0. Read through `getState()` so this
    // effect stays keyed on *opening* a document: paging also writes the store
    // offset, and depending on it here would re-run the reset (dropping the tab
    // and the tag editor) every time the user pressed Next.
    setOffset(useDrawerStore.getState().chunkOffset);
    setEditingTags(false);
    setReading(false);
    setTab(initialTab);
  }, [documentId, initialTab, open]);

  // "Edit tags" from the table menu opens the drawer *and* the tag editor.
  useEffect(() => {
    if (open && pendingAction?.openTagEditor) {
      setEditingTags(true);
      clearPending();
    }
    if (open && pendingAction?.focusOrganize) {
      // "Collection & star…" from the row menu (F-UX-03/10): land on the controls.
      organizeRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
      clearPending();
    }
  }, [open, pendingAction, clearPending]);

  // Esc leaves reading mode without closing the drawer (F-UX-12).
  useEffect(() => {
    if (!reading || !open) return;
    const onKey = (event) => {
      if (event.key === "Escape") setReading(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [reading, open]);

  // Scroll the requested chunk into view once its page has loaded. Keyed on the
  // loaded chunk ids, because the page arrives after the offset change and the
  // node does not exist until then - running this on `focusChunk` alone would
  // fire against an empty list.
  const focusRef = useRef(null);
  const loadedIds = useMemo(
    () => (preview.data?.chunks ?? []).map((chunk) => chunk.id).join(","),
    [preview.data],
  );
  useEffect(() => {
    if (focusChunk === null || !open || !focusRef.current) return;
    focusRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focusChunk, loadedIds, open, tab]);

  // The highlight is transient: it marks where you landed, then gets out of the
  // way so the reader is not stuck looking at a permanent ring. Clearing the
  // store value too keeps a later reopen from re-highlighting a stale chunk.
  useEffect(() => {
    if (focusChunk === null || !open) return;
    const timer = setTimeout(() => clearFocusChunk(), 2400);
    return () => clearTimeout(timer);
  }, [focusChunk, open, clearFocusChunk]);

  const chunks = useMemo(() => preview.data?.chunks ?? [], [preview.data]);
  const totalChunks = preview.data?.total_chunks ?? document?.chunk_count ?? 0;
  const job = document?.job ?? null;
  // Poll only while the job is actually running; a finished job is cached and
  // needs no watcher (and re-opening the drawer must not start a timer).
  const watcher = useJobWatcher(job && isJobActive(job.status) && open ? { [job.id]: documentId } : {});
  const watched = job ? watcher.progress?.[job.id] : null;
  const liveJob = watched
    ? {
        ...job,
        status: watched.status ?? job.status,
        percent: watched.progress?.percent ?? job.percent,
        embedded_chunks: watched.progress?.embedded ?? job.embedded_chunks,
        total_chunks: watched.progress?.total ?? job.total_chunks,
        failed_chunks: watched.progress?.failed ?? job.failed_chunks,
        error_message: watched.error_message ?? job.error_message,
      }
    : job;

  const filtered = useMemo(() => {
    if (term.trim().length < 2) return chunks;
    const needle = term.trim().toLowerCase();
    return chunks.filter((chunk) => `${chunk.content ?? ""} ${chunk.heading_path ?? ""}`.toLowerCase().includes(needle));
  }, [chunks, term]);

  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(totalChunks / PAGE_SIZE));

  return (
    <>
      <Drawer
        open={open}
        onOpenChange={(value) => (value ? null : onClose())}
        title={document?.title ?? "Document"}
        subtitle={
          document ? (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <StatusBadge status={liveJob?.status ?? document.ingestion_status} />
              <span className="font-mono">{hostOf(document.url)}</span>
              <span>·</span>
              <span>saved {relativeTime(document.created_at)}</span>
            </span>
          ) : (
            "loading..."
          )
        }
        actions={
          document ? (
            <>
              <Tooltip content={reading ? "Exit reading mode (Esc)" : "Reading mode - clean, distraction-free text"}>
                <IconButton
                  label={reading ? "Exit reading mode" : "Reading mode"}
                  variant="ghost"
                  size="icon"
                  aria-pressed={reading}
                  onClick={() => setReading((value) => !value)}
                >
                  <BookOpen className="size-4" />
                </IconButton>
              </Tooltip>
              {String(document.url).startsWith("http") ? (
                <Tooltip content="Open the original page">
                  <IconButton
                    label="Open original URL"
                    variant="ghost"
                    size="icon"
                    onClick={() => window.open(document.url, "_blank", "noopener")}
                  >
                    <ExternalLink className="size-4" />
                  </IconButton>
                </Tooltip>
              ) : null}
              <Tooltip content="Re-chunk and re-embed from the stored text">
                <span>
                  <IconButton
                    label="Re-index document"
                    variant="ghost"
                    size="icon"
                    disabled={isJobActive(liveJob?.status)}
                    onClick={() => reindex.mutate(document.id)}
                  >
                    <RefreshCcw className="size-4" />
                  </IconButton>
                </span>
              </Tooltip>
              <Tooltip content="Delete this document">
                <IconButton label="Delete document" variant="ghost" size="icon" onClick={() => setConfirmDelete(true)}>
                  <Trash2 className="size-4 text-[color:var(--danger)]" />
                </IconButton>
              </Tooltip>
            </>
          ) : null
        }
      >
        {isLoading ? (
          <div className="p-4">
            <SkeletonRows rows={5} />
          </div>
        ) : error ? (
          <ErrorState title="Could not load this document" error={error?.message} onRetry={refetch} />
        ) : document ? (
          <div className="flex h-full flex-col">
            <div className={cn("border-b border-line px-4 py-3", reading && "hidden")}>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
                <Meta icon={Layers} label="Chunks" value={`${fmtNumber(document.chunk_count)} (${fmtNumber(liveJob?.embedded_chunks ?? document.chunk_count)} embedded)`} />
                <Meta icon={FileText} label="Words" value={fmtNumber(document.word_count)} />
                <Meta label="Characters" value={fmtNumber(document.char_count)} />
                <Meta label="Reading time" value={document.reading_minutes ? `${document.reading_minutes} min` : null} />
                <Meta icon={Hash} label="Source" value={document.source} />
                <Meta icon={Clock} label="Updated" value={fullTime(document.updated_at)} title={relativeTime(document.updated_at)} />
                <Meta label="Language" value={document.language} />
                <Meta label="Author" value={document.author} />
                <Meta label="Site" value={document.site_name} />
                <Meta
                  label="Extractor"
                  value={document.extraction_stats?.blocks ? `${document.extraction_stats.blocks} blocks` : null}
                  title={JSON.stringify(document.extraction_stats ?? {})}
                />
                <Meta label="Prep time" value={document.extraction_stats?.prepared_ms ? `${Math.round(document.extraction_stats.prepared_ms)} ms` : null} />
                <Meta label="Words/chunk" value={document.chunk_count ? Math.round((document.word_count ?? 0) / document.chunk_count) : null} />
              </dl>

              {String(document.url).startsWith("http") ? (
                <a
                  href={document.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="mt-3 flex items-center gap-1.5 truncate font-mono text-[11.5px] text-muted hover:text-[color:var(--brand)]"
                  title={document.url}
                >
                  <Link2 className="size-3 shrink-0" aria-hidden />
                  {document.url}
                </a>
              ) : null}

              {document.error_message ? (
                <p className="mt-2 rounded-lg border border-[color:color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color:var(--danger-soft)] px-2.5 py-1.5 text-[12px] text-ink-soft">
                  {document.error_message}
                </p>
              ) : null}

              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {(document.tags ?? []).map((tag) => (
                  <TagChip key={tag} tag={tag} />
                ))}
                {!editingTags ? (
                  <button
                    type="button"
                    onClick={() => setEditingTags(true)}
                    className="rounded-md border border-dashed border-line-strong px-1.5 py-0.5 text-[11px] text-muted hover:text-ink"
                  >
                    + tags
                  </button>
                ) : null}
              </div>

              {editingTags ? (
                <div className="mt-2">
                  <TagEditor
                    tags={document.tags}
                    saving={updateTags.isPending}
                    onCancel={() => setEditingTags(false)}
                    onSave={async (tags) => {
                      await updateTags.mutateAsync({ id: document.id, tags });
                      setEditingTags(false);
                    }}
                  />
                </div>
              ) : null}

              <div
                ref={organizeRef}
                className="mt-3 rounded-xl border border-line bg-surface-2 px-2.5 py-2"
                aria-label="Collection and star"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => organize.mutate({ id: document.id, starred: !document.starred })}
                    aria-pressed={Boolean(document.starred)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[12px] font-medium transition-colors",
                      document.starred
                        ? "border-[color:color-mix(in_oklab,var(--warn)_45%,transparent)] bg-[color:var(--warn-soft)] text-ink"
                        : "border-line bg-surface text-muted hover:text-ink",
                    )}
                  >
                    <Star className="size-3.5" fill={document.starred ? "currentColor" : "none"} aria-hidden />
                    {document.starred ? "Starred" : "Star"}
                  </button>
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-ink">
                    <Folder className="size-3.5 text-muted" aria-hidden /> Collections — tick to copy in, Move for only here
                  </span>
                </div>
                {(() => {
                  const memberships = document.collection_ids?.length
                    ? document.collection_ids
                    : document.collection_id
                      ? [document.collection_id]
                      : [];
                  const collections = collectionsQuery.data?.items ?? [];
                  if (!collections.length) {
                    return (
                      <p className="mt-2 text-[11.5px] leading-relaxed text-muted">
                        No collections yet - create one from the Collections section in the Library rail, then file documents here.
                      </p>
                    );
                  }
                  return (
                    <ul className="mt-2 space-y-1" aria-label="Collection memberships">
                      {collections.map((collection) => {
                        const checked = memberships.includes(collection.id);
                        const sole = checked && memberships.length === 1;
                        return (
                          <li key={collection.id} className="flex items-center gap-2">
                            <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-[12.5px] hover:bg-surface">
                              <input
                                type="checkbox"
                                checked={checked}
                                aria-label={`In collection ${collection.name}`}
                                onChange={() =>
                                  organize.mutate({
                                    id: document.id,
                                    collection_ids: checked
                                      ? memberships.filter((cid) => cid !== collection.id)
                                      : [...memberships, collection.id],
                                  })
                                }
                                className="size-3.5 shrink-0 accent-[color:var(--brand)]"
                              />
                              <span className="min-w-0 flex-1 truncate">{collection.name}</span>
                              <span className="font-mono text-[10.5px] text-muted tabular-nums">{collection.document_count ?? 0}</span>
                            </label>
                            <button
                              type="button"
                              disabled={sole || organize.isPending}
                              onClick={() => organize.mutate({ id: document.id, collection_ids: [collection.id] })}
                              title={sole ? "Already only in this collection" : `Move this document to ${collection.name} only (removes it from its other collections)`}
                              className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-surface hover:text-ink disabled:cursor-default disabled:opacity-40"
                            >
                              Move
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  );
                })()}
                <p className="mt-1.5 text-[11px] leading-relaxed text-muted">
                  Ticking a box copies this document into that collection (it stays where it was). Move makes it live in that one collection only. Untick everything to unfile it.
                </p>
              </div>

              {liveJob && liveJob.status !== "embedded" && liveJob.status !== "completed" ? (
                <Card className="mt-3 p-2.5">
                  <div className="flex items-center justify-between gap-2 text-[12px]">
                    <StatusBadge status={liveJob.status} />
                    <span className="font-mono text-muted tabular-nums">
                      {fmtNumber(liveJob.embedded_chunks)}/{fmtNumber(liveJob.total_chunks)} chunks
                    </span>
                  </div>
                  <Progress value={Number.isFinite(Number(liveJob.percent)) ? Number(liveJob.percent) : null} className="mt-2" />
                  <p className="mt-1.5 text-[11px] text-muted">
                    Embedding runs in the background; this drawer and the library refresh themselves when it finishes.
                  </p>
                </Card>
              ) : null}
            </div>

            <div className="flex items-center gap-2 border-b border-line px-4 py-2">
              <div
                className={cn("flex items-center gap-1", reading && "hidden")}
                role="tablist"
                aria-label="Preview section"
                onKeyDown={(event) => {
                  // APG tabs pattern: Left/Right/Home/End move between tabs
                  // (roving tabindex below keeps only the active tab in the
                  // Tab order, so keyboard users don't tab through all three).
                  const order = ["chunks", "text", "stats"];
                  const index = order.indexOf(tab);
                  let next = null;
                  if (event.key === "ArrowRight") next = order[(index + 1) % order.length];
                  else if (event.key === "ArrowLeft") next = order[(index - 1 + order.length) % order.length];
                  else if (event.key === "Home") next = order[0];
                  else if (event.key === "End") next = order[order.length - 1];
                  if (!next) return;
                  event.preventDefault();
                  setTab(next);
                  // NOTE: `document` is shadowed in this component by the loaded
                  // document data - query from the tablist element instead.
                  event.currentTarget.querySelector(`#preview-tab-${next}`)?.focus();
                }}
              >
                {[
                  { id: "chunks", label: "Chunks", icon: Layers },
                  { id: "text", label: "Full text", icon: FileText },
                  { id: "stats", label: "Ingest details", icon: Sparkles },
                ].map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    id={`preview-tab-${id}`}
                    role="tab"
                    tabIndex={tab === id ? 0 : -1}
                    aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[12.5px] font-medium transition-colors",
                      tab === id ? "bg-[color:var(--accent-soft)] text-ink" : "text-muted hover:bg-surface-2 hover:text-ink",
                    )}
                  >
                    <Icon className="size-3.5" aria-hidden />
                    {label}
                  </button>
                ))}
              </div>

              <div className="relative ms-auto w-40 sm:w-56">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
                <Input
                  value={term}
                  onChange={(event) => setTerm(event.target.value)}
                  placeholder="Find in page"
                  className="h-8 ps-7 text-[12.5px]"
                  aria-label="Filter chunks by text"
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
              {reading ? (
                filtered.length ? (
                  <article className="mx-auto w-full max-w-[68ch] py-2" aria-label="Reading mode">
                    <h2 className="mb-1 text-[22px] leading-snug font-semibold text-ink">{document.title}</h2>
                    <p className="mb-6 text-[12px] text-muted">
                      Reading mode · chunk {offset + 1}-{Math.min(offset + PAGE_SIZE, totalChunks)} of {totalChunks} · Esc to exit
                    </p>
                    {filtered.map((chunk) => (
                      <section key={chunk.id} className="mb-5">
                        {chunk.heading_path ? (
                          <h3 className="mb-1.5 font-mono text-[11px] tracking-wide text-muted uppercase">{chunk.heading_path}</h3>
                        ) : null}
                        <div className="space-y-3 text-[16px] leading-8 whitespace-pre-wrap text-ink-soft">
                          <Marked text={chunk.content ?? ""} term={term} />
                        </div>
                      </section>
                    ))}
                    <Button size="sm" variant="secondary" icon={<X className="size-3.5" />} onClick={() => setReading(false)}>
                      Exit reading mode
                    </Button>
                  </article>
                ) : (
                  <EmptyState icon={BookOpen} title="Nothing to read on this page of chunks" description="Try the next page, or exit reading mode to inspect the chunk list." />
                )
              ) : tab === "stats" ? (
                <div className="space-y-2">
                  <p className="text-[12px] text-muted">
                    Job <span className="font-mono">{job?.id ?? "-"}</span> · {job?.status ?? "no job"} ·{" "}
                    {job?.duration_ms ? `${fmtNumber(job.duration_ms)} ms` : "-"}
                  </p>
                  <pre className="overflow-x-auto rounded-lg border border-line bg-surface-2 p-3 font-mono text-[11.5px] leading-relaxed text-ink-soft">
                    {JSON.stringify(
                      { extraction_stats: document.extraction_stats, metadata: document.metadata, job: job ? { ...job, document: undefined } : null },
                      null,
                      2,
                    )}
                  </pre>
                  <p className="text-[11.5px] text-muted">
                    Re-indexing re-chunks and re-embeds the <em>stored</em> text; it does not re-fetch the page. Use the
                    extension (or URL ingest) to capture a newer version.
                  </p>
                </div>
              ) : preview.isLoading ? (
                <SkeletonRows rows={4} />
              ) : preview.error ? (
                <ErrorState title="Chunk preview failed" error={preview.error?.message} onRetry={preview.refetch} />
              ) : !filtered.length ? (
                <EmptyState
                  icon={Search}
                  title={term ? "No chunk matches that text" : "No chunks stored"}
                  description={
                    term
                      ? "Search runs over the chunks loaded on this page only. Try fewer words, or open the full text tab."
                      : "The document exists but has no chunks yet - it is probably still being processed."
                  }
                />
              ) : tab === "text" ? (
                <article className="space-y-3">
                  {filtered.map((chunk) => (
                    <section key={chunk.id}>
                      {chunk.heading_path ? (
                        <h3 className="mb-1 font-mono text-[10.5px] tracking-wide text-muted uppercase">{chunk.heading_path}</h3>
                      ) : null}
                      <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                        <Marked text={chunk.content ?? ""} term={term} />
                      </p>
                    </section>
                  ))}
                </article>
              ) : (
                <ol className="space-y-2">
                  {filtered.map((chunk) => {
                    const isFocused = focusChunk !== null && Number(chunk.chunk_index) === focusChunk;
                    return (
                      <li
                        key={chunk.id}
                        ref={isFocused ? focusRef : null}
                        className={cn(
                          "rounded-xl border bg-surface p-2.5 transition-colors duration-500",
                          isFocused
                            ? "border-[color:var(--brand)] ring-1 ring-[color:color-mix(in_oklab,var(--brand)_45%,transparent)]"
                            : "border-line",
                        )}
                      >
                        <div className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                          <Badge tone={isFocused ? "brand" : "neutral"} mono>
                            #{Number(chunk.chunk_index) + 1}
                          </Badge>
                          {isFocused ? <Badge tone="brand">matched</Badge> : null}
                          {chunk.block_type && chunk.block_type !== "paragraph" ? <Badge tone="info">{chunk.block_type}</Badge> : null}
                          <Badge tone={chunk.has_embedding ? "ok" : "warn"}>{chunk.has_embedding ? "embedded" : "not embedded"}</Badge>
                          <span className="font-mono text-muted">{fmtNumber(chunk.token_estimate)} tok</span>
                          <span className="font-mono text-muted">{fmtNumber(chunk.char_count)} ch</span>
                          <span className="ms-auto font-mono text-muted">{tokenEstimate(chunk.content)} est</span>
                        </div>
                        {chunk.heading_path ? (
                          <p className="mb-1 truncate font-mono text-[10.5px] text-muted" title={chunk.heading_path}>
                            {chunk.heading_path}
                          </p>
                        ) : null}
                        <p className="max-h-40 overflow-hidden text-[12.5px] leading-relaxed break-words whitespace-pre-wrap text-ink-soft">
                          <Marked text={chunk.content ?? ""} term={term} />
                        </p>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>

            {tab !== "stats" && totalChunks > PAGE_SIZE ? (
              <footer className="flex items-center justify-between gap-2 border-t border-line px-4 py-2 text-[12px] text-muted">
                <span className="font-mono tabular-nums">
                  page {page} / {pages} · chunk {offset + 1}-{Math.min(offset + PAGE_SIZE, totalChunks)} of {fmtNumber(totalChunks)}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={offset === 0}
                    onClick={() => {
                      const next = Math.max(0, offset - PAGE_SIZE);
                      setOffset(next);
                      setStoreOffset(next);
                    }}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={offset + PAGE_SIZE >= totalChunks}
                    onClick={() => {
                      const next = Math.min(Math.max(0, totalChunks - PAGE_SIZE), offset + PAGE_SIZE);
                      setOffset(next);
                      setStoreOffset(next);
                    }}
                  >
                    Next
                  </Button>
                </div>
              </footer>
            ) : null}
          </div>
        ) : (
          <EmptyState title="Document not found" description="It may have been deleted in another tab." />
        )}
      </Drawer>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this document?"
        description={`${document?.title ?? "This document"} and its ${fmtNumber(document?.chunk_count ?? 0)} chunks will be removed from the knowledge base. This cannot be undone.`}
        confirmLabel="Delete document"
        busy={false}
        onConfirm={() => {
          setConfirmDelete(false);
          remove.mutate([documentId], { onSuccess: () => onDeleted?.(documentId) });
        }}
      />
    </>
  );
}

export default DocumentPreviewDrawer;
