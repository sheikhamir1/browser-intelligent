/**
 * F-UX-06/08/09/11 chat affordances on ChatMessage: citation hover-preview,
 * answer feedback (up / down / wrong citation), suggested follow-ups, and
 * the single-answer Markdown export.
 */
import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ChatMessage, buildAnswerMarkdown, sourceForCitation } from "@/components/chat/ChatMessage.jsx";
import { SourceList } from "@/components/chat/SourceList.jsx";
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
};

const render = (overrides = {}, props = {}) =>
  renderWithProviders(<ChatMessage message={makeMessage({ sources: [SOURCE], ...overrides })} {...props} />);

describe("ChatMessage F-UX affordances", () => {
  it("previews the cited passage on hover without leaving the answer (F-UX-06)", async () => {
    render();
    const marker = screen.getByRole("button", { name: /^1$/ });
    await userEvent.hover(marker);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    expect(screen.getByText(/15 percent overlap/i)).toBeInTheDocument();
    expect(screen.getByText(/Chunking strategies/)).toBeInTheDocument();
  });

  it("reports feedback and toggles it off when clicked again (F-UX-08)", async () => {
    const onFeedback = vi.fn();
    render({ feedback: "up" }, { onFeedback });

    const good = screen.getByRole("button", { name: /good answer/i });
    expect(good.className).toMatch(/accent-soft/); // pressed state reflects the stored vote
    await userEvent.click(good);
    expect(onFeedback).toHaveBeenCalledWith(expect.objectContaining({ feedback: "up" }), null);

    await userEvent.click(screen.getByRole("button", { name: /wrong citation/i }));
    expect(onFeedback).toHaveBeenCalledWith(expect.objectContaining({ feedback: "up" }), "wrong_citation");
  });

  it("hides feedback buttons when no handler is wired (scratch threads)", () => {
    render();
    expect(screen.queryByRole("button", { name: /good answer/i })).not.toBeInTheDocument();
  });

  it("sends a suggestion chip as the next question (F-UX-09)", async () => {
    const onSuggestion = vi.fn();
    render({}, { suggestions: ["Summarise the key points"], onSuggestion });
    await userEvent.click(screen.getByRole("button", { name: /Summarise the key points/i }));
    expect(onSuggestion).toHaveBeenCalledWith("Summarise the key points");
  });

  it("exports through the provided handler (F-UX-11)", async () => {
    const onExportAnswer = vi.fn();
    render({}, { onExportAnswer });
    await userEvent.click(screen.getByRole("button", { name: /export answer/i }));
    expect(onExportAnswer).toHaveBeenCalledWith(expect.objectContaining({ sources: [SOURCE] }));
  });

  it("builds a standalone Markdown answer with its sources", () => {
    const markdown = buildAnswerMarkdown(
      makeMessage({ sources: [SOURCE], content: "Split on headings first [1]." }),
    );
    expect(markdown).toContain("# Answer");
    expect(markdown).toContain("Split on headings first [1].");
    expect(markdown).toContain("## Sources");
    expect(markdown).toContain("[Chunking strategies](https://example.com/chunking)");
    expect(markdown).toContain("15 percent overlap");
  });

  it("resolves citations by number and by position fallback", () => {
    expect(sourceForCitation([SOURCE], 1)).toBe(SOURCE);
    expect(sourceForCitation([{ title: "positional" }], 1)?.title).toBe("positional");
    expect(sourceForCitation([SOURCE], 9)).toBeNull();
  });

  it("highlights the active citation marker in the answer (F-UX-07)", () => {
    render({}, { activeCitation: 1 });
    const marker = screen.getByRole("button", { name: /^1$/ });
    expect(marker.className).toMatch(/cite-highlighted/);
    expect(marker).toHaveAttribute("aria-current", "true");
  });

  it("hover highlight from the rail overrides the active marker (F-UX-07)", () => {
    render(
      { content: "First claim [1] and second claim [2].", sources: [SOURCE, { ...SOURCE, citation: 2, title: "Second source" }] },
      { activeCitation: 1, hoverCitation: 2 },
    );
    expect(screen.getByRole("button", { name: /^2$/ }).className).toMatch(/cite-highlighted/);
    expect(screen.getByRole("button", { name: /^1$/ }).className).not.toMatch(/cite-highlighted/);
  });

  it("reports rail-card hover so the matching marker can light up (F-UX-07)", async () => {
    const onHover = vi.fn();
    renderWithProviders(<SourceList sources={[SOURCE]} onHover={onHover} onSelect={vi.fn()} />);
    const card = screen.getByText(/Chunking strategies/).closest("li");
    await userEvent.hover(card);
    expect(onHover).toHaveBeenCalledWith(1);
    await userEvent.unhover(card);
    expect(onHover).toHaveBeenLastCalledWith(null);
  });
});
