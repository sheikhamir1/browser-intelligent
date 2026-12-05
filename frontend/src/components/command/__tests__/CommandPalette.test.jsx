/**
 * Command palette tests (F-UX-01).
 *
 * Driven through the real global hotkey (Ctrl/⌘+K) and the real query cache
 * (mocked at the `conversationsApi` boundary), asserting the user-visible flow:
 * open, filter, and run a command that navigates.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";

import { useCommandPaletteStore, useDrawerStore } from "@/store/uiStore.js";

import { CommandPalette } from "@/components/command/CommandPalette.jsx";
import { SearchButton } from "@/components/command/SearchButton.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    conversationsApi: {
      ...actual.conversationsApi,
      list: vi.fn().mockResolvedValue({ items: [{ id: "c1", title: "Hello thread", preview: "hi" }], count: 1 }),
    },
    documentsApi: {
      ...actual.documentsApi,
      list: vi.fn().mockResolvedValue({
        items: [{ id: "d1", title: "Immune system", url: "https://example.com/immune", description: "How immunity works" }],
        total: 1,
      }),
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

beforeEach(() => {
  useCommandPaletteStore.setState({ open: false });
});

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

  it("globally searches documents and conversations server-side (F-UX-02)", async () => {
    const api = await import("@/lib/api.js");
    render();
    openPalette();

    const input = await screen.findByPlaceholderText(/type a command/i);
    await userEvent.type(input, "immune");

    // Server results arrive grouped under Documents alongside the commands.
    expect(await screen.findByRole("button", { name: /Immune system/ })).toBeInTheDocument();
    expect(api.documentsApi.list).toHaveBeenCalledWith(expect.objectContaining({ q: "immune" }));
    expect(screen.getByText("Documents")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Immune system/ }));
    await waitFor(() => expect(screen.getByTestId("loc")).toHaveTextContent("/library"));
    expect(useDrawerStore.getState().documentId).toBe("d1");
  });

  it("opens from the top-bar Search button, which advertises its Ctrl+K shortcut", async () => {
    renderWithProviders(
      <>
        <SearchButton />
        <CommandPalette />
      </>,
      { route: "/chat" },
    );

    const button = screen.getByRole("button", { name: /Search \(Ctrl\+K\)/ });
    expect(button).toHaveTextContent("Ctrl K");
    await userEvent.click(button);

    expect(await screen.findByPlaceholderText(/type a command/i)).toBeInTheDocument();
  });

  it("returns focus to the Search button when closed with Esc (U-UX-04)", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <>
        <SearchButton />
        <CommandPalette />
      </>,
      { route: "/chat" },
    );

    const button = screen.getByRole("button", { name: /Search \(Ctrl\+K\)/ });
    await user.click(button);
    expect(await screen.findByPlaceholderText(/type a command/i)).toBeInTheDocument();

    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByPlaceholderText(/type a command/i)).not.toBeInTheDocument());
    await waitFor(() => expect(button).toHaveFocus());
  });
});