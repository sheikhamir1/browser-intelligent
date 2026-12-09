/**
 * Shared query/mutation hooks.
 *
 * Grouped by resource so a page reads like a list of intents
 * (`useDocumentList`, `useReindexDocument`) rather than a list of endpoints.
 * Each mutation declares what it invalidates right next to it - the single
 * biggest reliability win of using react-query here: one document finishing
 * embedding refreshes the table, the stat tiles and the sidebar list from one
 * place, instead of every component remembering to poll.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastError, toastInfo, toastSuccess, toastWarning, toastWithUndo } from "@/lib/toast.js";

import { ApiError, activityApi, apiUrl, collectionsApi, conversationsApi, documentsApi, docsApi, healthApi, ingestApi, neverSaveApi, providersApi, sampleApi, savedViewsApi, securityApi, statsApi, webhooksApi } from "@/lib/api.js";
import { STALE, queryKeys } from "@/lib/queryClient.js";
import { withFix } from "@/lib/friendlyError.js";
import { announceQueuedJobs, ensureNotifyPermission, notifyImportFinished } from "@/lib/notify.js";
import { useSettings } from "@/store/settingsStore.js";

/** The human-readable line we show for any failure (toast, banner, inline note).
 *  Appends a "Tip:" fix line for known, actionable failure shapes (F-USR-07). */
export function errorMessage(error, fallback = "Something went wrong") {
  if (!error) return fallback;
  const raw = error instanceof ApiError ? error.message || fallback : String(error?.message || fallback);
  return withFix(raw);
}

/** True while a job still has work to do (used to decide "keep polling"). */
export const ACTIVE_JOB_STATUSES = new Set(["queued", "pending", "running", "cleaning", "chunking", "embedding"]);
export const isJobActive = (status) => ACTIVE_JOB_STATUSES.has(String(status ?? "").toLowerCase());

// --------------------------------------------------------------------------- //
// health / config / stats
// --------------------------------------------------------------------------- //

/**
 * Liveness + per-component checks (`{status, version, checks:{database,
 * embeddings, llm}}`). A failing backend renders as an offline banner rather
 * than an error state, so `error` is consumed, not thrown.
 */
export function useHealth({ enabled = true, refetchInterval = 30_000 } = {}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.check(),
    enabled,
    staleTime: STALE.health,
    refetchInterval,
    refetchOnWindowFocus: true,
  });
  // Manual refresh (the badge click): ask the backend to bypass its 20s probe
  // cache and re-check live, then write the fresh result into the cache so the
  // poll and every other consumer see it too. The automatic poll stays cached.
  const refresh = useMutation({
    mutationFn: () => healthApi.check({ fresh: true }),
    onSuccess: (data) => client.setQueryData(queryKeys.health, data),
  });
  return { ...query, refresh };
}

/** Server capabilities: providers, feature flags, limits and default settings. */
export function useConfig() {
  return useQuery({ queryKey: queryKeys.config, queryFn: () => healthApi.config(), staleTime: STALE.config });
}

/**
 * The provider matrix (chat + embeddings), including live availability.
 *
 * `probe: true` asks the backend for a real generation and a real embed; that costs
 * one call each, so the default is the cheap view and the Settings card only requests
 * the expensive one from its "Reprobe" button. 15s staleness is deliberate: the answer
 * can change under us (someone starts Ollama), but polling a daemon we cannot reach
 * every second is how a status page becomes an outage.
 */
