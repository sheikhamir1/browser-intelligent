/**
 * Theme registry + DOM application.
 *
 * These assert the contract the whole theming system depends on:
 *   - the five themes exist and each declares a scheme;
 *   - `applyTheme` writes `data-theme` (which selects the token block) *and*
 *     keeps `.dark` in sync (which Tailwind's `dark:` variant keys off);
 *   - an unknown/corrupt stored value can never leave the app unstyled;
 *   - `nextTheme` cycles through every theme and wraps.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_THEME, THEMES, THEME_IDS, applyTheme, isThemeId, nextTheme, readStoredTheme, themeMeta } from "@/lib/theme.js";

const STORAGE_KEY = "browser-intelligence:theme";

describe("theme registry", () => {
  it("ships exactly the five supported themes", () => {
    expect(THEME_IDS).toEqual(["light", "dark", "contrast", "neon", "ember"]);
  });

  it("gives every theme a label, description, swatch and scheme", () => {
    for (const theme of THEMES) {
      expect(theme.label).toBeTruthy();
      expect(theme.description).toBeTruthy();
      expect(theme.swatch).toHaveLength(2);
      expect(["light", "dark"]).toContain(theme.scheme);
    }
  });

  it("marks only Daylight as a light scheme", () => {
    const light = THEMES.filter((theme) => theme.scheme === "light");
    expect(light).toHaveLength(1);
    expect(light[0].id).toBe("light");
  });

  it("rejects unknown ids", () => {
    expect(isThemeId("neon")).toBe(true);
    expect(isThemeId("solarized")).toBe(false);
    expect(isThemeId(null)).toBe(false);
    expect(isThemeId(undefined)).toBe(false);
  });

  it("falls back to the default theme's metadata for an unknown id", () => {
    expect(themeMeta("nope").id).toBe(DEFAULT_THEME);
    expect(themeMeta("ember").id).toBe("ember");
  });
});

describe("applyTheme", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.className = "";
  });

  it("writes data-theme and keeps .dark in sync for dark schemes", () => {
    applyTheme("neon");
    expect(document.documentElement.getAttribute("data-theme")).toBe("neon");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("removes .dark for the light theme", () => {
    applyTheme("dark");
    applyTheme("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.colorScheme).toBe("light");
  });

  it("persists the choice by default", () => {
    applyTheme("ember");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("ember");
  });

  it("does not persist when told not to (pre-mount bootstrap)", () => {
    localStorage.setItem(STORAGE_KEY, "light");
    applyTheme("contrast", { persist: false });
    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("contrast");
  });

  it("coerces an invalid theme to the default instead of leaving no tokens", () => {
    const result = applyTheme("solarized");
    expect(result).toBe(DEFAULT_THEME);
    expect(document.documentElement.getAttribute("data-theme")).toBe(DEFAULT_THEME);
  });

  it("survives localStorage being unavailable", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceeded");
    });
    expect(() => applyTheme("neon")).not.toThrow();
    expect(document.documentElement.getAttribute("data-theme")).toBe("neon");
    setItem.mockRestore();
  });
});

describe("readStoredTheme", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("returns a stored valid theme", () => {
    localStorage.setItem(STORAGE_KEY, "contrast");
    expect(readStoredTheme()).toBe("contrast");
  });

  it("ignores a stored value that is no longer a theme", () => {
    localStorage.setItem(STORAGE_KEY, "solarized");
    expect(THEME_IDS).toContain(readStoredTheme());
  });
});

describe("nextTheme", () => {
  it("cycles through all five themes and wraps", () => {
    let current = THEME_IDS[0];
    const seen = [current];
    for (let index = 0; index < THEME_IDS.length - 1; index += 1) {
      current = nextTheme(current);
      seen.push(current);
    }
    expect(seen).toEqual(THEME_IDS);
    expect(nextTheme(THEME_IDS.at(-1))).toBe(THEME_IDS[0]);
  });

  it("starts from the default when the current value is unknown", () => {
    expect(nextTheme("garbage")).toBe(THEME_IDS[(THEME_IDS.indexOf(DEFAULT_THEME) + 1) % THEME_IDS.length]);
  });
});
