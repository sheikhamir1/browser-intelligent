/**
 * Home page tests.
 *
 * The home route renders no `Header`, so the landing bar (`HomeTopBar`) is the
 * only place the global theme switch and health chip appear on `/`. That makes
 * it the one thing worth pinning: if the bar is dropped, the home page becomes
 * the only screen in the app with no way to change the theme.
 *
 * Data is seeded into the query cache rather than mocked at `fetch`, so the
 * assertions run against the real query keys and the real `useTheme` wiring.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import HomePage from "@/pages/HomePage.jsx";
import { queryKeys } from "@/lib/queryClient.js";
import { applyTheme } from "@/lib/theme.js";
import { renderWithProviders } from "@/test/utils.jsx";

const health = {
  status: "ok",
  app_name: "browser-intelligence",
  version: "2.0.0",
  environment: "development",
  checks: {
    database: { ok: true, pgvector: "0.8.6" },
    embeddings: { ok: true, model: "bge-m3", dimension: 1024 },
    llm: { ok: true, model: "llama3.2:1b" },
  },
};

const summary = {
  documents: 20,
  chunks: 179,
  chunks_embedded: 179,
  words_total: 45317,
  jobs_total: 20,
  jobs_failed: 0,
  by_status: { embedded: 20 },
  last_ingested_at: "2026-12-01T10:00:00Z",
};

const renderPage = () =>
  renderWithProviders(<HomePage />, {
    route: "/",
    seed: [
      [queryKeys.health, health],
      [queryKeys.documentSummary, summary],
    ],
  });

describe("HomePage", () => {
  beforeEach(() => {
    localStorage.clear();
    applyTheme("dark", { persist: false });
  });

  it("offers the theme switch, since this route renders no app Header", () => {
    renderPage();
    expect(screen.getByRole("button", { name: /^Theme:/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose a theme" })).toBeInTheDocument();
  });

  it("cycles the theme from the landing bar and persists the choice", async () => {
    const user = userEvent.setup();
    renderPage();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    await user.click(screen.getByRole("button", { name: /^Theme:/ }));

    expect(document.documentElement.getAttribute("data-theme")).toBe("contrast");
    expect(localStorage.getItem("browser-intelligence:theme")).toBe("contrast");
  });

  it("keeps the dashboard shortcut and the health chip beside the theme control", () => {
    const { container } = renderPage();
    // Scoped to the landing bar: the page body has its own "Dashboard" button in
    // the corpus section, so an unscoped query would match two elements.
    const bar = container.firstElementChild.firstElementChild;
    const labels = [...bar.querySelectorAll("button")].map(
      (button) => button.getAttribute("aria-label") || button.textContent.trim(),
    );
    expect(labels).toEqual(
      expect.arrayContaining(["Dashboard", expect.stringMatching(/^Backend health/), expect.stringMatching(/^Theme:/)]),
    );
  });

  it("renders live corpus numbers from the seeded summary", () => {
    renderPage();
    expect(screen.getByText("20")).toBeInTheDocument();
    expect(screen.getByText("179")).toBeInTheDocument();
    expect(screen.getByText("45,317")).toBeInTheDocument();
    expect(screen.getByText("179/179")).toBeInTheDocument();
  });

  it("is its own scroll container so the landing bar can stay sticky", () => {
    const { container } = renderPage();
    // The outer wrapper must own the scrollport; if the page instead grows the
    // resizable panel, the sticky bar's containing block is one viewport tall
    // and it scrolls away (the bug this test exists to prevent).
    const page = container.firstElementChild;
    expect(page).toHaveClass("overflow-y-auto");
    expect(page.firstElementChild).toHaveClass("sticky");
  });
});