export function useProviders({ probe = false } = {}) {
  return useQuery({
    queryKey: queryKeys.providers(probe),
    queryFn: () => providersApi.get(probe ? { probe: true } : undefined),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
}

/**
 * The model catalog: which chat / embedding / reranker models this backend offers,
 * which one is current, and (for embeddings) each option's native width.
 *
 * The options come from the backend's environment, so adding a model there is all
 * it takes for it to appear in Settings - nothing is hardcoded in the frontend.
 * `probe: true` additionally reports which Ollama models are installed, which is
 * why it is opt-in rather than polled.
 *
 * Staleness is deliberately short and refetch-on-focus is on: the chat composer
 * renders the engine/model from THIS query, so a 60s window here is 60s of
 * labelling the wrong engine after a switch (or after `curl` switched it from
 * another shell). A refetch is one cheap GET, no generation.
 */
export function useModelCatalog({ probe = false } = {}) {
  return useQuery({
    queryKey: queryKeys.modelCatalog(probe),
    queryFn: () => providersApi.models(probe ? { probe: true } : undefined),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
}

/**
 * Switch providers at runtime.
 *
 * The response IS the new provider state, so it is written straight into the cache
 * instead of refetched - that keeps the UI consistent with what the server applied
 * even if a second browser tab is looking at the old value. Everything derived from
 * the provider (the model catalog the chat bar renders, config, health badges,
 * stats, and the library's embedded counts) is invalidated alongside it.
 *
 * The engine pin is also reset: a `provider`/`model` override picked earlier lived
 * in localStorage and silently overrode the NEW default on every question - the
 * chat bar kept naming the old engine while the request went somewhere else.
 * The pin is dropped (retrieval knobs stay) and the toast says so, so "Apply to
 * this process" is exactly that: this browser follows the server default too.
 */
export function useSwitchProviders() {
  const client = useQueryClient();
  const resetProviderPin = useSettings((state) => state.resetProviderPin);
  return useMutation({
    mutationFn: ({ patch, requireReady = true }) =>
      providersApi.set(patch, { require_ready: requireReady ? "true" : "false" }),
    onSuccess: (data) => {
      client.setQueryData(queryKeys.providers(false), data);
      // Both probe variants: the composer reads probe=true, Settings probe=false.
      client.invalidateQueries({ queryKey: queryKeys.modelCatalog(false) });
      client.invalidateQueries({ queryKey: queryKeys.modelCatalog(true) });
      client.invalidateQueries({ queryKey: queryKeys.config });
      client.invalidateQueries({ queryKey: queryKeys.health });
      client.invalidateQueries({ queryKey: queryKeys.stats });
      client.invalidateQueries({ queryKey: ["documents"] });
      resetProviderPin();
      const warnings = data?.warnings ?? [];
      if (warnings.length) toastWarning(`Switched, with ${warnings.length} warning(s): ${warnings[0]}`, { duration: 9000 });
      else
        toastSuccess(
          `Providers applied: ${data?.chat?.provider ?? "?"} answers, ${data?.embedding?.provider ?? "?"} vectors — chat now follows this default`,
        );
    },
    // A refused switch (409) must be as informative as a successful one: the API
    // body already contains the daemon's model list and the exact fix command.
    onError: (error) => toastError(`Could not switch providers: ${errorMessage(error)}`, { duration: 10_000 }),
  });
}

export function useStats() {
  return useQuery({ queryKey: queryKeys.stats, queryFn: () => statsApi.overview(), staleTime: STALE.list });
}

// --------------------------------------------------------------------------- //
// documents
// --------------------------------------------------------------------------- //

/** @see documentsApi.list - `{items, total, limit, offset, counts}` */
export function useDocumentList(params) {
  return useQuery({
    queryKey: queryKeys.documents(params),
    queryFn: () => documentsApi.list(params),
    staleTime: STALE.list,
    placeholderData: (previous) => previous, // keeps the table visible while paging
    // While an embedding job runs, the status column must not go stale.
    refetchInterval: (query) => (query.state.data?.items?.some((d) => isJobActive(d.job?.status)) ? 5000 : false),
  });
}

export function useDocumentSummary() {
  return useQuery({
    queryKey: queryKeys.documentSummary,
    queryFn: () => documentsApi.summary(),
    staleTime: STALE.list,
  });
}

/** One document plus its latest job (`GET /api/documents/{id}`). */
export function useDocument(id) {
  return useQuery({
    queryKey: queryKeys.document(id),
    queryFn: () => documentsApi.get(id),
    enabled: Boolean(id),
    staleTime: STALE.list,
  });
}

/** Chunk-by-chunk view of a document, with per-chunk embedding state. */
export function useDocumentPreview(id, { limit = 10, offset = 0 } = {}) {
  return useQuery({
    queryKey: queryKeys.documentPreview(id, { limit, offset }),
    queryFn: () => documentsApi.preview(id, { limit, offset }),
    enabled: Boolean(id),
    staleTime: 60_000,
    placeholderData: (previous) => previous,
  });
}

/**
 * Invalidate every query a corpus mutation can change, so delete / reindex /
 * tag-editing cannot drift apart.
 */
export function useCorpusInvalidator() {
  const client = useQueryClient();
  return (documentId) => {
    client.invalidateQueries({ queryKey: ["documents"] });
    client.invalidateQueries({ queryKey: ["ingest"] });
    client.invalidateQueries({ queryKey: queryKeys.stats });
    client.invalidateQueries({ queryKey: queryKeys.documentSummary });
    if (documentId) {
      client.invalidateQueries({ queryKey: queryKeys.document(documentId) });
      client.invalidateQueries({ queryKey: ["documents", "preview", documentId] });
    }
  };
}

export function useUpdateTags() {
  const invalidate = useCorpusInvalidator();
  return useMutation({
    mutationFn: ({ id, tags }) => documentsApi.update(id, { tags }),
    onSuccess: (_data, { id }) => invalidate(id),
    onError: (error) => toastError(`Could not save tags: ${errorMessage(error)}`),
  });
}

/**
 * Delete documents (U-DATA-03): soft by default — rows move to Trash and the
 * success toast offers Undo (the restore call); `permanent: true` erases for
 * good. Variables are `{ ids, permanent }`; the result carries the exact
 * affected ids (from the bulk route, or the request itself for a single id).
 */
export function useDeleteDocuments() {
  const invalidate = useCorpusInvalidator();
  return useMutation({
    // One round-trip for many ids, the dedicated route for a single id.
    mutationFn: async ({ ids, permanent = false }) => {
      if (ids.length === 1) {
        await documentsApi.remove(ids[0], permanent);
        return { deleted: ids, failed: [], permanent };
      }
      const result = await documentsApi.removeMany(ids, permanent);
      return { ...result, permanent };
    },
    onSuccess: (result) => {
      const deleted = result?.deleted?.length ?? 0;
      const failed = result?.failed?.length ?? 0;
      const noun = (count) => `${count} document${count === 1 ? "" : "s"}`;
      if (!deleted) {
        toastError("Nothing was deleted");
      } else if (result.permanent) {
        if (failed) toastWarning(`${noun(deleted)} permanently deleted, ${failed} could not be removed`);
        else toastSuccess(`${noun(deleted)} permanently deleted`);
      } else if (failed) {
        toastWarning(`${noun(deleted)} moved to Trash, ${failed} could not be removed`);
      } else {
        toastWithUndo(`${noun(deleted)} moved to Trash`, async () => {
          try {
            await documentsApi.restoreMany(result.deleted);
            invalidate();
            toastSuccess("Restored");
          } catch (error) {
            toastError(`Could not restore: ${errorMessage(error)}`);
          }
        });
      }
      invalidate();
    },
    onError: (error) => toastError(`Delete failed: ${errorMessage(error)}`),
  });
}

/** Restore trashed documents (Trash view bulk/row actions). */
export function useRestoreDocuments() {
  const invalidate = useCorpusInvalidator();
  return useMutation({
    mutationFn: (ids) => documentsApi.restoreMany(ids),
    onSuccess: (result) => {
      const restored = result?.restored?.length ?? 0;
      invalidate();
      if (restored) toastSuccess(`${restored} document${restored === 1 ? "" : "s"} restored`);
      else toastWarning("Nothing was restored");
    },
    onError: (error) => toastError(`Restore failed: ${errorMessage(error)}`),
  });
}

/**
 * Re-chunk + re-embed from the stored text (does NOT re-fetch the URL - the
 * queue does that). Returns 202 with a job id; `useJobWatcher` draws progress.
 */
export function useReindexDocument() {
  const invalidate = useCorpusInvalidator();
  return useMutation({
    mutationFn: (id) => documentsApi.reindex(id),
    onSuccess: (result, id) => {
      invalidate(id);
      toastInfo(result?.job_id ? "Re-index queued - watch the Jobs panel" : "Re-index queued");
    },
    onError: (error) => toastError(`Re-index failed: ${errorMessage(error)}`),
  });
}

/**
 * Bulk re-index (U-DATA-05/U-ING-05): one call for the Library selection
 * (`ids`) or the whole corpus (`null`). Jobs land in the background - the App
 * jobs pill and the Library rows (via useJobWatcher) are the progress surface.
 */
export function useReindexMany() {
  const invalidate = useCorpusInvalidator();
  return useMutation({
    mutationFn: (ids) => documentsApi.reindexCorpus(ids),
    onSuccess: (result) => {
      // No success toast here: callers announce the exact scope ("Re-indexing:
      // <names>" / "Re-indexing all N") so the user can see what was queued.
      const scheduled = result?.scheduled ?? 0;
      const failed = result?.failed?.length ?? 0;
      invalidate();
      if (!scheduled) toastWarning("Nothing was re-indexed");
      else if (failed) toastWarning(`Re-indexing ${scheduled} document(s) - ${failed} could not be queued`);
    },
    onError: (error) => toastError(`Re-index failed: ${errorMessage(error)}`),
  });
}

// --------------------------------------------------------------------------- //
// ingestion
// --------------------------------------------------------------------------- //

/** Recent jobs feed (`GET /api/ingest/jobs`) - the dashboard's activity panel. */
export function useIngestJobList({ limit = 20, status = "" } = {}) {
  return useQuery({
    queryKey: queryKeys.jobs({ limit, status }),
    queryFn: () => ingestApi.jobs({ limit, status: status || undefined }),
    staleTime: 10_000,
    refetchInterval: (query) => (query.state.data?.items?.some((job) => isJobActive(job.status)) ? 4000 : false),
  });
}

/**
 * Poll specific job ids to completion and expose `progress[jobId]` for rows.
 *
 * `jobs` is `{ [jobId]: documentId }`, collected from ingest responses. The
 * interval is a plain `useSettings.getState()` read on purpose: the poll period
 * is not a value the UI renders, and making it reactive would re-create the
 * query whenever the user drags a slider.
 */
export function useJobWatcher(jobs = {}) {
  const ids = Object.keys(jobs);
  const key = ids.slice().sort().join(",");
  const client = useQueryClient();
  const [streamProgress, setStreamProgress] = useState(null);
  const [streamLive, setStreamLive] = useState(false);

  // Live stream first (U-ING-04): one SSE connection replaces per-job polling
  // while it is healthy; any stream failure falls back to the polling query
  // below. EventSource reconnects natively, flipping streamLive back on.
  useEffect(() => {
    if (!ids.length || typeof EventSource === "undefined") return undefined;
    const source = new EventSource(apiUrl("/api/ingest/jobs/stream?limit=100"));
    source.onmessage = (event) => {
      try {
        const snapshot = JSON.parse(event.data);
        const map = {};
        for (const item of snapshot.items ?? []) {
          if (item?.id && ids.includes(item.id)) {
            map[item.id] = {
              ...item,
              job_id: item.id,
              progress: {
                total: item.total_chunks ?? 0,
                embedded: item.embedded_chunks ?? 0,
                failed: item.failed_chunks ?? 0,
                percent: item.percent ?? 0,
              },
            };
          }
        }
        setStreamProgress(map);
        setStreamLive(true);
      } catch {
        // Partial frame: keep the last good state (polling covers gaps).
      }
    };
    source.onerror = () => setStreamLive(false);
    return () => {
      source.close();
      setStreamLive(false);
      setStreamProgress(null);
    };
    // `key` captures the watched id set; `ids` is derived from it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const query = useQuery({
    queryKey: ["ingest", "watch", key],
    queryFn: async () =>
      Object.fromEntries(
        await Promise.all(
          ids.map(async (id) => {
            try {
              return [id, await ingestApi.job(id)];
            } catch (error) {
              // A job row can be deleted while we watch it: keep showing the row.
              return [id, { job_id: id, status: "unknown", error_message: errorMessage(error) }];
            }
          }),
        ),
      ),
    enabled: ids.length > 0,
    refetchInterval: (state) =>
      streamLive
        ? false
        : ids.some((id) => isJobActive(state.state.data?.[id]?.status))
          ? Math.max(1000, useSettings.getState().jobPollMs || 2500)
          : false,
  });

  const progress = streamLive && streamProgress ? streamProgress : (query.data ?? {});

  // Once nothing is active any more, the corpus views must show the new counts.
  const terminal = ids.length > 0 && ids.every((id) => !isJobActive(progress?.[id]?.status));
  useEffect(() => {
    if (terminal) {
      client.invalidateQueries({ queryKey: ["documents"] });
      client.invalidateQueries({ queryKey: queryKeys.stats });
      client.invalidateQueries({ queryKey: queryKeys.documentSummary });
    }
  }, [terminal, client]);

  return { ...query, progress, hasActive: ids.some((id) => isJobActive(progress?.[id]?.status)) };
}

// --------------------------------------------------------------------------- //
// organisation: collections (F-UX-03), saved views (F-UX-04), star (F-UX-10)
// --------------------------------------------------------------------------- //

export function useCollections() {
  return useQuery({
    queryKey: queryKeys.collections,
    queryFn: () => collectionsApi.list(),
    staleTime: STALE.list,
  });
}

/** Collections with a plain `{id: name}` lookup for table rows. */
export function useCollectionNames() {
  const { data } = useCollections();
  const byId = {};
  for (const collection of data?.items ?? []) byId[collection.id] = collection.name;
  return byId;
}

export function useCreateCollection() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (payload) => collectionsApi.create(payload),
    onSuccess: (data) => {
      client.invalidateQueries({ queryKey: queryKeys.collections });
      toastSuccess(`Collection “${data?.name ?? ""}” created`);
    },
    onError: (error) => toastError(`Could not create the collection: ${errorMessage(error)}`),
  });
}

export function useUpdateCollection() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...patch }) => collectionsApi.update(id, patch),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.collections }),
    onError: (error) => toastError(`Could not update the collection: ${errorMessage(error)}`),
  });
}

