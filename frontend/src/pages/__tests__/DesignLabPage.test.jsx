/**
 * Design-lab comparison page.
 *
 * It is a dev tool, but it renders real components and a crash there would be a
 * broken route, so the contract worth pinning is: all three directions render,
 * each one is labelled, and the page does not depend on the backend.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import DesignLabPage from "@/pages/DesignLabPage.jsx";

const renderPage = () =>
  render(
    <MemoryRouter>
      <DesignLabPage />
    </MemoryRouter>,
  );

describe("DesignLabPage", () => {
  it("renders a panel for each of the three directions", () => {
    renderPage();
    expect(screen.getByRole("heading", { name: /A · Linear precision/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /B · Geist console/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /C · Editorial bold/ })).toBeInTheDocument();
  });

  it("shows real app data rather than lorem ipsum", () => {
    renderPage();
    expect(screen.getAllByText("179").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Large Language Models/).length).toBeGreaterThan(0);
  });

  it("explains how to choose a direction", () => {
    renderPage();
    expect(screen.getByRole("heading", { name: /How to choose/ })).toBeInTheDocument();
  });

  it("does not need the network", () => {
    // No QueryClientProvider is mounted; if the page fetched anything the
    // render would throw. Reaching an assertion is the proof.
    renderPage();
    expect(screen.getByRole("heading", { name: /Design directions/ })).toBeInTheDocument();
  });
});
