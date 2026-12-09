/**
 * Library (spec §15: search / filter / tags / bulk actions / job progress).
 *
 * The table is server-paged (`limit`/`offset`) and server-filtered
 * (`q`, `status`, `sort`, `tags` - tags use Postgres JSONB containment, so a
 * filter means "has exactly this tag", not "contains the letters"). Filtering
 * state lives in `useLibraryStore` so it survives navigating to Chat and back,
 * and it doubles as the react-query cache key (see `queryParams()`), which is
 * why there is no separate "search" mutation to keep in sync.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  Bookmark,
  BookmarkPlus,
  Boxes,
  ChevronLeft,
  ChevronRight,
  Download,
  FileUp,
  Folder,
  FolderInput,
  FolderPlus,
  Layers,
  Lock,
  MessageSquare,
  Plus,
  RefreshCcw,
  Search,
  Sparkles,
  Star,
  Tag as TagIcon,
  Tags,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { toastError, toastSuccess } from "@/lib/toast.js";
import { documentsApi, ingestApi } from "@/lib/api.js";
import { ensureNotifyPermission, notifyFinished, notifyImportFinished } from "@/lib/notify.js";

import { cn, number as fmtNumber, relativeTime } from "@/lib/format.js";
import { Button, IconButton, TagChip } from "@/components/ui/Button.jsx";
import { Card, CardHeader, EmptyState, ErrorState, SkeletonRows, StatTile } from "@/components/ui/Surfaces.jsx";
import { ConfirmDialog, Modal, Tooltip } from "@/components/ui/Overlays.jsx";
import { Field, Input, Select } from "@/components/ui/Forms.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { PanelHeader } from "@/components/layout/PanelHeader.jsx";
import { DocumentTable } from "@/components/documents/DocumentTable.jsx";
import { useDebounced } from "@/hooks/useDebounced.js";
import { useMediaQuery } from "@/hooks/useMediaQuery.js";
import { errorMessage, useCollectionNames, useCollections, useConfig, useCreateCollection, useCreateSavedView, useDeleteCollection, useDeleteDocuments, useDeleteSavedView, useDocumentList, useDocumentSummary, useJobWatcher, useLoadSample, useMoveDocuments, useCopyDocuments, useOrganizeDocument, useReindexDocument, useReindexMany, useRestoreDocuments, useSavedViews, useUploadFiles } from "@/hooks/queries.js";
import { useDrawerStore, useIngestStore, useLibraryStore, useScopeStore } from "@/store/uiStore.js";

const PAGE_SIZES = [15, 25, 50, 100];

/** Persisted sizing for the documents/facets split (wide screens only). */
const LIBRARY_LAYOUT_ID = "browser-intelligence:library-layout";
const FACETS_PANEL_ID = "library-facets";
const FACETS_DEFAULT = "15rem";
const FACETS_MIN = "14rem";
const FACETS_MAX = "22rem";