export function useDeleteCollection() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id) => collectionsApi.remove(id),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: queryKeys.collections });
      client.invalidateQueries({ queryKey: ["documents"] });
      toastSuccess("Collection deleted - its documents are unfiled, not deleted");
    },
    onError: (error) => toastError(`Could not delete the collection: ${errorMessage(error)}`),
  });
}

export function useSavedViews() {
  return useQuery({
    queryKey: queryKeys.savedViews,
    queryFn: () => savedViewsApi.list(),
    staleTime: STALE.list,
  });
}

export function useCreateSavedView() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (payload) => savedViewsApi.create(payload),
    onSuccess: (data) => {
      client.invalidateQueries({ queryKey: queryKeys.savedViews });
      toastSuccess(`View “${data?.name ?? ""}” saved`);
    },
    onError: (error) => toastError(`Could not save the view: ${errorMessage(error)}`),
  });
}

export function useDeleteSavedView() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id) => savedViewsApi.remove(id),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.savedViews }),
    onError: (error) => toastError(`Could not delete the view: ${errorMessage(error)}`),
  });
}

/** Star/unstar or set collection memberships (move/copy) via the document PATCH. */
export function useOrganizeDocument() {
  const invalidate = useCorpusInvalidator();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, starred, collection_id, collection_ids }) =>
      documentsApi.update(id, {
        ...(starred !== undefined ? { starred } : {}),
        ...(collection_ids !== undefined
          ? { collection_ids }
          : collection_id !== undefined
            ? { collection_id }
            : {}),
      }),
    onSuccess: (_data, { id, starred, collection_ids }) => {
      invalidate(id);
      client.invalidateQueries({ queryKey: queryKeys.collections });
      if (starred !== undefined) toastSuccess(starred ? "Starred" : "Star removed");
      else if (collection_ids !== undefined) toastSuccess("Collections updated");
    },
    onError: (error) => toastError(`Could not update the document: ${errorMessage(error)}`),
  });
}

