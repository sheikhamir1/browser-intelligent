/**
 * Docs dock tests.
 *
 * The page is driven through the react-query cache (mocked at the `docsApi`
 * boundary, like the Library tests), so the assertions exercise the real query
 * keys and the real list -> selection -> content wiring. Covered: the file list
 * renders, the first file auto-opens, clicking another file reads it, and the
 * empty state when the repo ships no Markdown.
 *
 * `useMediaQuery` is forced to the wide layout so the resizable file rail (the
 * primary UX) is what renders; jsdom's `matchMedia` reports `false`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import DocsPage from "@/pages/DocsPage.jsx";
import { renderWithProviders } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return { ...actual, docsApi: { list: vi.fn(), get: vi.fn() } };
});

// Wide layout: the file list is a rail of buttons, not a <select>.
vi.mock("@/hooks/useMediaQuery.js", () => ({ useMediaQuery: () => true }));

const FILES = [
  { name: "README.md", title: "Browser Intelligence RAG", blurb: "Local-first retrieval over saved pages." },
  { name: "future.md", title: "Roadmap", blurb: "Local-only improvement roadmap." },
];

const seed = (files = FILES) => {
  vi.mocked(api.docsApi.list).mockResolvedValue({ items: files, count: files.length, source: "/repo" });
  vi.mocked(api.docsApi.get).mockImplementation(async (name) => ({
    name,
    title: files.find((f) => f.name === name)?.title ?? name,
    content: `# ${name}\n\nBody of ${name}.`,
  }));
};

const render = () => renderWithProviders(<DocsPage />, { route: "/docs" });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("DocsPage", () => {
  it("lists the repo Markdown files and auto-opens the first one", async () => {
    seed();
    render();

    // Both files appear in the rail.
    expect(await screen.findByRole("button", { name: /README\.md/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /future\.md/ })).toBeInTheDocument();
    // The first file (README) is fetched and rendered without a click.
    await waitFor(() => expect(api.docsApi.get).toHaveBeenCalledWith("README.md"));
    expect(await screen.findByText(/Body of README\.md\./)).toBeInTheDocument();
  });

  it("reads the clicked file into the content pane", async () => {
    seed();
    render();

    await userEvent.click(await screen.findByRole("button", { name: /future\.md/ }));

    await waitFor(() => expect(api.docsApi.get).toHaveBeenCalledWith("future.md"));
    expect(await screen.findByText(/Body of future\.md\./)).toBeInTheDocument();
  });

  it("opens the file named by ?doc= instead of the first one (Settings Models card deep link)", async () => {
    seed();
    renderWithProviders(<DocsPage />, { route: "/docs?doc=future.md" });

    await waitFor(() => expect(api.docsApi.get).toHaveBeenCalledWith("future.md"));
    expect(await screen.findByText(/Body of future\.md\./)).toBeInTheDocument();
  });

  it("shows a friendly empty state when no Markdown files are found", async () => {
    seed([]);
    render();

    expect(await screen.findByText(/No Markdown documents found/i)).toBeInTheDocument();
    expect(api.docsApi.get).not.toHaveBeenCalled();
  });
});