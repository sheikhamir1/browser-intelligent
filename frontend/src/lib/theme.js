/**
 * Theme registry + DOM application.
 *
 * A tiny module rather than a store slice because it must run *before* React
 * mounts (index.html has an inline mirror of `applyTheme`) to avoid a flash of
 * the wrong theme, and because it writes to `document.documentElement`.
 *
 * Contract:
 *   - the chosen theme is stored in localStorage and reflected as
 *     `<html data-theme="...">`, which selects a token block in index.css;
 *   - `.dark` is also toggled for every non-light theme, because Tailwind's
 *     `dark:` variant and `prose-invert` key off that class. Colour values still
 *     come only from data-theme, so the two can never disagree about tokens.
 *
 * Adding a theme = add an entry to THEMES and a matching `[data-theme="id"]`
 * block in index.css. Nothing else in the app needs to change.
 */

const STORAGE_KEY = "browser-intelligence:theme";

/**
 * `scheme` drives `color-scheme` (native scrollbars, form controls) and the
 * `.dark` class. `swatch` is the preview dot in the picker: [canvas, accent].
 */
export const THEMES = [
  {
    id: "light",
    label: "Daylight",
    description: "Warm neutral paper with a teal accent. Best for bright rooms.",
    scheme: "light",
    swatch: ["#f6f8fb", "#0c7c74"],
    icon: "sun",
  },
  {
    id: "dark",
    label: "Midnight",
    description: "Layered cool graphite with a mint accent. Easy for long sessions.",
    scheme: "dark",
    swatch: ["#0e1420", "#2dd4bf"],
    icon: "moon",
  },
  {
    id: "contrast",
    label: "Contrast",
    description: "Pure black, pure white, AAA text. For low vision and bright glare.",
    scheme: "dark",
    swatch: ["#000000", "#ffe500"],
    icon: "contrast",
  },
  {
    id: "neon",
    label: "Neon",
    description: "Void black lit by electric violet and cyan.",
    scheme: "dark",
    swatch: ["#0b0420", "#b026ff"],
    icon: "zap",
  },
  {
    id: "ember",
    label: "Ember",
    description: "Charcoal and molten orange with a forge-glow edge.",
    scheme: "dark",
    swatch: ["#150c06", "#ff4d1a"],
    icon: "flame",
  },
];

export const THEME_IDS = THEMES.map((theme) => theme.id);
export const DEFAULT_THEME = "dark";

export function isThemeId(value) {
  return THEME_IDS.includes(value);
}

export function themeMeta(id) {
  return THEMES.find((theme) => theme.id === id) ?? THEMES.find((theme) => theme.id === DEFAULT_THEME);
}

/** @returns {string} the last explicit choice, else the OS preference. */
export function readStoredTheme() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isThemeId(stored)) return stored;
  } catch {
    /* private mode / storage disabled - fall through to the OS preference */
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return DEFAULT_THEME;
}

/**
 * Apply a theme and (by default) remember it. `persist: false` is for the
 * pre-mount bootstrap, which must not overwrite a value it just read.
 */
export function applyTheme(theme, { persist = true } = {}) {
  const next = isThemeId(theme) ? theme : DEFAULT_THEME;
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.setAttribute("data-theme", next);
    // `.dark` is the Tailwind variant hook only; it never selects tokens.
    root.classList.toggle("dark", next !== "light");
    root.style.colorScheme = next === "light" ? "light" : "dark";
  }
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* ignore: theming is not worth an error boundary */
    }
  }
  return next;
}

/**
 * Next theme in registry order, used by the header button and the ⌘K action so
 * a single click always changes something visible.
 */
export function nextTheme(current) {
  const index = THEME_IDS.indexOf(isThemeId(current) ? current : DEFAULT_THEME);
  return THEME_IDS[(index + 1) % THEME_IDS.length];
}