/** Upload dropped files (F-UX-05); per-file results are returned for the caller to announce. */
export function useUploadFiles() {
  const invalidate = useCorpusInvalidator();
  return useMutation({
    mutationFn: ({ files, tags, collectionId } = {}) => {
      ensureNotifyPermission();
      const form = new FormData();
      for (const file of files ?? []) form.append("files", file);
      if (tags) form.append("tags", Array.isArray(tags) ? tags.join(",") : String(tags));
      // The Library's selected collection travels with the drop, so files land
      // filed instead of in "All documents".
      if (collectionId) form.append("collection_id", collectionId);
      return ingestApi.files(form);
    },
    onSuccess: (result) => {
      invalidate();
      const accepted = result?.accepted?.length ?? 0;
      const rejected = result?.rejected?.length ?? 0;
      const jobs = {};
      for (const item of result?.accepted ?? []) {
        if (item.job_id && item.document_id) jobs[item.job_id] = item.document_id;
      }
      announceQueuedJobs(jobs);
      if (accepted) notifyImportFinished(accepted, accepted === 1 ? "file" : "files");
      if (accepted && rejected) toastWarning(`${accepted} file(s) queued, ${rejected} rejected - see the list`);
      else if (accepted) toastSuccess(`${accepted} file(s) queued for embedding`);
      else if (rejected) toastError(`Nothing was added: ${result.rejected[0]?.error ?? "all files were rejected"}`);
    },
    onError: (error) => toastError(`Upload failed: ${errorMessage(error)}`),
  });
}

