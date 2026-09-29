/**
 * ChatMessage behaviour tests (spec §17 asks for RTL component tests).
 *
 * Asserted through what the user can see and click: markdown rendering, the
 * citation marker wiring (the one interaction that connects an answer to its
 * evidence), the error + retry path, and the "not grounded" hint. React Query and
 * the router are provided by the shared helper because SourceList renders buttons
 * that open the drawer store.
 */
import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ChatMessage } from "@/components/chat/ChatMessage.jsx";
import { renderWithProviders, makeMessage } from "@/test/utils.jsx";

const SOURCE = {
  citation: 1,
  document_id: "d1",
  chunk_id: "c1",
  chunk_index: 4,
  title: "Chunking strategies",
  url: "https://example.com/chunking",
  heading_path: "Guides > Chunking > Overlap",
  snippet: "A 15 percent overlap keeps sentences intact across chunk boundaries.",
  similarity: 0.71,
  keyword_score: 0.0,
  fused_score: 0.03,
  matched_by: ["vector"],
};

const render = (overrides = {}, props = {}) =>
  renderWithProviders(<ChatMessage message={makeMessage({ sources: [SOURCE], ...overrides })} {...props} />);

describe("ChatMessage", () => {
  it("renders the answer as markdown with the citation marker as a button", () => {
    render();
    const marker = screen.getByRole("button", { name: /^1$/ });
    expect(marker).toBeInTheDocument();
    expect(screen.getByText(/splits on headings first/i)).toBeInTheDocument();
    expect(document.querySelector(".answer")).not.toBeNull();
  });

  it("calls onCitation with the marker number when it is clicked", async () => {
    const onCitation = vi.fn();
    render({ content: "See [1] for the rule." }, { onSelectCitation: onCitation });

    await userEvent.click(screen.getByRole("button", { name: /^1$/ }));
    expect(onCitation).toHaveBeenCalledWith(1);
  });

  it("lists the cited passage and its scores so a claim can be verified", async () => {
    render();
    // Sources are collapsed by default (an answer should not lead with a wall of
    // evidence), so the disclosure has to be opened first.
    await userEvent.click(screen.getByRole("button", { name: /1 source/i }));
    expect(screen.getByText(/Chunking strategies/)).toBeInTheDocument();
    expect(screen.getByText(/15 percent overlap/)).toBeInTheDocument();
    expect(screen.getByText(/example\.com/)).toBeInTheDocument();
    expect(screen.getByText("71%")).toBeInTheDocument();
  });

  it("offers Retry on the errored last message", async () => {
    const onRetry = vi.fn();
    render({ content: "", error_message: "Upstream model timed out", status: "error" }, { isLast: true, onRetry });
    expect(screen.getByText(/timed out/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("does not offer Retry for an older failure (re-asking it would be ambiguous)", () => {
    render({ content: "", error_message: "old failure", status: "error" }, { isLast: false, onRetry: vi.fn() });
    expect(screen.getByText(/old failure/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("warns when the answer has no sources", () => {
    render({ sources: [] });
    expect(screen.getByText(/not grounded in a saved page/i)).toBeInTheDocument();
  });

  it("renders the user bubble without markdown or actions", () => {
    renderWithProviders(<ChatMessage message={makeMessage({ role: "user", content: "What about [1]? sources" })} />);
    // Brackets in a question are literal text, not citations.
    expect(screen.getByText(/What about \[1\]\? sources/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy answer" })).not.toBeInTheDocument();
  });

  it("copies the raw answer text to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render();
    await userEvent.click(screen.getByRole("button", { name: /copy answer/i }));
    expect(writeText).toHaveBeenCalledWith("The chunker splits on headings first [1].");
  });

  it("exposes retrieval timings when the debug toggle is on", () => {
    render(
      { retrieval_meta: { strategy: "hybrid", timing_ms: { vector_ms: 21, keyword_ms: 14, total_ms: 90 }, count: 6 } },
      { showDebug: true, isLast: true },
    );
    expect(screen.getByText(/hybrid/)).toBeInTheDocument();
    expect(screen.getByText("vector 21ms")).toBeInTheDocument();
    expect(screen.getByText("total 90ms")).toBeInTheDocument();
  });
});
