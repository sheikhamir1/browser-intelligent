/**
 * Theme picker.
 *
 * The picker is the only UI surface that lists themes, so these tests guard the
 * two things a user would notice: all five are offered, and choosing one really
 * applies it (data-theme on <html>), not just a local React state.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ThemeGrid } from "@/components/ui/ThemeMenu.jsx";
import { THEMES } from "@/lib/theme.js";
import { applyTheme } from "@/lib/theme.js";

describe("ThemeGrid", () => {
  beforeEach(() => {
    localStorage.clear();
    applyTheme("dark", { persist: false });
  });

  it("renders every theme as a selectable card", () => {
    render(<ThemeGrid />);
    for (const theme of THEMES) {
      expect(screen.getByText(theme.label)).toBeInTheDocument();
    }
    expect(screen.getAllByRole("button")).toHaveLength(THEMES.length);
  });

  it("marks the active theme with aria-pressed", () => {
    render(<ThemeGrid />);
    const active = screen.getByRole("button", { name: /Midnight/ });
    expect(active).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Daylight/ })).toHaveAttribute("aria-pressed", "false");
  });

  it("applies the theme to the document when clicked", async () => {
    const user = userEvent.setup();
    render(<ThemeGrid />);
    await user.click(screen.getByRole("button", { name: /Neon/ }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("neon");
    expect(localStorage.getItem("browser-intelligence:theme")).toBe("neon");
  });
});