/**
 * Bulk move into one collection: `{ ids }` for the current selection, or
 * `{ all: true }` for the whole corpus (the Library's "move everything I can
 * see" without paging first). Both invalidate the corpus and the collection
 * memberships, so the panel counts and the rows' badges update together.
 */
export function useMoveDocuments() {
  const invalidate = useCorpusInvalidator();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (payload) => documentsApi.moveMany(payload),
    onSuccess: (data, payload) => {
      invalidate();
      client.invalidateQueries({ queryKey: queryKeys.collections });
      const scope = payload?.all ? "every document" : `${payload?.ids?.length ?? 0} document(s)`;
      toastSuccess(`Moved ${scope} into ${data?.name || "the collection"}`);
    },
    onError: (error) => toastError(`Could not move the documents: ${errorMessage(error)}`),
  });
}

/** Bulk copy into one collection (keeps other memberships). */
export function useCopyDocuments() {
  const invalidate = useCorpusInvalidator();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (payload) => documentsApi.copyMany(payload),
    onSuccess: (data, payload) => {
      invalidate();
      client.invalidateQueries({ queryKey: queryKeys.collections });
      const scope = payload?.all ? "every document" : `${payload?.ids?.length ?? 0} document(s)`;
      toastSuccess(`Copied ${scope} into ${data?.name || "the collection"}`);
    },
    onError: (error) => toastError(`Could not copy the documents: ${errorMessage(error)}`),
  });
}

