/**
 * The Add dialog files into the Library's SELECTED collection (F-COLL-01).
 *
 * Reported: dragging files or adding a URL while a collection was selected still
 * landed under "All documents". The dialog now carries the selection, shows it,
 * and lets the user opt back out to "All documents" explicitly.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { IngestDialog } from "@/components/documents/IngestDialog.jsx";
import { renderWithProviders } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";
import { useLibraryStore } from "@/store/uiStore.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    ingestApi: { ...actual.ingestApi, url: vi.fn(), text: vi.fn(), page: vi.fn(), files: vi.fn(), bulk: vi.fn(), job: vi.fn() },
    collectionsApi: { ...actual.collectionsApi, list: vi.fn(async () => ({ items: [{ id: "c-alpha", name: "Alpha" }] })) },
    healthApi: { ...actual.healthApi, config: vi.fn(async () => ({ llm: {}, limits: {}, features: {} })) },
  };
});

beforeEach(() => {
  useLibraryStore.setState({ collectionId: "c-alpha" });
  // Mock call history survives across tests in this file (restoreMocks does
  // not clear factory vi.fn() history), so each test must start clean for
  // mock.calls[0] to be ITS call.
  vi.mocked(api.ingestApi.url).mockClear();
  vi.mocked(api.ingestApi.text).mockClear();
  vi.mocked(api.ingestApi.url).mockResolvedValue({
    job_id: "j1",
    document_id: "d1",
    status: "queued",
    chunk_count: 2,
  });
});

async function submitUrl(user, url) {
  await user.type(screen.getByLabelText("Page URL"), url);
  await user.click(screen.getByRole("button", { name: /Save to knowledge base/i }));
}

describe("IngestDialog collection target", () => {
  it("defaults to the Library's selected collection and says so", async () => {
    renderWithProviders(<IngestDialog open onOpenChange={() => {}} />);

    expect((await screen.findByLabelText("Collection")).value).toBe("c-alpha");
    expect(screen.getByText(/filed in the selected collection/i)).toBeInTheDocument();
  });

  it("sends collection_id so the document is filed, not unfiled", async () => {
    const user = userEvent.setup();
    renderWithProviders(<IngestDialog open onOpenChange={() => {}} />);

    await submitUrl(user, "https://example.com/scoped");

    await waitFor(() =>
      expect(api.ingestApi.url).toHaveBeenCalledWith(
        expect.objectContaining({ url: "https://example.com/scoped", collection_id: "c-alpha" }),
      ),
    );
  });

  it("allows an explicit opt-out to All documents", async () => {
    const user = userEvent.setup();
    renderWithProviders(<IngestDialog open onOpenChange={() => {}} />);

    await user.selectOptions(await screen.findByLabelText("Collection"), "");
    expect(screen.getByText(/filed under All documents/i)).toBeInTheDocument();

    await submitUrl(user, "https://example.com/unfiled");

    await waitFor(() => expect(api.ingestApi.url).toHaveBeenCalled());
    expect(vi.mocked(api.ingestApi.url).mock.calls[0][0]).not.toHaveProperty("collection_id");
  });

  it("files pasted notes too, not just fetched pages", async () => {
    const user = userEvent.setup();
    vi.mocked(api.ingestApi.text).mockResolvedValue({ job_id: "j2", document_id: "d2", status: "queued" });
    renderWithProviders(<IngestDialog open onOpenChange={() => {}} />);

    await user.click(screen.getByRole("tab", { name: /Paste text/i }));
    await user.type(screen.getByLabelText("Note body"), "A note long enough to be filed in the selected collection.");
    await user.click(screen.getByRole("button", { name: /Save to knowledge base/i }));

    await waitFor(() =>
      expect(api.ingestApi.text).toHaveBeenCalledWith(
        expect.objectContaining({ collection_id: "c-alpha" }),
      ),
    );
  });
});