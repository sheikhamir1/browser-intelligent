/**
 * react-query wiring: one QueryClient plus one place for cache keys.
 *
 * Key discipline matters here because several views share the same resources
 * (the sidebar list, the library table, the document drawer). Centralising the
 * key builders means invalidating "the document list" invalidates it everywhere
 * and no view goes stale quietly.
 */
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "@/lib/api.js";

/** Stale times, tuned per data volatility. */
export const STALE = {
  /** Server liveness - cheap and worth refreshing often. */
  health: 20_000,
  /** Config only changes on a backend restart. */
  config: 5 * 60_000,
  /** Lists that a background job can mutate. */
  list: 15_000,
  /** A thread's messages are only mutated by us. */
  messages: 60_000,
};

export const queryKeys = {
  health: ["health"],
  /** The model catalog (options + current choice + embedding widths). */
  modelCatalog: (probe = false) => ["model-catalog", { probe }],
  config: ["config"],
  /** Provider arms + availability; `probe` is part of the key because it changes cost. */
  providers: (probe = false) => ["providers", { probe }],
  stats: ["stats"],
  documentSummary: ["documents", "summary"],
  documents: (params) => ["documents", "list", params ?? {}],
  document: (id) => ["documents", "detail", id],
  documentPreview: (id, params) => ["documents", "preview", id, params ?? {}],
  jobs: (params) => ["ingest", "jobs", params ?? {}],
  job: (id) => ["ingest", "job", id],
  /** F-UX-03 collections + F-UX-04 saved views. */
  collections: ["collections"],
  savedViews: ["saved-views"],
  /** F-UX-09 suggested follow-ups for one persisted answer. */
  messageSuggestions: (conversationId, messageId) => ["conversations", "suggestions", conversationId, messageId],
  /** F-UX-15 unified activity timeline (per kind filter). */
  activity: (kind) => ["activity", kind ?? "all"],
  /** F-SAFE-02 do-not-save rules + F-SAFE-05 env findings. */
  neverSave: ["never-save"],
  envCheck: ["security", "env-check"],
  /** F-USR-06 sample dataset status. */
  sample: ["sample"],
  /** F-DEV-07 webhook subscriptions. */
  webhooks: ["webhooks"],
  conversations: (params) => ["conversations", "list", params ?? {}],
  conversation: (id) => ["conversations", "detail", id],
  messages: (id) => ["conversations", "messages", id],
  search: (payload) => ["search", payload ?? {}],
  chatPreview: (payload) => ["chat", "preview", payload ?? {}],
  /** The Docs dock's file list. */
  docs: () => ["docs"],
  /** One Markdown document's content, keyed by file name. */
  doc: (name) => ["docs", "detail", name],
};

/**
 * Retry policy: retry transient failures, never client mistakes.
 *
 * A 404/422/502-from-our-handler will not be fixed by hammering the server, and
 * during an embedding storm a retry would double the load, so only network errors
 * and 5xx get a second (and third) chance with exponential backoff.
 */
export function shouldRetry(failureCount, error) {
  if (error instanceof ApiError) {
    if (error.isNetworkError) return failureCount < 1; // connect refused -> one retry is plenty
    if (error.status === 429) return failureCount < 2;
    if (error.status >= 500) return failureCount < 2;
    return false;
  }
  return failureCount < 1;
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: STALE.list,
      gcTime: 30 * 60_000,
      refetchOnWindowFocus: true,
      retry: shouldRetry,
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
    },
    mutations: {
      retry: false,
    },
  },
});

/** Escape hatch for tests: a client with no retries and no background refetch. */
export function createTestQueryClient(overrides = {}) {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false, ...overrides.queries },
      mutations: { retry: false, ...overrides.mutations },
    },
  });
}