// --------------------------------------------------------------------------- //
// activity timeline (F-UX-15), do-not-save list (F-SAFE-02), env check (F-SAFE-05)
// --------------------------------------------------------------------------- //

export function useActivity(kind = null) {
  return useQuery({
    queryKey: queryKeys.activity(kind),
    queryFn: () => activityApi.list(kind ? { kind, limit: 50 } : { limit: 50 }),
    staleTime: STALE.list,
  });
}

export function useNeverSaveRules() {
  return useQuery({
    queryKey: queryKeys.neverSave,
    queryFn: () => neverSaveApi.list(),
    staleTime: STALE.list,
  });
}

export function useAddNeverSaveRule() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (pattern) => neverSaveApi.create(pattern),
    onSuccess: (data, pattern) => {
      client.invalidateQueries({ queryKey: queryKeys.neverSave });
      toastSuccess(`“${data?.pattern ?? pattern}” will never be saved`);
    },
    onError: (error) => toastError(`Could not add the rule: ${errorMessage(error)}`),
  });
}

export function useRemoveNeverSaveRule() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id) => neverSaveApi.remove(id),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: queryKeys.neverSave });
      toastSuccess("Rule removed — that site can be saved again");
    },
    onError: (error) => toastError(`Could not remove the rule: ${errorMessage(error)}`),
  });
}

/** One-off would-this-be-blocked probe for the Settings test box. */
export function useCheckNeverSave() {
  return useMutation({
    mutationFn: (url) => neverSaveApi.check(url),
    onError: (error) => toastError(`Could not test that URL: ${errorMessage(error)}`),
  });
}

