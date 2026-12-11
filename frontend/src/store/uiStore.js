/**
 * Ephemeral UI store (zustand, no persistence).
 *
 * Cross-component view state that is meaningless after a reload: which document
 * is open in the preview drawer, what the library table is filtered by, which
 * documents are selected for a bulk action, and the ingest dialog's open flag.
 *
 * Route-ish state (which conversation is open) deliberately lives in the URL,
 * not here, so links stay shareable and the back button works.
 */
import { create } from "zustand";

export const useLibraryStore = create((set, get) => ({
  /** Server-side search text (debounced by the page before it lands here). */
  query: "",
  status: "",
  sort: "newest",
  /** Array of exact tag names, ANDed by the backend's JSONB containment filter. */
  tags: [],
  /** F-UX-10: starred-only filter. F-UX-03: collection filter ("", "unfiled", or a UUID). */
  starredOnly: false,
  collectionId: "",
  limit: 25,
  offset: 0,
  selected: [],

  setQuery: (query) => set({ query: query.trim(), offset: 0 }),
  setStatus: (status) => set({ status, offset: 0 }),
  setSort: (sort) => set({ sort, offset: 0 }),
  setTags: (tags) => set({ tags: Array.from(new Set(tags.filter(Boolean))), offset: 0 }),
  setStarredOnly: (starredOnly) => set({ starredOnly: Boolean(starredOnly), offset: 0 }),
  setCollectionId: (collectionId) => set({ collectionId: collectionId || "", offset: 0 }),
  /** Apply a saved view's params (F-UX-04) - only known filter keys are honoured. */
  applyViewParams: (params = {}) =>
    set({
      query: String(params.q ?? params.query ?? ""),
      status: String(params.status ?? ""),
      sort: String(params.sort ?? "newest"),
      tags: Array.isArray(params.tags) ? params.tags.map(String) : [],
      starredOnly: Boolean(params.starred ?? params.starredOnly),
      collectionId: String(params.collection_id ?? params.collectionId ?? (params.unfiled ? "unfiled" : "")),
      offset: 0,
    }),
  /** The current filter set as a savable view (F-UX-04), without paging. */
  viewParams: () => {
    const { query, status, sort, tags, starredOnly, collectionId } = get();
    return {
      q: query || undefined,
      status: status || undefined,
      sort,
      tags: tags.length ? [...tags] : undefined,
      starred: starredOnly || undefined,
      collection_id: collectionId && collectionId !== "unfiled" ? collectionId : undefined,
      unfiled: collectionId === "unfiled" || undefined,
    };
  },
  toggleTag: (tag) => {
    const current = get().tags;
    set({ tags: current.includes(tag) ? current.filter((t) => t !== tag) : [...current, tag], offset: 0 });
  },
  setPaging: (limit, offset) => set({ limit, offset: Math.max(0, offset) }),
  resetFilters: () =>
    set({ query: "", status: "", sort: "newest", tags: [], starredOnly: false, collectionId: "", offset: 0 }),

  toggleSelected: (id) => {
    const selected = get().selected;
    set({ selected: selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id] });
  },
  selectMany: (ids) => set({ selected: Array.from(new Set([...get().selected, ...ids])) }),
  clearSelected: () => set({ selected: [] }),

  /** The query object react-query keys on - one place, so keys stay stable. */
  queryParams: () => {
    const { query, status, sort, tags, starredOnly, collectionId, limit, offset } = get();
    // "trash" is a Library view, not an ingestion status: it maps to the
    // backend's soft-delete flag (deleted=true) with no status filter.
    const trashed = status === "trash";
    return {
      limit,
      offset,
      q: query || undefined,
      status: trashed ? undefined : status || undefined,
      deleted: trashed || undefined,
      sort,
      tags: tags.length ? tags : undefined,
      starred: starredOnly || undefined,
      collection_id: collectionId && collectionId !== "unfiled" ? collectionId : undefined,
      unfiled: collectionId === "unfiled" || undefined,
    };
  },
}));

export const CHUNK_PAGE_SIZE = 20;

export const useDrawerStore = create((set) => ({
  /** Document id currently previewed, plus where in its chunk list we are. */
  documentId: null,
  chunkOffset: 0,
  /**
   * Chunk the caller asked to land on, or null for "just open the document".
   *
   * This is separate from `chunkOffset` on purpose. The offset is a *page*
   * (a multiple of CHUNK_PAGE_SIZE) and the drawer owns it afterwards - paging
   * changes it. `focusChunk` is the caller's intent, held until the drawer has
   * actually shown that chunk, so the target survives the drawer's own
   * paging/reset effects and can be highlighted and scrolled to.
   */
  focusChunk: null,
  /** One-shot intent from a caller, e.g. {openTagEditor: true}; cleared on open. */
  pending: null,
  openDocument: (id, chunkOffset = 0, pending = null) =>
    set({ documentId: id, chunkOffset, focusChunk: null, pending }),
  /**
   * Open a document scrolled to the page containing `chunkIndex` - used when a
   * citation is clicked, where the natural unit is "chunk 47", not "offset 40".
   */
  openAtChunk: (id, chunkIndex) => {
    const index = Math.max(0, Math.floor(Number(chunkIndex) || 0));
    return set({
      documentId: id,
      chunkOffset: Math.floor(index / CHUNK_PAGE_SIZE) * CHUNK_PAGE_SIZE,
      focusChunk: index,
    });
  },
  setChunkOffset: (chunkOffset) => set({ chunkOffset }),
  /** Called by the drawer once it has scrolled to the focused chunk. */
  clearFocusChunk: () => set({ focusChunk: null }),
  close: () => set({ documentId: null, chunkOffset: 0, focusChunk: null, pending: null }),
  clearPending: () => set({ pending: null }),
}));

