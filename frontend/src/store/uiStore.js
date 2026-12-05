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
  limit: 25,
  offset: 0,
  selected: [],

  setQuery: (query) => set({ query: query.trim(), offset: 0 }),
  setStatus: (status) => set({ status, offset: 0 }),
  setSort: (sort) => set({ sort, offset: 0 }),
  setTags: (tags) => set({ tags: Array.from(new Set(tags.filter(Boolean))), offset: 0 }),
  toggleTag: (tag) => {
    const current = get().tags;
    set({ tags: current.includes(tag) ? current.filter((t) => t !== tag) : [...current, tag], offset: 0 });
  },
  setPaging: (limit, offset) => set({ limit, offset: Math.max(0, offset) }),
  resetFilters: () => set({ query: "", status: "", sort: "newest", tags: [], offset: 0 }),

  toggleSelected: (id) => {
    const selected = get().selected;
    set({ selected: selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id] });
  },
  selectMany: (ids) => set({ selected: Array.from(new Set([...get().selected, ...ids])) }),
  clearSelected: () => set({ selected: [] }),

  /** The query object react-query keys on - one place, so keys stay stable. */
  queryParams: () => {
    const { query, status, sort, tags, limit, offset } = get();
    return { limit, offset, q: query || undefined, status: status || undefined, sort, tags: tags.length ? tags : undefined };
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
 */
export const useScopeStore = create((set, get) => ({
  ids: [],
  titles: {},
  setScope: (ids, titles = {}) => set({ ids: Array.from(new Set(ids)), titles: { ...get().titles, ...titles } }),
  toggle: (id, title) => {
    const has = get().ids.includes(id); // toggling keeps multi-select cheap to use
    set({
      ids: has ? get().ids.filter((value) => value !== id) : [...get().ids, id],
      titles: { ...get().titles, [id]: title },
    });
  },
  clear: () => set({ ids: [], titles: {} }),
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
