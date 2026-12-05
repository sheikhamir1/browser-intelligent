/**
 * Drawer store contract.
 *
 * `openAtChunk` is how a citation, a search hit or a job row says "show me this
 * chunk". The drawer used to ignore it and reset to page 1, which is why clicking
 * chunk 31 of a 74-chunk document landed you at chunk 1 with no indication of
 * what you had asked for. These tests pin the arithmetic and the intent, because
 * an off-by-one page here is invisible in review and obvious to a user.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { CHUNK_PAGE_SIZE, useDrawerStore } from "@/store/uiStore.js";

const reset = () => useDrawerStore.getState().close();

describe("useDrawerStore", () => {
  beforeEach(reset);

  it("opens the page that contains the requested chunk", () => {
    // Chunk 31 (1-based) is index 30; with a page size of 20 that is page 2,
    // whose offset is 20. This is the exact case from the bug report.
    useDrawerStore.getState().openAtChunk("doc-1", 30);
    const { documentId, chunkOffset, focusChunk } = useDrawerStore.getState();
    expect(documentId).toBe("doc-1");
    expect(chunkOffset).toBe(20);
    expect(focusChunk).toBe(30);
  });

  it("keeps the first page at offset 0 for early chunks", () => {
    useDrawerStore.getState().openAtChunk("doc-1", 3);
    expect(useDrawerStore.getState().chunkOffset).toBe(0);
    expect(useDrawerStore.getState().focusChunk).toBe(3);
  });

  it("lands exactly on a page boundary without skipping a page", () => {
    // Index 20 is the first chunk of page 2, so the offset must be 20, not 40.
    useDrawerStore.getState().openAtChunk("doc-1", CHUNK_PAGE_SIZE);
    expect(useDrawerStore.getState().chunkOffset).toBe(CHUNK_PAGE_SIZE);
  });

  it("treats a missing or malformed index as chunk 0 instead of NaN", () => {
    useDrawerStore.getState().openAtChunk("doc-1", undefined);
    expect(useDrawerStore.getState().chunkOffset).toBe(0);
    expect(useDrawerStore.getState().focusChunk).toBe(0);

    useDrawerStore.getState().openAtChunk("doc-1", "not-a-number");
    expect(useDrawerStore.getState().chunkOffset).toBe(0);
  });

  it("clamps a negative index rather than producing a negative offset", () => {
    useDrawerStore.getState().openAtChunk("doc-1", -5);
    expect(useDrawerStore.getState().chunkOffset).toBe(0);
    expect(useDrawerStore.getState().focusChunk).toBe(0);
  });

  it("clears the focus intent when the drawer reports it has scrolled there", () => {
    useDrawerStore.getState().openAtChunk("doc-1", 30);
    expect(useDrawerStore.getState().focusChunk).toBe(30);
    useDrawerStore.getState().clearFocusChunk();
    expect(useDrawerStore.getState().focusChunk).toBeNull();
  });

  it("does not carry a stale focus into a plain document open", () => {
    useDrawerStore.getState().openAtChunk("doc-1", 30);
    // A Library row click is "open this document", not "jump to a chunk".
    useDrawerStore.getState().openDocument("doc-2");
    expect(useDrawerStore.getState().focusChunk).toBeNull();
    expect(useDrawerStore.getState().chunkOffset).toBe(0);
  });

  it("resets paging and focus on close", () => {
    useDrawerStore.getState().openAtChunk("doc-1", 30);
    useDrawerStore.getState().close();
    const state = useDrawerStore.getState();
    expect(state.documentId).toBeNull();
    expect(state.chunkOffset).toBe(0);
    expect(state.focusChunk).toBeNull();
  });
});
