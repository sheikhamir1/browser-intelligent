/**
 * F-UX-14: the `?` keyboard cheat-sheet. The dialog must list the shortcuts
 * that are actually registered (mod+k palette, b sidebar, n new chat) - a
 * cheat-sheet that documents dead keys would be worse than none.
 */
import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";

import { ShortcutsDialog } from "@/components/layout/ShortcutsDialog.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

describe("ShortcutsDialog", () => {
  it("lists the registered shortcuts when open", () => {
    renderWithProviders(<ShortcutsDialog open onOpenChange={vi.fn()} />);
    expect(screen.getByText("Keyboard shortcuts")).toBeInTheDocument();
    expect(screen.getAllByText(/command palette/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/new chat/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/toggle the sidebar/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Show this keyboard shortcuts dialog/i)).toBeInTheDocument();
  });

  it("renders nothing when closed", () => {
    renderWithProviders(<ShortcutsDialog open={false} onOpenChange={vi.fn()} />);
    expect(screen.queryByText("Keyboard shortcuts")).not.toBeInTheDocument();
  });
});
