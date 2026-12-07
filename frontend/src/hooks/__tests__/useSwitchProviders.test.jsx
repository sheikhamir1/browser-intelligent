/**
 * The provider switch must reconcile the browser's engine pin (F-UX-16 follow-up).
 *
 * Reported live: "Apply to this process" changed the backend default to
 * NVIDIA/minimax, but the chat bar kept reading "Gemini 3.5 flash" and every
 * request went out with `provider: gemini` - the pin from localStorage still
 * overrode the new default, and the request's engine and the bar's label
 * disagreed. This test pins what a switch now guarantees: the model catalog the
 * bar renders is invalidated (both probe variants), and the pin is dropped with
 * the retrieval knobs left alone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";

import { createTestQueryClient, queryKeys } from "@/lib/queryClient.js";
import { useSwitchProviders, useConfig, useModelCatalog } from "@/hooks/queries.js";
import * as api from "@/lib/api.js";
import { useSettings } from "@/store/settingsStore.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    providersApi: { ...actual.providersApi, set: vi.fn(), models: vi.fn(), get: vi.fn() },
  };
});

const wrapperFor = (client) => {
  const Wrapper = ({ children }) =>
    createElement(QueryClientProvider, { client }, createElement(LiveQueries), children);
  return Wrapper;
};

/**
 * Mount the same three queries the composer and Settings read, so they are
 * *active* observers: react-query only records `isInvalidated` for queries that
 * have one, and these are the exact keys whose staleness produced the bug.
 */
function LiveQueries() {
  useConfig();
  useModelCatalog();
  useModelCatalog({ probe: true });
  return null;
}

/** Invalidate on both probe variants: the composer reads probe=true. */
function seedCatalogs(client) {
  client.setQueryData(queryKeys.modelCatalog(false), { chat: { provider: "gemini" } });
  client.setQueryData(queryKeys.modelCatalog(true), { chat: { provider: "gemini" } });
  client.setQueryData(queryKeys.config, { llm: { provider: "gemini" } });
}

const clientFor = () => createTestQueryClient();

describe("useSwitchProviders", () => {
  beforeEach(() => {
    vi.mocked(api.providersApi.set).mockResolvedValue({
      chat: { provider: "nvidia", model: "minimaxai/minimax-m3.1-flash" },
      embedding: { provider: "ollama" },
      warnings: [],
    });
    useSettings.setState({ overrides: { provider: "gemini", model: "gemini-3.5-flash-lite", top_k: 9 } });
  });

  it("invalidates the model catalog the chat bar renders (both probe variants)", async () => {
    const client = clientFor();
    seedCatalogs(client);
    const { result } = renderHook(() => useSwitchProviders(), { wrapper: wrapperFor(client) });

    await result.current.mutateAsync({ patch: { llm_provider: "nvidia" } });

    for (const key of [queryKeys.modelCatalog(false), queryKeys.modelCatalog(true), queryKeys.config]) {
      await waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
    }
  });

  it("drops the engine pin but keeps the retrieval overrides", async () => {
    const client = clientFor();
    seedCatalogs(client);
    const { result } = renderHook(() => useSwitchProviders(), { wrapper: wrapperFor(client) });

    await result.current.mutateAsync({ patch: { llm_provider: "nvidia" } });

    await waitFor(() => expect(useSettings.getState().overrides).toEqual({ top_k: 9 }));
  });

  it("does nothing to the pin when there is none", async () => {
    useSettings.setState({ overrides: { temperature: 0.4 } });
    const client = clientFor();
    seedCatalogs(client);
    const { result } = renderHook(() => useSwitchProviders(), { wrapper: wrapperFor(client) });

    await result.current.mutateAsync({ patch: { llm_provider: "nvidia" } });

    expect(useSettings.getState().overrides).toEqual({ temperature: 0.4 });
  });
});