export function useEnvCheck() {
  return useQuery({
    queryKey: queryKeys.envCheck,
    queryFn: () => securityApi.envCheck(),
    staleTime: 30_000,
  });
}

export function useSampleStatus() {
  return useQuery({
    queryKey: queryKeys.sample,
    queryFn: () => sampleApi.status(),
    staleTime: STALE.list,
  });
}

export function useLoadSample() {
  const invalidate = useCorpusInvalidator();
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => {
      ensureNotifyPermission();
      return sampleApi.load();
    },
    onSuccess: (result) => {
      invalidate();
      client.invalidateQueries({ queryKey: queryKeys.sample });
      const jobs = {};
      for (const doc of result?.documents ?? []) {
        if (doc.job_id && doc.document_id) jobs[doc.job_id] = doc.document_id;
      }
      announceQueuedJobs(jobs);
      notifyImportFinished(result?.loaded ?? 0, "sample documents");
      toastSuccess(`Sample dataset loaded (${result?.loaded ?? 0} documents) — try searching for “chunking”`);
    },
    onError: (error) => toastError(`Could not load the sample dataset: ${errorMessage(error)}`),
  });
}

export function useRemoveSample() {
  const invalidate = useCorpusInvalidator();
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => sampleApi.remove(),
    onSuccess: (result) => {
      invalidate();
      client.invalidateQueries({ queryKey: queryKeys.sample });
      toastSuccess(`Removed ${result?.removed ?? 0} sample document(s)`);
    },
    onError: (error) => toastError(`Could not remove the sample dataset: ${errorMessage(error)}`),
  });
}

// --------------------------------------------------------------------------- //
// webhooks (F-DEV-07)
// --------------------------------------------------------------------------- //

export function useWebhooks() {
  return useQuery({
    queryKey: queryKeys.webhooks,
    queryFn: () => webhooksApi.list(),
    staleTime: STALE.list,
  });
}

export function useCreateWebhook() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (payload) => webhooksApi.create(payload),
    onSuccess: (data) => {
      client.invalidateQueries({ queryKey: queryKeys.webhooks });
      toastSuccess(
        data?.secret
          ? `Webhook saved — signing secret: ${data.secret}`
          : "Webhook saved",
      );
    },
    onError: (error) => toastError(`Could not save the webhook: ${errorMessage(error)}`),
  });
}

export function useUpdateWebhook() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...patch }) => webhooksApi.update(id, patch),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.webhooks }),
    onError: (error) => toastError(`Could not update the webhook: ${errorMessage(error)}`),
  });
}

export function useDeleteWebhook() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id) => webhooksApi.remove(id),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: queryKeys.webhooks });
      toastSuccess("Webhook removed");
    },
    onError: (error) => toastError(`Could not remove the webhook: ${errorMessage(error)}`),
  });
}

export function useTestWebhook() {
  return useMutation({
    mutationFn: (id) => webhooksApi.test(id),
    onSuccess: (result) => {
      if (result?.ok) toastSuccess(`Test delivered (HTTP ${result.status})`);
      else toastError(`Test delivery failed: ${result?.error ?? "unknown error"}`);
    },
    onError: (error) => toastError(`Test delivery failed: ${errorMessage(error)}`),
  });
}

// --------------------------------------------------------------------------- //
// docs (the repository's own Markdown, rendered in the Docs dock)
// --------------------------------------------------------------------------- //

/** The Docs dock's file list (`GET /api/docs` -> `{items, count, source}`). */
export function useDocsList() {
  return useQuery({
    queryKey: queryKeys.docs,
    queryFn: () => docsApi.list(),
    staleTime: STALE.config, // the files only change when the repo changes
    refetchOnWindowFocus: false,
  });
}

/** One Markdown document's raw text (`GET /api/docs/{name}`). */
export function useDoc(name) {
  return useQuery({
    queryKey: queryKeys.doc(name),
    queryFn: () => docsApi.get(name),
    enabled: Boolean(name),
    staleTime: STALE.config,
    refetchOnWindowFocus: false,
  });
}

