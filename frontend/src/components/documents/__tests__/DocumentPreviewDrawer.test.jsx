/**
 * Preview drawer tab keyboard behaviour (U-UX-04).
 *
 * The Chunks / Full text / Ingest details strip is an ARIA tablist: only the
 * active tab is in the Tab order (roving tabindex), and Left/Right/Home/End
 * move selection + focus. Pins that contract so a future restyle cannot
 * silently demote it back to three plain buttons.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DocumentPreviewDrawer } from "@/components/documents/DocumentPreviewDrawer.jsx";
import { renderWithProviders, makeDocument } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    documentsApi: {
      ...actual.documentsApi,
      get: vi.fn(),
      preview: vi.fn(),
      list: vi.fn(async () => ({ items: [], total: 0 })),
    },
  };
});

beforeEach(() => {
  const doc = makeDocument({ id: "doc-1", job: { id: "job-1", status: "completed", total_chunks: 1, embedded_chunks: 1, percent: 100 } });
  vi.mocked(api.documentsApi.get).mockResolvedValue(doc);
  vi.mocked(api.documentsApi.preview).mockResolvedValue({
    document: doc,
    chunks: [{ id: "c1", chunk_index: 0, heading_path: "Intro", block_type: "paragraph", token_estimate: 3, char_count: 16, has_embedding: true, content: "Hello chunk text" }],
    total: 1,
    limit: 20,
    offset: 0,
    extraction_stats: {},
  });
});

describe("DocumentPreviewDrawer tabs", () => {
  it("supports roving tabindex and arrow/Home/End navigation", async () => {
    const user = userEvent.setup();
    renderWithProviders(<DocumentPreviewDrawer documentId="doc-1" open onClose={() => {}} />);

    const chunks = await screen.findByRole("tab", { name: /Chunks/ });
    const fullText = screen.getByRole("tab", { name: /Full text/ });
    const stats = screen.getByRole("tab", { name: /Ingest details/ });

    expect(chunks).toHaveAttribute("aria-selected", "true");
    expect(chunks).toHaveAttribute("tabindex", "0");
    expect(fullText).toHaveAttribute("tabindex", "-1");

    chunks.focus();
    await user.keyboard("{ArrowRight}");
    expect(fullText).toHaveAttribute("aria-selected", "true");
    expect(fullText).toHaveFocus();

    await user.keyboard("{ArrowRight}");
    expect(stats).toHaveAttribute("aria-selected", "true");
    expect(stats).toHaveFocus();

    await user.keyboard("{Home}");
    expect(chunks).toHaveAttribute("aria-selected", "true");
    expect(chunks).toHaveFocus();

    await user.keyboard("{End}");
    expect(stats).toHaveAttribute("aria-selected", "true");
    expect(stats).toHaveFocus();

    await user.keyboard("{ArrowLeft}");
    expect(fullText).toHaveAttribute("aria-selected", "true");
  });
});
