/**
 * StatusPage tests (U-OPS-01/02 + F-UX-15): health rows + the unified
 * activity timeline render when the backend answers; a failed probe shows
 * the shared error state with retry.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

import StatusPage from "@/pages/StatusPage.jsx";
import { renderWithProviders } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    healthApi: { ...actual.healthApi, check: vi.fn(), config: vi.fn() },
    documentsApi: { ...actual.documentsApi, summary: vi.fn() },
    activityApi: { list: vi.fn() },
  };
});

beforeEach(() => {
  vi.mocked(api.healthApi.config).mockResolvedValue({
    providers: { vector_space: "ollama:bge-m3@1024d", embedding: { provider: "ollama", model: "bge-m3" } },
    retrieval: { rerank_enabled: true },
  });
  vi.mocked(api.documentsApi.summary).mockResolvedValue({
    documents: 20,
    chunks: 179,
    chunks_embedded: 179,
    trashed: 1,
    jobs_failed: 0,
  });
  vi.mocked(api.activityApi.list).mockResolvedValue({
    items: [
      {
        id: "audit:a1",
        kind: "action",
        at: new Date().toISOString(),
        title: "document.soft_delete",
        detail: "document.soft_delete",
      },
      {
        id: "save:d1",
        kind: "save",
        at: new Date().toISOString(),
        title: "Saved “Example post”",
        detail: "12 chunks · 3400 words",
      },
    ],
    count: 2,
  });
});

describe("StatusPage", () => {
  it("renders health checks, vector space, and the unified activity feed", async () => {
    vi.mocked(api.healthApi.check).mockResolvedValue({
      status: "ok",
      version: "2.0.0",
      checks: {
        database: { ok: true, pgvector: "0.8.6", documents: 20, chunks: 179, embedded_chunks: 179 },
        embeddings: { ok: true, provider: "ollama", model: "bge-m3", dimension: 1024, latency_ms: 22 },
        llm: { ok: true, model: "llama3.2:1b", detail: "reply=OK" },
      },
    });
    renderWithProviders(<StatusPage />, { route: "/status" });

    expect(await screen.findByText("Database")).toBeInTheDocument();
    expect(screen.getByText(/pgvector 0.8.6/)).toBeInTheDocument();
    expect(screen.getByText(/ollama:bge-m3@1024d/)).toBeInTheDocument();
    expect(await screen.findByText("Moved to Trash")).toBeInTheDocument();
    expect(screen.getByText(/Saved “Example post”/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Saves/ })).toBeInTheDocument();
  });

  it("shows an error state with retry when the backend is unreachable", async () => {
    vi.mocked(api.healthApi.check).mockRejectedValue(new Error("Cannot reach the API"));
    renderWithProviders(<StatusPage />, { route: "/status" });

    expect(await screen.findByText(/Could not reach the backend/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Try again/i })).toBeInTheDocument();
  });
});
