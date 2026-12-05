/**
 * Search (retrieval lab) tests.
 *
 * The behaviour pinned here is the deliberate trigger model: typing in the
 * query box must never spend an embedding + search round trip. Only an
 * explicit Search click (or Enter) submits, and the payload sent carries the
 * Re-rank switch as an explicit boolean (defaulting on from the backend
 * setting) so flipping it off cannot silently fall back to the backend default.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import SearchPage from "@/pages/SearchPage.jsx";
import { useScopeStore } from "@/store/uiStore.js";
import { renderWithProviders, makeDocument } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    searchApi: { hybrid: vi.fn() },
    documentsApi: { list: vi.fn() },
    healthApi: { config: vi.fn(), health: vi.fn() },
  };
});

const searchResponse = (query) => ({
  hits: [
    {
      chunk_id: "chunk-1",
      document_id: "doc-1",
      title: "Immune system - Wikipedia",
      chunk_index: 0,
      heading_path: "Immune system",
      snippet: "The immune system protects the body.",
      rank: 1,
      matched_by: ["vector"],
      similarity: 0.81,
      keyword_score: 0.2,
      fused_score: 0.016,
      rerank_score: null,
      url: "https://example.com/immune",
    },
  ],
  count: 1,
  strategy: "hybrid",
  query,
  effective_query: query,
  notes: [],
  timing_ms: { total_ms: 12 },
});

function mockApis() {
  vi.mocked(api.healthApi.config).mockResolvedValue({
    retrieval: { top_k: 6, rerank_enabled: true, min_similarity: 0.2 },
  });
  vi.mocked(api.documentsApi.list).mockResolvedValue({
    items: [makeDocument()],
    total: 1,
    limit: 25,
    offset: 0,
    counts: {},
  });
  vi.mocked(api.searchApi.hybrid).mockImplementation(async (payload) => searchResponse(payload.query));
}

describe("SearchPage", () => {
  beforeEach(() => {
    useScopeStore.getState().clear();
    localStorage.clear();
    vi.mocked(api.searchApi.hybrid).mockClear();
    vi.mocked(api.documentsApi.list).mockClear();
    vi.mocked(api.healthApi.config).mockClear();
    mockApis();
  });

  it("does not search while typing; only the Search button submits", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SearchPage />, { route: "/search" });

    const input = await screen.findByLabelText("Query");
    await user.type(input, "immune system");

    expect(api.searchApi.hybrid).not.toHaveBeenCalled();
    expect(screen.getByText("No search yet")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => expect(api.searchApi.hybrid).toHaveBeenCalledTimes(1));
    expect(api.searchApi.hybrid).toHaveBeenCalledWith(
      expect.objectContaining({ query: "immune system", rerank: true }),
    );
    expect(await screen.findByText("Immune system - Wikipedia")).toBeInTheDocument();

    // Further typing edits the pending query only; results stay put until submitted again.
    await user.type(input, " details");
    expect(api.searchApi.hybrid).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(api.searchApi.hybrid).toHaveBeenCalledTimes(2));
    expect(api.searchApi.hybrid).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: "immune system details" }),
    );
  });

  it("submits on Enter; turning Re-rank off sends rerank=false", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SearchPage />, { route: "/search" });

    const input = await screen.findByLabelText("Query");
    await user.type(input, "photosynthesis");
    // Re-rank defaults on (config rerank_enabled=true); flip it off explicitly.
    await user.click(screen.getByRole("switch", { name: "Re-rank" }));
    await user.type(input, "{Enter}");

    await waitFor(() => expect(api.searchApi.hybrid).toHaveBeenCalledTimes(1));
    expect(api.searchApi.hybrid).toHaveBeenCalledWith(
      expect.objectContaining({ query: "photosynthesis", rerank: false }),
    );
  });
});
