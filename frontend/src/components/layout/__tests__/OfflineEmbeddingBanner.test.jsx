/**
 * Offline-embeddings banner tests (U-UX-02).
 *
 * The banner must appear exactly when the embedding arm is the lexical
 * fallback, and never for a real provider - a warning that cries wolf on
 * healthy setups gets dismissed and ignored.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { OfflineEmbeddingBanner, isOfflineEmbeddings } from "@/components/layout/OfflineEmbeddingBanner.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

const { config } = vi.hoisted(() => ({ config: { data: undefined } }));

vi.mock("@/hooks/queries.js", async () => {
  const actual = await vi.importActual("@/hooks/queries.js");
  return { ...actual, useConfig: () => ({ data: config.data }) };
});

beforeEach(() => {
  config.data = undefined;
});

describe("isOfflineEmbeddings", () => {
  it("detects the local hashed fallback by provider or vector space", () => {
    expect(isOfflineEmbeddings({ providers: { embedding: { provider: "local" } } })).toBe(true);
    expect(isOfflineEmbeddings({ providers: { vector_space: "local:hashed-1024d" } })).toBe(true);
    expect(isOfflineEmbeddings({ providers: { embedding: { provider: "ollama" }, vector_space: "ollama:bge-m3@1024d" } })).toBe(false);
    expect(isOfflineEmbeddings(undefined)).toBe(false);
  });
});

describe("<OfflineEmbeddingBanner />", () => {
  it("warns persistently when embeddings are offline/lexical", async () => {
    config.data = { providers: { embedding: { provider: "local" }, vector_space: "local:hashed-1024d" } };
    renderWithProviders(<OfflineEmbeddingBanner />);

    expect(await screen.findByText(/Offline embeddings active/)).toBeInTheDocument();
    expect(screen.getByText(/retrieval is keyword-based/)).toBeInTheDocument();
  });

  it("stays hidden for a real embedding provider", () => {
    config.data = { providers: { embedding: { provider: "ollama" }, vector_space: "ollama:bge-m3@1024d" } };
    renderWithProviders(<OfflineEmbeddingBanner />);
    expect(screen.queryByText(/Offline embeddings active/)).not.toBeInTheDocument();
  });

  it("can be dismissed for the session", async () => {
    const user = userEvent.setup();
    config.data = { providers: { embedding: { provider: "local" } } };
    renderWithProviders(<OfflineEmbeddingBanner />);

    await user.click(await screen.findByRole("button", { name: /Dismiss offline embeddings warning/ }));

    expect(screen.queryByText(/Offline embeddings active/)).not.toBeInTheDocument();
  });
});
