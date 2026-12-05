/**
 * ModelPicker state tests (U-UX-03).
 *
 * The catalog query probes Ollama live, so it is the slowest on the Settings
 * screen: while it loads the card must show skeleton rows (not empty sections
 * that look like "no models"), and a failed load must offer a retry.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import { ModelPicker } from "@/components/settings/ModelPicker.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

const { catalog } = vi.hoisted(() => ({
  catalog: { data: undefined, isLoading: false, isError: false, error: null, isFetching: false, refetch: vi.fn() },
}));

vi.mock("@/hooks/queries.js", async () => {
  const actual = await vi.importActual("@/hooks/queries.js");
  return { ...actual, useModelCatalog: () => catalog };
});

beforeEach(() => {
  catalog.data = undefined;
  catalog.isLoading = false;
  catalog.isError = false;
  catalog.error = null;
  catalog.isFetching = false;
  catalog.refetch = vi.fn();
});

describe("<ModelPicker /> states", () => {
  it("shows skeleton rows while the catalog loads", () => {
    catalog.isLoading = true;
    const { container } = renderWithProviders(<ModelPicker />);
    expect(container.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    expect(screen.queryByText("Chat model")).not.toBeInTheDocument();
  });

  it("shows an error state with retry when the catalog fails", async () => {
    catalog.isError = true;
    catalog.error = new Error("backend unreachable");
    renderWithProviders(<ModelPicker />);
    expect(await screen.findByText(/Could not load models/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(catalog.refetch).toHaveBeenCalled();
  });

  it("renders the picker (with the Supported models link) when loaded", async () => {
    catalog.data = {
      chat: { current: "llama3.2:1b", options: [{ id: "llama3.2:1b" }] },
      embedding: { current: "bge-m3", column_width: 1024, options: [{ id: "bge-m3", width: 1024 }] },
      reranker: { current: "", options: [] },
    };
    renderWithProviders(<ModelPicker />);
    expect(await screen.findByText("Chat model")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Supported models/ })).toBeInTheDocument();
  });
});