export function LibraryPage() {
  const navigate = useNavigate();
  const store = useLibraryStore();
  const openDocument = useDrawerStore((state) => state.openDocument);
  const openIngest = useIngestStore((state) => state.openDialog);
  const scope = useScopeStore((state) => state.setScope);

  const [inputTerm, setInputTerm] = useState(store.query);
  const debouncedTerm = useDebounced(inputTerm, 350);
  const [confirm, setConfirm] = useState(null); // {ids: [], kind: 'delete'}

  // The debounced box writes into the store, which is the query key - so typing
  // does not fire a request per keystroke but the state is still shareable.
  useEffect(() => {
    const trimmed = (debouncedTerm || "").trim();
    if (trimmed !== store.query) store.setQuery(trimmed);
  }, [debouncedTerm, store]);

  // ...and the store has to be able to push back. Without this, anything that
  // changes the query *elsewhere* - "Reset filters", a `?q=` link from the
  // sidebar, clearing a tag - is overwritten a moment later by the pending
  // debounce writing the stale box text back, so a reset looks broken.
  // Compare against the debounced value (not the raw box text) so typing in the
  // box is never fought by its own echo.
  useEffect(() => {
    if (store.query !== debouncedTerm) setInputTerm(store.query);
  }, [store.query, debouncedTerm]);

  const list = useDocumentList(store.queryParams());
  const summary = useDocumentSummary();
  // Capability guard: a stale backend (pre-soft-delete) hard-erases on DELETE
  // and 405s on /restore. Only promise Trash when it advertises support;
  // otherwise fall back to honestly-labelled permanent deletes.
  const softDeleteOk = useConfig().data?.features?.soft_delete === true;

  const items = useMemo(() => list.data?.items ?? [], [list.data]);
  const total = list.data?.total ?? 0;

  // Watch every non-terminal job on this page, so status columns animate
  // without a manual refresh and the list refreshes when they finish.
  const activeJobs = useMemo(() => {
    const map = {};
    for (const item of items) if (item.job?.id && item.job.status && item.job.status !== "embedded" && item.job.status !== "completed") map[item.job.id] = item.id;
    return map;
  }, [items]);
  const watcher = useJobWatcher(activeJobs);

  const deleteMany = useDeleteDocuments();
  const restoreMany = useRestoreDocuments();
  const reindex = useReindexDocument();
  const reindexMany = useReindexMany();
  const queryClient = useQueryClient();
  const importInputRef = useRef(null);

  // --- Organisation (F-UX-03/04/10) + dropzone (F-UX-05) --------------------
  const collectionsQuery = useCollections();
  const collectionNames = useCollectionNames();
  const collections = collectionsQuery.data?.items ?? [];
  const savedViewsQuery = useSavedViews();
  const savedViews = savedViewsQuery.data?.items ?? [];
  const createCollection = useCreateCollection();
  const deleteCollection = useDeleteCollection();
  const createSavedView = useCreateSavedView();
  const deleteSavedView = useDeleteSavedView();
  const organizeDocument = useOrganizeDocument();
  const uploadFiles = useUploadFiles();
  const moveDocuments = useMoveDocuments();
  const copyDocuments = useCopyDocuments();
  const [moveOpen, setMoveOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [newCollectionName, setNewCollectionName] = useState("");
  const [savingView, setSavingView] = useState(false);
  const [viewName, setViewName] = useState("");
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dropInputRef = useRef(null);

  const onDropFiles = (fileList) => {
    const files = Array.from(fileList ?? []);
    // The selected collection travels with the drop (F-COLL-01): dragging while
    // a collection is selected files the files there, never unfiled.
    if (files.length) uploadFiles.mutate({ files, collectionId: store.collectionId || undefined });
  };
  // Window-level dropzone (F-UX-05): listening on `window` instead of the
  // page root means the overlay appears wherever over the window the drag
  // starts (sidebar, header edges, scrollbars) - the root-div version missed
  // drags whose target sat outside the Library subtree.
  const dropHandlerRef = useRef(onDropFiles);
  dropHandlerRef.current = onDropFiles;
  useEffect(() => {
    let depth = 0;
    const hasFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
    const onEnter = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth += 1;
      setDraggingFiles(true);
    };
    const onOver = (event) => {
      if (hasFiles(event)) event.preventDefault();
    };
    const onLeave = (event) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDraggingFiles(false);
    };
    const onDropEvent = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDraggingFiles(false);
      dropHandlerRef.current(event.dataTransfer.files);
    };
    const onEnd = () => {
      depth = 0;
      setDraggingFiles(false);
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDropEvent);
    window.addEventListener("dragend", onEnd);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDropEvent);
      window.removeEventListener("dragend", onEnd);
    };
  }, []);

  const applySavedView = (view) => {
    store.applyViewParams(view.params ?? {});
    setInputTerm(String(view.params?.q ?? view.params?.query ?? ""));
  };
  const saveCurrentView = () => {
    const name = viewName.trim();
    if (!name) return;
    createSavedView.mutate(
      { name, params: store.viewParams() },
      { onSuccess: () => { setViewName(""); setSavingView(false); } },
    );
  };

  const onExport = async () => {
    try {
      const data = await documentsApi.exportCorpus();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "browser-intelligence-export.json";
      anchor.click();
      URL.revokeObjectURL(url);
      toastSuccess(`Exported ${data.documents?.length ?? 0} documents`);
    } catch (error) {
      toastError(`Export failed: ${errorMessage(error)}`);
    }
  };

  const onImportFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    ensureNotifyPermission();
    try {
      const payload = JSON.parse(await file.text());
      if (payload?.format === "birag-encrypted") {
        // F-SAFE-04: encrypted exports need the passphrase before importing.
        setEncryptedImport(payload);
        setEncryptedImportPass("");
        return;
      }
      const result = await documentsApi.importCorpus({
        ...payload,
        // Same rule as the dropzone: a restored corpus lands in the selected
        // collection rather than unfiled.
        ...(store.collectionId ? { collection_id: store.collectionId } : {}),
      });
      notifyImportFinished(result.imported ?? 0);
      toastSuccess(`Importing ${result.imported} document${result.imported === 1 ? "" : "s"}`);
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["ingest"] });
    } catch (error) {
      toastError(`Import failed: ${errorMessage(error)}`);
    }
  };

  // --- Encrypted export/import (F-SAFE-04) ------------------------------------
  const [encryptedExportOpen, setEncryptedExportOpen] = useState(false);
  const [encPass, setEncPass] = useState("");
  const [encPassConfirm, setEncPassConfirm] = useState("");
  const [encExportBusy, setEncExportBusy] = useState(false);
  const [encryptedImport, setEncryptedImport] = useState(null);
  const [encryptedImportPass, setEncryptedImportPass] = useState("");
  const [encImportBusy, setEncImportBusy] = useState(false);

  const onEncryptedExport = async () => {
    setEncExportBusy(true);
    try {
      const envelope = await documentsApi.exportCorpusEncrypted(encPass);
      const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "browser-intelligence-export-encrypted.json";
      anchor.click();
      URL.revokeObjectURL(url);
      toastSuccess(`Encrypted export downloaded (${envelope.documents ?? 0} documents) — keep the passphrase safe`);
      setEncryptedExportOpen(false);
      setEncPass("");
      setEncPassConfirm("");
    } catch (error) {
      toastError(`Encrypted export failed: ${errorMessage(error)}`);
    } finally {
      setEncExportBusy(false);
    }
  };

  const onEncryptedImport = async () => {
    setEncImportBusy(true);
    try {
      const result = await documentsApi.importCorpusEncrypted({
        passphrase: encryptedImportPass,
        envelope: encryptedImport,
        ...(store.collectionId ? { collection_id: store.collectionId } : {}),
      });
      notifyImportFinished(result.imported ?? 0);
      toastSuccess(`Importing ${result.imported} document${result.imported === 1 ? "" : "s"}`);
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["ingest"] });
      setEncryptedImport(null);
      setEncryptedImportPass("");
    } catch (error) {
      toastError(`Import failed: ${errorMessage(error)}`);
    } finally {
      setEncImportBusy(false);
    }
  };
  const bookmarkInputRef = useRef(null);
  const loadSample = useLoadSample();

  const onBookmarksFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    ensureNotifyPermission();
    try {
      const form = new FormData();
      form.append("file", file);
      // Same rule as the dropzone: bookmarks land in the selected collection.
      if (store.collectionId) form.append("collection_id", store.collectionId);
      const result = await ingestApi.bookmarks(form);
      notifyFinished(
        "Bookmarks importing",
        `${result.queued} bookmark(s) are being fetched in the background.`,
      );
      toastSuccess(
        `Queued ${result.queued} bookmark(s)${result.blocked_count ? ` · ${result.blocked_count} blocked by your never-save list` : ""} — fetching in the background`,
      );
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
      void queryClient.invalidateQueries({ queryKey: ["ingest"] });
    } catch (error) {
      toastError(`Bookmark import failed: ${errorMessage(error)}`);
    }
  };
  const inTrash = store.status === "trash";
  const busyIds = useMemo(() => Object.values(watcher.progress ?? {}).filter((job) => job?.document_id).map((job) => job.document_id), [watcher.progress]);

  const selected = store.selected;
  const selectedTitles = useMemo(
    () => items.filter((item) => selected.includes(item.id)).map((item) => item.title || item.url || item.id),
    [items, selected],
  );
  const summarizeNames = (titles) =>
    titles.length <= 3 ? titles.join(", ") : `${titles.slice(0, 3).join(", ")} +${titles.length - 3} more`;
  const tagPool = useMemo(() => {
    const counts = new Map();
    for (const item of items) for (const tag of item.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [items]);

  // Trim a selection that has fallen off the page, so "3 selected" cannot mean
  // "2 on this page + 1 you deleted in another tab".
  useEffect(() => {
    if (!selected.length) return;
    const visible = new Set(items.map((item) => item.id));
    const kept = selected.filter((id) => visible.has(id));
    if (kept.length !== selected.length) useLibraryStore.setState({ selected: kept });
  }, [items, selected]);

  const pages = Math.max(1, Math.ceil(total / store.limit));
  const currentPage = Math.floor(store.offset / store.limit) + 1;

  // --- Tag facets as a resizable right panel (wide screens only) -------------
  const isWide = useMediaQuery("(min-width: 1280px)");
  const { defaultLayout: libraryLayout, onLayoutChanged: saveLibraryLayout } = useDefaultLayout({
    id: LIBRARY_LAYOUT_ID,
    // Only a real drag is remembered: the facets panel hides itself whenever
    // there is nothing to filter on, and that must not eat the user's width.
    onlySaveAfterUserInteractions: true,
  });
  const facetsPanel = usePanelRef();
  const [facetsOpen, setFacetsOpen] = useState(true);

  // The rail holds Collections as well as Tags, so its visibility must NEVER
  // depend on the current page having tags: gating on tagPool collapsed (and
  // trapped) the panel whenever a search/collection page had no tags.
  const facetsVisible = isWide && facetsOpen;

  const onLibraryLayoutChanged = useCallback(
    (layout, meta) => {
      saveLibraryLayout(layout, meta);
      if (!meta?.isUserInteraction) return;
      // Dragging the facets shut is the same intent as the header toggle, so
      // both directions sync back to the button's state.
      setFacetsOpen((layout[FACETS_PANEL_ID] ?? 0) > 0);
    },
    [saveLibraryLayout],
  );

  useLayoutEffect(() => {
    const panel = facetsPanel.current;
    if (!panel) return;
    if (facetsVisible) {
      if (panel.isCollapsed()) panel.expand();
    } else if (!panel.isCollapsed()) {
      panel.collapse();
    }
  }, [facetsVisible, facetsPanel]);

  const header = (
    <Header
      title="Library"
      subtitle={
        summary.data
          ? `${fmtNumber(summary.data.documents)} documents · ${fmtNumber(summary.data.chunks)} chunks · ${fmtNumber(summary.data.words_total)} words · embedded ${fmtNumber(
              summary.data.chunks_embedded,
            )}/${fmtNumber(summary.data.chunks)}`
          : "Your saved pages, chunked and embedded"
      }
      actions={
        <>
          {isWide ? (
            <Tooltip content={facetsOpen ? "Hide collections & tag facets" : "Show collections & tag facets"}>
              <IconButton
                label="Toggle tag facets"
                variant="ghost"
                className={facetsOpen ? "" : "text-muted"}
                onClick={() => setFacetsOpen(!facetsOpen)}
              >
                <Tags className="size-4" />
              </IconButton>
            </Tooltip>
          ) : null}
          <Tooltip content="Re-run the query against the server">
            <IconButton label="Refresh list" variant="ghost" onClick={() => list.refetch()}>
              <RefreshCcw className={cn("size-4", list.isFetching && "animate-spin")} aria-hidden />
            </IconButton>
          </Tooltip>
        </>
      }
    />
  );

  // The inline tag row is the narrow-screen fallback; wide screens get the
  // resizable facets panel instead, so the tags are not shown twice.
  const tagRow =
    !isWide && (tagPool.length || store.tags.length) ? (
      <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-2">
        <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold tracking-wide text-muted uppercase">
          <TagIcon className="size-3" aria-hidden /> tags
        </span>
        {store.tags.map((tag) => (
          <TagChip key={`active-${tag}`} tag={tag} active onRemove={() => store.toggleTag(tag)} />
        ))}
        {tagPool
          .filter(([tag]) => !store.tags.includes(tag))
          .slice(0, 12)
          .map(([tag, count]) => (
            <TagChip key={tag} tag={`${tag} · ${count}`} onClick={() => store.toggleTag(tag)} />
          ))}
        {store.tags.length ? <span className="text-[11px] text-muted">AND-ed: a document must carry every selected tag</span> : null}
      </div>
    ) : null;

  const facetsRail = (
    <aside className="rail-surface flex h-full min-h-0 w-full flex-col border-l border-line" aria-label="Collections and tag facets">
      <PanelHeader title="Collections" count={collections.length} />
      <div className="border-b border-line p-2.5">
        <div className="space-y-1" role="list" aria-label="Collections">
          {[
            { id: "", name: "All documents" },
            { id: "unfiled", name: "Unfiled" },
          ].map((entry) => (
            <button
              key={entry.id || "all"}
              type="button"
              onClick={() => store.setCollectionId(entry.id)}
              aria-pressed={store.collectionId === entry.id}
              className={cn(
                "flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors",
                store.collectionId === entry.id ? "bg-[color:var(--accent-soft)] font-medium text-ink" : "text-muted hover:bg-surface-2 hover:text-ink",
              )}
            >
              <Folder className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            </button>
          ))}
          {collections.map((collection) => (
            <div
              key={collection.id}
              className={cn(
                "flex items-center gap-0.5 rounded-lg transition-colors",
                store.collectionId === collection.id ? "bg-[color:var(--accent-soft)]" : "hover:bg-surface-2",
              )}
            >
              <button
                type="button"
                onClick={() => store.setCollectionId(collection.id)}
                aria-pressed={store.collectionId === collection.id}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12.5px]",
                  store.collectionId === collection.id ? "font-medium text-ink" : "text-muted hover:text-ink",
                )}
              >
                <Folder className="size-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{collection.name}</span>
                <span className="font-mono text-[10.5px] text-muted tabular-nums">{collection.document_count ?? 0}</span>
              </button>
              <IconButton
                label={`Delete collection ${collection.name}`}
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-muted hover:text-[color:var(--danger)]"
                onClick={() => setConfirm({ ids: [], kind: "delete-collection", collection })}
              >
                <Trash2 className="size-3.5" />
              </IconButton>
            </div>
          ))}
        </div>
        <form
          className="mt-2 flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            const name = newCollectionName.trim();
            if (!name) return;
            createCollection.mutate({ name }, { onSuccess: () => setNewCollectionName("") });
          }}
        >
          <input
            value={newCollectionName}
            onChange={(event) => setNewCollectionName(event.target.value)}
            placeholder="New collection name"
            aria-label="New collection name"
            className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface-2 px-2 text-[12.5px] outline-none focus:border-accent"
          />
          <Button type="submit" size="sm" variant="secondary" icon={<FolderPlus className="size-3.5" />} loading={createCollection.isPending}>
            Add
          </Button>
        </form>
      </div>
      <PanelHeader title="Tags" count={tagPool.length} />
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
        <p className="mb-2 px-0.5 text-[11px] leading-relaxed text-muted">
          Click a tag to filter. Selecting several requires a document to carry all of them.
        </p>
        <div className="flex flex-wrap gap-1.5">
          {tagPool.map(([tag, count]) => (
            <TagChip key={tag} tag={`${tag} · ${count}`} active={store.tags.includes(tag)} onClick={() => store.toggleTag(tag)} />
          ))}
          {!tagPool.length ? (
            <p className="px-0.5 text-[11.5px] leading-relaxed text-muted">
              No tags on the current results. Tag a document (row menu → Edit tags) and it shows up here.
            </p>
          ) : null}
        </div>
        {store.tags.length ? (
          <div className="mt-3 border-t border-line pt-2">
            <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={() => store.setTags([])}>
              Clear {store.tags.length} tag{store.tags.length === 1 ? "" : "s"}
            </Button>
          </div>
        ) : null}
      </div>
    </aside>
  );

  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto w-full max-w-[1400px] space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile
              label="Documents"
              value={fmtNumber(summary.data?.documents)}
              hint="Pages, notes and pasted HTML in the index"
              icon={<Boxes className="size-4" aria-hidden />}
            />
            <StatTile
              label="Chunks"
              value={fmtNumber(summary.data?.chunks)}
              hint={`${fmtNumber(summary.data?.chunks_embedded ?? 0)} embedded · ${fmtNumber(
                (summary.data?.chunks ?? 0) - (summary.data?.chunks_embedded ?? 0),
              )} pending`}
              icon={<Layers className="size-4" aria-hidden />}
            />
            <StatTile label="Words" value={fmtNumber(summary.data?.words_total)} hint="Extracted, boilerplate removed" />
            <StatTile
              label="Failed jobs"
              value={fmtNumber(summary.data?.jobs_failed)}
              tone={summary.data?.jobs_failed ? "danger" : "neutral"}
              hint={summary.data?.last_ingested_at ? `Last ingest ${relativeTime(summary.data.last_ingested_at)}` : "No ingests yet"}
            />
          </div>

          <Card>
            <CardHeader
              dense
              title="Saved documents"
              subtitle="Click a title to inspect its chunks, tags and embedding state."
              actions={
                <>
                  {selected.length ? (
                    inTrash ? (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<Undo2 className="size-3.5" />}
                          loading={restoreMany.isPending}
                          onClick={() => restoreMany.mutate(selected)}
                        >
                          Restore{selected.length ? ` (${selected.length})` : ""}
                        </Button>
                        <Button size="sm" variant="danger" icon={<Trash2 className="size-3.5" />} onClick={() => setConfirm({ ids: selected, kind: "delete-permanent" })}>
                          Delete permanently
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => useLibraryStore.setState({ selected: [] })}>
                          Clear
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<MessageSquare className="size-3.5" />}
                          onClick={() => {
                            scope(selected, Object.fromEntries(items.filter((item) => selected.includes(item.id)).map((item) => [item.id, item.title])));
                            navigate("/chat");
                          }}
                        >
                          Ask these {selected.length}
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          icon={<Trash2 className="size-3.5" />}
                          onClick={() => setConfirm({ ids: selected, kind: softDeleteOk ? "delete" : "delete-permanent" })}
                        >
                          {softDeleteOk ? "Move to Trash" : "Delete permanently"}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => useLibraryStore.setState({ selected: [] })}>
                          Clear
                        </Button>
                      </>
                    )
                  ) : null}
                  {!inTrash ? (
                    <>
                      {/* Two buttons, two scopes - always visible so the target is
                          never ambiguous: "Re-index" is the SELECTION (disabled
                          until something is ticked), "Re-index all" is the whole
                          corpus regardless of selection. */}
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<RefreshCcw className="size-3.5" />}
                        loading={reindexMany.isPending}
                        disabled={!selected.length}
                        onClick={() => setConfirm({ ids: selected, kind: "reindex", titles: selectedTitles })}
                        title="Re-chunk and re-embed only the selected documents with the current model"
                      >
                         Re-index selection{selected.length ? ` (${selected.length})` : ""}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<RefreshCcw className="size-3.5" />}
                        loading={reindexMany.isPending}
                        disabled={!summary.data?.documents}
                        onClick={() => setConfirm({ ids: [], kind: "reindex-all" })}
                        title="Re-embed every document in the corpus, whatever is selected"
                      >
                        Re-index all
                      </Button>
                      {/* Bulk move (F-COLL-01) lives in the ALWAYS-visible row,
                          not the selection-only one: moving EVERYTHING must not
                          require ticking rows first. With a selection the same
                          button moves just that selection - the dialog names
                          which scope it is about to apply before you confirm. */}
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<FolderInput className="size-3.5" />}
                        disabled={!collections.length}
                        onClick={() => setMoveOpen(true)}
                        title={
                          selected.length
                            ? `Move the ${selected.length} selected document(s) into one collection`
                            : `Move EVERY document into one collection (${fmtNumber(summary.data?.documents ?? 0)} live)`
                        }
                      >
                         {selected.length ? `Move selected (${selected.length})` : "Move all…"}
                       </Button>
                       <Button
                         size="sm"
                         variant="secondary"
                         icon={<FolderPlus className="size-3.5" />}
                         disabled={!collections.length || !selected.length}
                         onClick={() => setCopyOpen(true)}
                         title={
                           selected.length
                             ? `Copy the ${selected.length} selected document(s) into one collection (keeps their current collections)`
                             : "Select documents first to copy them into a collection"
                         }
                       >
                         Copy to collection{selected.length ? ` (${selected.length})` : ""}
                       </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Download className="size-3.5" />}
                        onClick={() => void onExport()}
                        title="Download the whole library (with chunk text) as JSON"
                      >
                        Export
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Lock className="size-3.5" />}
                        disabled={!summary.data?.documents}
                        onClick={() => setEncryptedExportOpen(true)}
                        title="Download the whole library encrypted with a passphrase (AES-256-GCM)"
                      >
                        Encrypted…
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Upload className="size-3.5" />}
                        onClick={() => importInputRef.current?.click()}
                        title="Import a corpus export JSON (re-embeds in the background)"
                      >
                        Import
                      </Button>
                      <input ref={importInputRef} type="file" accept="application/json,.json" className="hidden" aria-label="Import corpus JSON file" onChange={(event) => void onImportFile(event)} />
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Bookmark className="size-3.5" />}
                        onClick={() => bookmarkInputRef.current?.click()}
                        title="Import a browser bookmark export (.html) — folders become tags, pages are fetched in the background"
                      >
                        Bookmarks
                      </Button>
                      <input ref={bookmarkInputRef} type="file" accept=".html,.htm,text/html" className="hidden" aria-label="Import browser bookmarks HTML file" onChange={(event) => void onBookmarksFile(event)} />
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<FileUp className="size-3.5" />}
                        loading={uploadFiles.isPending}
                        onClick={() => dropInputRef.current?.click()}
                        title="Add .txt, .md, .html, .csv, .json or .pdf files (or just drop them anywhere on this page)"
                      >
                        Add files
                      </Button>
                      <input
                        ref={dropInputRef}
                        type="file"
                        multiple
                        accept=".txt,.md,.markdown,.html,.htm,.csv,.json,.log,.pdf"
                        className="hidden"
                        aria-label="Add files to the library"
                        onChange={(event) => { onDropFiles(event.target.files); event.target.value = ""; }}
                      />
                      {softDeleteOk && summary.data?.trashed ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Trash2 className="size-3.5" />}
                          onClick={() => store.setStatus("trash")}
                          title="View soft-deleted documents (restore or delete permanently)"
                        >
                          Trash ({summary.data.trashed})
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                </>
              }
            />

            <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
              <div className="relative min-w-[12rem] flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
                <input
                  type="search"
                  results={0}
                  value={inputTerm}
                  onChange={(event) => setInputTerm(event.target.value)}
                  placeholder="Search titles, URLs and chunk text..."
                  aria-label="Search the library"
                  className="h-9 w-full rounded-lg border border-line bg-surface-2 pr-8 pl-8.5 text-sm outline-none transition-colors hover:border-line-strong focus:border-accent [&::-webkit-search-cancel-button]:appearance-none"
                />
                {inputTerm ? (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setInputTerm("")}
                    className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted hover:bg-surface-3 hover:text-ink"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>

              <Select value={store.status} onChange={(event) => store.setStatus(event.target.value)} aria-label="Filter by status" className="w-36">
                <option value="">Any status</option>
                <option value="pending">pending</option>
                <option value="processing">processing</option>
                <option value="embedded">embedded</option>
                <option value="completed">completed</option>
                <option value="failed">failed</option>
                {softDeleteOk ? <option value="trash">Trash</option> : null}
              </Select>

              <Select value={store.sort} onChange={(event) => store.setSort(event.target.value)} aria-label="Sort" className="w-32">
                <option value="newest">Newest</option>
                <option value="oldest">Oldest</option>
                <option value="title">Title A-Z</option>
                <option value="chunks">Most chunks</option>
                <option value="words">Most words</option>
                <option value="starred">Starred first</option>
              </Select>

              <Button
                size="sm"
                variant={store.starredOnly ? "secondary" : "ghost"}
                aria-pressed={store.starredOnly}
                icon={<Star className="size-3.5" fill={store.starredOnly ? "currentColor" : "none"} />}
                onClick={() => store.setStarredOnly(!store.starredOnly)}
                title="Show only starred documents"
              >
                Starred
              </Button>

              <Select
                value={store.collectionId}
                onChange={(event) => store.setCollectionId(event.target.value)}
                aria-label="Filter by collection"
                className="w-40 xl:hidden"
              >
                <option value="">All collections</option>
                <option value="unfiled">Unfiled</option>
                {collections.map((collection) => (
                  <option key={collection.id} value={collection.id}>
                    {collection.name}
                  </option>
                ))}
              </Select>

              <Button
                size="sm"
                variant="ghost"
                icon={<BookmarkPlus className="size-3.5" />}
                onClick={() => setSavingView((value) => !value)}
                title="Save the current search, filters and sort as a named view"
              >
                Save view
              </Button>

              <Select
                value={String(store.limit)}
                onChange={(event) => store.setPaging(Number(event.target.value), 0)}
                aria-label="Rows per page"
                className="w-28"
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size} rows
                  </option>
                ))}
              </Select>

              {store.query || store.status || store.tags.length || store.starredOnly || store.collectionId ? (
                <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={store.resetFilters}>
                  Reset
                </Button>
              ) : null}
            </div>

            {(savedViews.length || savingView) ? (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-2" aria-label="Saved views">
                <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold tracking-wide text-muted uppercase">
                  <BookmarkPlus className="size-3" aria-hidden /> views
                </span>
                {savedViews.map((view) => (
                  <span key={view.id} className="inline-flex items-center rounded-full border border-line bg-surface-2">
                    <button
                      type="button"
                      onClick={() => applySavedView(view)}
                      className="max-w-44 truncate rounded-l-full py-1 pr-1 pl-2.5 text-[11.5px] text-ink-soft hover:text-ink"
                      title="Apply this saved view"
                    >
                      {view.name}
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete saved view ${view.name}`}
                      onClick={() => deleteSavedView.mutate(view.id)}
                      className="rounded-r-full px-1.5 py-1 text-muted hover:text-[color:var(--danger)]"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
                {savingView ? (
                  <form
                    className="flex items-center gap-1.5"
                    onSubmit={(event) => { event.preventDefault(); saveCurrentView(); }}
                  >
                    <input
                      value={viewName}
                      autoFocus
                      onChange={(event) => setViewName(event.target.value)}
                      placeholder="Name this view…"
                      aria-label="Saved view name"
                      className="h-7 w-44 rounded-lg border border-line bg-surface px-2 text-[12px] outline-none focus:border-accent"
                    />
                    <Button type="submit" size="sm" variant="primary" icon={<Plus className="size-3.5" />} loading={createSavedView.isPending}>
                      Save view
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => { setSavingView(false); setViewName(""); }}>
                      Cancel
                    </Button>
                  </form>
                ) : null}
              </div>
            ) : null}

            {tagRow}

            {list.isLoading ? (
              <div className="p-3">
                <SkeletonRows rows={6} />
              </div>
            ) : list.error ? (
              <ErrorState title="The document list failed to load" error={list.error?.message} onRetry={list.refetch} />
            ) : !items.length ? (
              store.query || store.status || store.tags.length || store.starredOnly || store.collectionId ? (
                <EmptyState
                  icon={Search}
                  title={inTrash && !store.query && !store.tags.length ? "Trash is empty" : "No documents match those filters"}
                  description={
                    inTrash && !store.query && !store.tags.length ? (
                      "Deleted documents land here first. Restore them, or delete permanently when you're sure."
                    ) : (
                      <>
                        Nothing matched <span className="font-mono">{store.query || "the filters"}</span>. Try a shorter phrase, clear the status
                        filter, or reset everything.
                      </>
                    )
                  }
                  action={
                    <Button size="sm" variant="secondary" onClick={store.resetFilters}>
                      Reset filters
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  icon={Sparkles}
                  title="Your knowledge base is empty"
                  description={
                    <>
                      Save a page from the Chrome extension, paste a URL, or drop in a note. Everything you
                      save becomes searchable and quotable in chat.
                    </>
                  }
                  action={
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button size="sm" variant="primary" onClick={() => openIngest()}>
                        Add your first page
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={loadSample.isPending}
                        onClick={() => loadSample.mutate()}
                        title="Add six readable sample documents so search and chat have something to work with"
                      >
                        Load sample dataset
                      </Button>
                    </div>
                  }
                  secondaryAction={
                    <>
                      <a
                        href="https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked"
                        target="_blank"
                        rel="noreferrer noopener"
                        className="text-[12.5px] text-[color:var(--brand)] hover:underline"
                      >
                        How to load the extension
                      </a>
                    </>
                  }
                />
              )
            ) : (
              <>
                <DocumentTable
                  items={items}
                  selected={selected}
                  total={total}
                  sort={store.sort}
                  busyIds={busyIds}
                  activeTags={store.tags}
                  onSortChange={store.setSort}
                  onTagClick={(tag) => store.toggleTag(tag)}
                  onOpen={(item, action) =>
                    openDocument(
                      item.id,
                      0,
                      action === "tags" ? { openTagEditor: true } : action === "organize" ? { focusOrganize: true } : {},
                    )
                  }
                  onToggleSelect={store.toggleSelected}
                  onToggleAll={(checked, ids) => (checked ? store.selectMany(ids) : useLibraryStore.setState({ selected: [] }))}
                  onReindex={(id) => reindex.mutate(id)}
                  onToggleStar={(item) => organizeDocument.mutate({ id: item.id, starred: !item.starred })}
                  collections={collections}
                  onSetCollections={(item, ids) => organizeDocument.mutate({ id: item.id, collection_ids: ids })}
                  collectionNames={collectionNames}
                  trashed={inTrash}
                  softDelete={softDeleteOk}
                  onRestore={(item) => restoreMany.mutate([item.id])}
                  onDelete={(item) =>
                    setConfirm({
                      ids: [item.id],
                      kind: inTrash || !softDeleteOk ? "delete-permanent" : "delete",
                      title: item.title,
                    })
                  }
                />

                <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-2 text-[12px] text-muted">
                  <span className="font-mono tabular-nums">
                    {store.offset + 1}-{Math.min(store.offset + store.limit, total)} of {fmtNumber(total)}
                    {total > 0 ? ` · page ${currentPage}/${pages}` : ""}
                  </span>
                  <div className="flex items-center gap-1">
                    <Button size="sm" variant="ghost" className="shrink-0 whitespace-nowrap" disabled={store.offset === 0} onClick={() => store.setPaging(store.limit, store.offset - store.limit)} icon={<ChevronLeft className="size-3.5" />}>
                      Previous
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="shrink-0 whitespace-nowrap"
                      disabled={store.offset + store.limit >= total}
                      onClick={() => store.setPaging(store.limit, store.offset + store.limit)}
                    >
                      {/* Inline-flex wrapper: a raw SVG child would render as
                          display:block (preflight) and drop under the label. */}
                      <span className="inline-flex items-center gap-1">
                        Next <ChevronRight className="size-3.5 shrink-0" />
                      </span>
                    </Button>
                  </div>
                </div>
              </>
            )}
          </Card>

          {total ? (
            <p className="text-center text-[11.5px] text-muted">
              Deleting a document removes its chunks and vectors; conversations that cited it keep the stored citation
              text.
            </p>
          ) : null}
        </div>
      </div>
    );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {draggingFiles ? (
        <div className="pointer-events-none fixed inset-3 z-50 flex items-center justify-center rounded-3xl border-2 border-dashed border-[color:var(--brand)] bg-[color:color-mix(in_oklab,var(--brand)_10%,transparent)] backdrop-blur-[1px]" aria-hidden>
          <div className="rounded-2xl border border-line bg-surface px-6 py-4 text-center shadow-panel">
            <FileUp className="mx-auto size-6 text-[color:var(--brand)]" />
            <p className="mt-2 text-[14px] font-semibold">Drop files to add them to your library</p>
            <p className="mt-0.5 text-[12px] text-muted">.txt · .md · .html · .csv · .json · .pdf — chunked and embedded in the background</p>
          </div>
        </div>
      ) : null}
      {isWide ? (
        <Group
          id={LIBRARY_LAYOUT_ID}
          orientation="horizontal"
          defaultLayout={libraryLayout}
          onLayoutChanged={onLibraryLayoutChanged}
        >
          <Panel id="library" className="flex min-h-0 w-full flex-col">
            {header}
            {body}
          </Panel>

          <Separator aria-label="Resize collections and tags panel" className="separator" />

          <Panel
            id={FACETS_PANEL_ID}
            panelRef={facetsPanel}
            className="flex min-h-0 w-full flex-col"
            defaultSize={FACETS_DEFAULT}
            minSize={FACETS_MIN}
            maxSize={FACETS_MAX}
            collapsible
            collapsedSize="0rem"
          >
            {facetsRail}
          </Panel>
        </Group>
      ) : (
        <>
          {header}
          {body}
        </>
      )}

      <Modal
        open={encryptedExportOpen}
        onOpenChange={setEncryptedExportOpen}
        title="Export encrypted backup"
        description="The whole library (with chunk text) encrypted with your passphrase (AES-256-GCM). Anyone with this file AND the passphrase can read it — there is no recovery if you lose the passphrase."
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEncryptedExportOpen(false)} disabled={encExportBusy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<Lock className="size-3.5" />}
              loading={encExportBusy}
              disabled={encPass.length < 8 || encPass !== encPassConfirm}
              onClick={() => void onEncryptedExport()}
            >
              Encrypt &amp; download
            </Button>
          </>
        }
      >
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (encPass.length >= 8 && encPass === encPassConfirm) void onEncryptedExport();
          }}
        >
          <Field label="Passphrase" hint="At least 8 characters. You will need exactly this to import the file.">
            <Input
              type="password"
              value={encPass}
              onChange={(event) => setEncPass(event.target.value)}
              autoComplete="new-password"
              aria-label="Export passphrase"
            />
          </Field>
          <Field label="Repeat passphrase" error={encPassConfirm && encPass !== encPassConfirm ? "Passphrases do not match" : undefined}>
            <Input
              type="password"
              value={encPassConfirm}
              onChange={(event) => setEncPassConfirm(event.target.value)}
              autoComplete="new-password"
              aria-label="Repeat export passphrase"
            />
          </Field>
        </form>
      </Modal>

      <Modal
        open={encryptedImport !== null}
        onOpenChange={(value) => {
          if (!value) {
            setEncryptedImport(null);
            setEncryptedImportPass("");
          }
        }}
        title="Import encrypted backup"
        description={`This file is a passphrase-encrypted export (${encryptedImport?.documents ?? "?"} documents, created ${encryptedImport?.exported_at ? String(encryptedImport.exported_at).slice(0, 19).replace("T", " ") : "?"}). Enter its passphrase to decrypt and import.`}
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setEncryptedImport(null);
                setEncryptedImportPass("");
              }}
              disabled={encImportBusy}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<Lock className="size-3.5" />}
              loading={encImportBusy}
              disabled={!encryptedImportPass}
              onClick={() => void onEncryptedImport()}
            >
              Decrypt &amp; import
            </Button>
          </>
        }
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (encryptedImportPass) void onEncryptedImport();
          }}
        >
          <Field label="Passphrase">
            <Input
              type="password"
              value={encryptedImportPass}
              onChange={(event) => setEncryptedImportPass(event.target.value)}
              autoComplete="current-password"
              aria-label="Import passphrase"
            />
          </Field>
        </form>
      </Modal>

      {/* Bulk "move into a collection" (F-COLL-01): the two scopes the row
          menu's single-document move cannot express. */}
      <Modal
        open={moveOpen}
        onOpenChange={setMoveOpen}
        title="Move to collection"
        description="Each document leaves every other collection, so the destination is the only one it belongs to afterwards."
        size="sm"
        footer={
          <>
            <span className="me-auto text-[11.5px] text-muted">
              {selected.length
                ? `${selected.length} selected`
                : `Nothing ticked - this would move all ${fmtNumber(summary.data?.documents ?? 0)} live document(s)`}
            </span>
            <Button variant="ghost" onClick={() => setMoveOpen(false)} disabled={moveDocuments.isPending}>
              Cancel
            </Button>
          </>
        }
      >
        <ul className="space-y-1.5">
          {collections.map((collection) => {
            const isCurrent = store.collectionId === collection.id;
            return (
              <li key={collection.id}>
                <button
                  type="button"
                  disabled={moveDocuments.isPending}
                  onClick={() => {
                    moveDocuments.mutate(
                      selected.length ? { ids: selected, collection_id: collection.id } : { all: true, collection_id: collection.id },
                      { onSuccess: () => { setMoveOpen(false); useLibraryStore.setState({ selected: [] }); } },
                    );
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors",
                    isCurrent ? "border-accent bg-accent-soft" : "border-line bg-surface-2 hover:border-line-strong",
                  )}
                >
                  <Folder className="size-3.5 shrink-0 text-muted" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{collection.name}</span>
                  <span className="shrink-0 text-[11.5px] text-muted">
                    {fmtNumber(collection.document_count ?? 0)} doc(s)
                  </span>
                </button>
              </li>
            );
          })}
          {collections.length ? null : (
            <li className="px-2.5 py-3 text-[12.5px] text-muted">
              No collections yet - create one in the Collections panel first.
            </li>
          )}
        </ul>
      </Modal>

      <Modal
        open={copyOpen}
        onOpenChange={setCopyOpen}
        title="Copy to collection"
        description="Each selected document gains the destination collection; its existing collections are kept."
        size="sm"
        footer={
          <>
            <span className="me-auto text-[11.5px] text-muted">
              {selected.length ? `${selected.length} selected` : "Select documents first"}
            </span>
            <Button variant="ghost" onClick={() => setCopyOpen(false)} disabled={copyDocuments.isPending}>
              Cancel
            </Button>
          </>
        }
      >
        <ul className="space-y-1.5">
          {collections.map((collection) => (
            <li key={collection.id}>
              <button
                type="button"
                disabled={copyDocuments.isPending || !selected.length}
                onClick={() => {
                  copyDocuments.mutate(
                    { ids: selected, collection_id: collection.id },
                    { onSuccess: () => { setCopyOpen(false); useLibraryStore.setState({ selected: [] }); } },
                  );
                }}
                className="flex w-full items-center gap-2 rounded-lg border border-line bg-surface-2 px-2.5 py-2 text-left text-[13px] transition-colors hover:border-line-strong"
              >
                <Folder className="size-3.5 shrink-0 text-muted" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{collection.name}</span>
                <span className="shrink-0 text-[11.5px] text-muted">{fmtNumber(collection.document_count ?? 0)} doc(s)</span>
              </button>
            </li>
          ))}
          {collections.length ? null : (
            <li className="px-2.5 py-3 text-[12.5px] text-muted">No collections yet - create one in the Collections panel first.</li>
          )}
        </ul>
      </Modal>

      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(value) => (value ? null : setConfirm(null))}
        title={
          confirm?.kind === "delete-collection"
            ? `Delete the “${confirm.collection?.name ?? "collection"}” collection?`
            : confirm?.kind === "reindex-all"
            ? "Re-index the whole corpus?"
            : confirm?.kind === "reindex"
              ? `Re-index ${confirm?.ids?.length ?? 0} document${confirm?.ids?.length === 1 ? "" : "s"}?`
              : confirm?.kind === "delete-permanent"
                ? confirm?.ids?.length === 1
                  ? "Delete this document permanently?"
                  : `Delete ${confirm?.ids?.length ?? 0} documents permanently?`
                : confirm?.ids?.length === 1
                  ? "Delete this document?"
                  : `Delete ${confirm?.ids?.length ?? 0} documents?`
        }
        description={
          confirm?.kind === "delete-collection"
            ? `The collection is deleted, but its ${confirm.collection?.document_count ?? 0} document(s) stay in the library - they simply become unfiled.`
            : confirm?.kind === "reindex-all"
            ? `ALL ${fmtNumber(summary.data?.documents ?? 0)} documents in the corpus will be re-embedded with the current model in the background — whatever is selected here. Watch progress in the jobs pill; search keeps working meanwhile.`
            : confirm?.kind === "reindex"
              ? `Only these documents will be re-indexed: ${summarizeNames(confirm.titles ?? [])}. Their stored text will be re-chunked and re-embedded in the background; results refresh as each page finishes.`
              : confirm?.kind === "delete-permanent"
                ? confirm?.title
                  ? `“${confirm.title}” and all of its chunks will be permanently erased. This cannot be undone.`
                  : `${confirm?.ids?.length ?? 0} documents and all of their chunks will be permanently erased. This cannot be undone.`
                : confirm?.title
                  ? `“${confirm.title}” moves to Trash — it disappears from search and Chat, but nothing is erased yet. Undo right after, or restore it later from Trash.`
                  : `${confirm?.ids?.length ?? 0} documents move to Trash — hidden from search and Chat, but restorable. Nothing is erased yet.`
        }
        confirmLabel={
          confirm?.kind === "delete-collection"
            ? "Delete collection"
            : confirm?.kind === "reindex-all"
            ? "Re-index all"
            : confirm?.kind === "reindex"
              ? "Re-index"
              : confirm?.kind === "delete-permanent"
                ? "Delete permanently"
                : "Move to Trash"
        }
        busy={deleteMany.isPending || reindexMany.isPending || deleteCollection.isPending}
        onConfirm={() => {
          if (confirm?.kind === "delete-collection") {
            deleteCollection.mutate(confirm.collection.id);
          } else if (confirm?.kind === "reindex") {
            const names = summarizeNames(confirm.titles ?? []);
            reindexMany.mutate(confirm.ids, {
              onSuccess: (result) => {
                if (result?.scheduled) toastSuccess(`Re-indexing: ${names}`);
                useLibraryStore.setState({ selected: [] });
              },
            });
          } else if (confirm?.kind === "reindex-all") {
            reindexMany.mutate(null, {
              onSuccess: (result) => {
                if (result?.scheduled) toastSuccess(`Re-indexing all ${result.scheduled} document${result.scheduled === 1 ? "" : "s"}`);
              },
            });
          } else {
            deleteMany.mutate(
              { ids: confirm.ids, permanent: confirm?.kind === "delete-permanent" },
              { onSuccess: () => useLibraryStore.setState({ selected: [] }) },
            );
          }
          setConfirm(null);
        }}
      />

    </div>
  );
}

export default LibraryPage;