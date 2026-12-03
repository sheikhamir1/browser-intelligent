/**
 * Command palette tests (F-UX-01).
 *
 * Driven through the real global hotkey (Ctrl/⌘+K) and the real query cache
 * (mocked at the `conversationsApi` boundary), asserting the user-visible flow:
 * open, filter, and run a command that navigates.
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";

import { CommandPalette } from "@/components/command/CommandPalette.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    conversationsApi: {
      ...actual.conversationsApi,
      list: vi.fn().mockResolvedValue({ items: [{ id: "c1", title: "Hello thread", preview: "hi" }], count: 1 }),
    },
  };
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="loc">{location.pathname}</div>;
}

const render = () =>
  renderWithProviders(
    <>
      <CommandPalette />
      <LocationProbe />
    </>,
    { route: "/chat" },
  );

const openPalette = () => fireEvent.keyDown(document, { key: "k", code: "KeyK", ctrlKey: true });

describe("CommandPalette", () => {
  it("opens on Ctrl+K and lists the Navigate commands", async () => {
    render();
    expect(screen.queryByPlaceholderText(/type a command/i)).not.toBeInTheDocument();

    openPalette();

    expect(await screen.findByPlaceholderText(/type a command/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Docs/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^New chat/ })).toBeInTheDocument();
  });

  it("filters as you type and runs the active command on Enter", async () => {
    render();
    openPalette();

    const input = await screen.findByPlaceholderText(/type a command/i);
    await userEvent.type(input, "docs");
    await userEvent.type(input, "{Enter}");

    await waitFor(() => expect(screen.getByTestId("loc")).toHaveTextContent("/docs"));
  });
});