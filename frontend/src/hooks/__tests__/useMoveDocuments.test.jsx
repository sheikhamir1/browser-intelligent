/**
 * The bulk move's two scopes (F-COLL-01): `ids` for a checkbox selection,
 * `all` for "everything", so moving the whole corpus never requires ticking
 * rows first. Both invalidate the corpus and the collection list they changed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";

import { useMoveDocuments } from "@/hooks/queries.js";
import { createTestQueryClient, queryKeys } from "@/lib/queryClient.js";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    documentsApi: { ...actual.documentsApi, moveMany: vi.fn() },
  };
});

const wrapperFor = (client) => {
  const Wrapper = ({ children }) => createElement(QueryClientProvider, { client }, children);
  return Wrapper;
};

beforeEach(() => {
  vi.mocked(api.documentsApi.moveMany).mockResolvedValue({ moved: 2, collection_id: "c-alpha", name: "Alpha" });
});

describe("useMoveDocuments", () => {
  it("moves the selection when ids are given", async () => {
    const client = createTestQueryClient({ gcTime: 600_000 });
    const { result } = renderHook(() => useMoveDocuments(), { wrapper: wrapperFor(client) });

    await result.current.mutateAsync({ ids: ["d1", "d2"], collection_id: "c-alpha" });

    expect(api.documentsApi.moveMany).toHaveBeenCalledWith({ ids: ["d1", "d2"], collection_id: "c-alpha" });
  });

  it("moves the whole corpus with all=true", async () => {
    const client = createTestQueryClient({ gcTime: 600_000 });
    const { result } = renderHook(() => useMoveDocuments(), { wrapper: wrapperFor(client) });

    await result.current.mutateAsync({ all: true, collection_id: "c-alpha" });

    expect(api.documentsApi.moveMany).toHaveBeenCalledWith({ all: true, collection_id: "c-alpha" });
  });

  it("invalidates the collection list it changed", async () => {
    const client = createTestQueryClient({ gcTime: 600_000 });
    // The Library always has the collections query mounted; seed it so there
    // is a cache entry for the invalidation to mark (invalidateQueries only
    // touches queries that exist in the cache).
    client.setQueryData(queryKeys.collections, { items: [] });
    const { result } = renderHook(() => useMoveDocuments(), { wrapper: wrapperFor(client) });

    await result.current.mutateAsync({ all: true, collection_id: "c-alpha" });

    await waitFor(() => expect(client.getQueryState(queryKeys.collections)?.isInvalidated).toBe(true));
  });
});