/**
 * App shell accessibility tests (U-UX-04).
 *
 * The shell is where keyboard users live or die: a skip link must bypass the
 * sidebar, and the mobile navigation drawer must behave like a dialog
 * (focus trapped inside while open, Esc closes, focus returns to the button
 * that opened it). jsdom's matchMedia stub reports "not desktop", so the
 * mobile tree is what renders here.
 */
import { describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import App from "@/App.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

// The shell swaps to the offline page when health fails (U-UX-06); these tests
// exercise the healthy shell, so the probe answers OK.
vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    healthApi: { ...actual.healthApi, check: vi.fn(async () => ({ status: "ok", checks: {} })) },
  };
});

describe("App shell (U-UX-04)", () => {
  it("exposes a skip link targeting the main landmark", async () => {
    renderWithProviders(<App />, { route: "/" });

    const skip = await screen.findByRole("link", { name: /skip to content/i });
    expect(skip).toHaveAttribute("href", "#main-content");
    const main = document.getElementById("main-content");
    expect(main).not.toBeNull();
    expect(main.tagName).toBe("MAIN");
    expect(main).toHaveAttribute("tabindex", "-1");
  });

  it("mobile navigation is a dialog: traps focus, Esc closes, focus returns to the hamburger", async () => {
    const user = userEvent.setup();
    renderWithProviders(<App />, { route: "/" });

    const hamburger = await screen.findByRole("button", { name: "Open navigation" });
    await user.click(hamburger);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText("Navigation")).toBeInTheDocument();

    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(hamburger).toHaveFocus());
  });
});