// --------------------------------------------------------------------------- //
// conversations
// --------------------------------------------------------------------------- //

export function useConversations({ limit = 50, archived = false } = {}) {
  return useQuery({
    queryKey: queryKeys.conversations({ limit, archived }),
    queryFn: () => conversationsApi.list({ limit, offset: 0, status: archived ? "archived" : "active" }),
    staleTime: STALE.list,
  });
}

/** `GET /api/conversations/{id}/messages` -> `{items, conversation, count}`. */
/** The thread's own settings (model, temperature, retrieval_overrides, pinned). */
export function useConversation(id) {
  return useQuery({
    queryKey: queryKeys.conversation(id),
    queryFn: () => conversationsApi.get(id),
    enabled: Boolean(id),
    staleTime: STALE.list,
  });
}

export function useConversationMessages(id) {
  return useQuery({
    queryKey: queryKeys.messages(id),
    queryFn: () => conversationsApi.messages(id, {}),
    enabled: Boolean(id),
    staleTime: STALE.messages,
  });
}

export function useCreateConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (payload) => conversationsApi.create(payload ?? {}),
    onSuccess: () => client.invalidateQueries({ queryKey: ["conversations"] }),
  });
}

export function usePatchConversation(id) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch) => conversationsApi.update(id, patch),
    onSuccess: (data) => {
      client.setQueryData(queryKeys.conversation(id), data);
      client.invalidateQueries({ queryKey: ["conversations"] });
    },
    onError: (error) => toastError(`Could not update the thread: ${errorMessage(error)}`),
  });
}

export function useDeleteConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id) => conversationsApi.remove(id),
    onSuccess: (_data, id) => {
      client.removeQueries({ queryKey: queryKeys.messages(id) });
      client.invalidateQueries({ queryKey: ["conversations"] });
      toastSuccess("Conversation deleted");
    },
    onError: (error) => toastError(`Delete failed: ${errorMessage(error)}`),
  });
}

/** Delete the messages but keep the thread and its settings. */
export function useClearConversation(id) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => conversationsApi.clear(id),
    onSuccess: () => {
      client.setQueryData(queryKeys.messages(id), { items: [], conversation: null, count: 0 });
      client.invalidateQueries({ queryKey: ["conversations"] });
      toastSuccess("Thread cleared");
    },
    onError: (error) => toastError(`Could not clear the thread: ${errorMessage(error)}`),
  });
}

/** Ask the model for a better title (one is derived automatically on first reply). */
export function useRegenerateTitle(id) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => conversationsApi.rename(id),
    onSuccess: (data) => {
      client.setQueryData(queryKeys.conversation(id), (previous) => ({ ...(previous ?? {}), ...data }));
      client.invalidateQueries({ queryKey: ["conversations"] });
    },
    onError: (error) => toastError(`Could not retitle: ${errorMessage(error)}`),
  });
}

/** F-UX-08: rate one answer. Optimistic value comes back via the messages refetch. */
export function useMessageFeedback(conversationId) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, rating, note }) => conversationsApi.feedback(conversationId, messageId, { rating, note }),
    onSuccess: (data, { messageId }) => {
      client.setQueryData(queryKeys.messages(conversationId), (previous) => {
        if (!previous?.items) return previous;
        return {
          ...previous,
          items: previous.items.map((item) => (item.id === messageId ? { ...item, ...data } : item)),
        };
      });
      if (data?.feedback) toastSuccess("Thanks - feedback saved");
    },
    onError: (error) => toastError(`Could not save feedback: ${errorMessage(error)}`),
  });
}

/** F-UX-09: suggested follow-ups for the latest persisted answer (never for a scratch/pending id). */
export function useMessageSuggestions(conversationId, messageId, { enabled = true } = {}) {
  const persisted = Boolean(conversationId && messageId && /^[0-9a-f-]{36}$/i.test(String(messageId)));
  return useQuery({
    queryKey: queryKeys.messageSuggestions(conversationId, messageId),
    queryFn: () => conversationsApi.suggestions(conversationId, messageId),
    enabled: enabled && persisted,
    staleTime: 5 * 60_000,
    retry: false,
  });
}