/**
 * "Ask these documents" scope, shared between the Library (where you pick) and
 * Chat (where it is consumed). Kept out of the URL because a 40-document scope
 * makes an unreadable link, and out of the settings store because it is not a
 * preference - it is the state of a question in progress.
 *
 * Collection scope is the same idea one level up: instead of naming documents,
 * name the collections they are filed into ("ask only my RAG-notes"). It is
 * independent of the document scope (the backend intersects the two), and chunk
 * scope still outranks both, because picking exact passages is the most
 * specific thing a user can do.
 */
export const useScopeStore = create((set, get) => ({
  /** Document-level scope: the Library's "Ask these documents". */
  ids: [],
  titles: {},
  /** Collection-level scope: collection_ids sent to retrieval. */
  collectionIds: [],
  collectionNames: {}, // collection_id -> name (for the chips/summary)
  /**
   * Chunk-level scope: passages picked in the retrieval lab. When non-empty this
   * is the *whole* context handed to the model (the backend fetches exactly these
   * chunks and skips ranking). Mutually exclusive with the document scope, so a
   * thread is never ambiguous about what it is scoped to.
   */
  chunkIds: [],
  chunkLabels: {}, // chunk_id -> { title, chunkIndex }
  setScope: (ids, titles = {}) =>
    set({
      ids: Array.from(new Set(ids)),
      titles: { ...get().titles, ...titles },
      chunkIds: [],
      chunkLabels: {},
    }),
  toggle: (id, title) => {
    const has = get().ids.includes(id); // toggling keeps multi-select cheap to use
    set({
      ids: has ? get().ids.filter((value) => value !== id) : [...get().ids, id],
      titles: { ...get().titles, [id]: title },
      chunkIds: [],
      chunkLabels: {},
    });
  },
  /** Toggle one collection in/out of the retrieval scope. */
  toggleCollection: (id, name) => {
    const has = get().collectionIds.includes(id);
    set({
      collectionIds: has
        ? get().collectionIds.filter((value) => value !== id)
        : [...get().collectionIds, id],
      collectionNames: { ...get().collectionNames, [id]: name ?? id },
      chunkIds: [],
      chunkLabels: {},
    });
  },
  /** Replace the whole collection scope (select all / clear all). */
  setCollectionScope: (ids, names = {}) =>
    set({
      collectionIds: Array.from(new Set(ids)),
      collectionNames: { ...get().collectionNames, ...names },
      chunkIds: [],
      chunkLabels: {},
    }),
  /** Replace the chunk scope; `chunks` is `[{ id, title, chunkIndex }]`. */
  setChunkScope: (chunks) =>
    set({
      ids: [],
      titles: {},
      collectionIds: [],
      collectionNames: {},
      chunkIds: Array.from(new Set(chunks.map((chunk) => chunk.id))),
      chunkLabels: Object.fromEntries(
        chunks.map((chunk) => [chunk.id, { title: chunk.title, chunkIndex: chunk.chunkIndex }]),
      ),
    }),
  toggleChunk: (chunk) => {
    const has = get().chunkIds.includes(chunk.id);
    set({
      ids: [],
      titles: {},
      collectionIds: [],
      collectionNames: {},
      chunkIds: has
        ? get().chunkIds.filter((value) => value !== chunk.id)
        : [...get().chunkIds, chunk.id],
      chunkLabels: {
        ...get().chunkLabels,
        [chunk.id]: { title: chunk.title, chunkIndex: chunk.chunkIndex },
      },
    });
  },
  clearChunks: () => set({ chunkIds: [], chunkLabels: {} }),
  clearCollections: () => set({ collectionIds: [], collectionNames: {} }),
  clear: () =>
    set({
      ids: [],
      titles: {},
      collectionIds: [],
      collectionNames: {},
      chunkIds: [],
      chunkLabels: {},
    }),
}));

export const useIngestStore = create((set) => ({
  open: false,
  /** Pre-filled values, e.g. the URL the user typed into the empty-state CTA. */
  seed: {},
  openDialog: (seed = {}) => set({ open: true, seed }),
  closeDialog: () => set({ open: false, seed: {} }),
}));

/**
 * Mobile drawer state for the sidebar (the desktop sidebar is a resizable
 * panel owned by the app shell, so its width and collapsed state live in the
 * panel's persisted layout, not here).
 */
export const useSidebarStore = create((set) => ({
  mobileOpen: false,
  setMobileOpen: (mobileOpen) => set({ mobileOpen }),
}));

/**
 * Command-palette visibility (F-UX-02). The palette itself lives in the app
 * shell, but the top bar's Search button has to open it too, so the open flag is
 * shared state rather than component-local useState.
 */
export const useCommandPaletteStore = create((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
  toggle: () => set((state) => ({ open: !state.open })),
}));

/** localStorage flag: the first-run guide has been completed or skipped. */
export const ONBOARDING_DISMISSED_KEY = "browser-intelligence:onboarding-dismissed";

/**
 * First-run onboarding visibility (U-UX-01). The wizard auto-opens once for an
 * empty library; the Home hero can reopen it any time. Dismissal is persisted
 * separately (ONBOARDING_DISMISSED_KEY) so a manual reopen still works after.
 */
export const useOnboardingStore = create((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
  openWizard: () => set({ open: true }),
}));
