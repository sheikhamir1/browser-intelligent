/**
 * Theme handling.
 *
 * A tiny module rather than a store slice because it must run *before* React
 * mounts (see main.jsx) to avoid a light-mode flash for dark users, and because
 * it touches `document.documentElement` directly.
 */
const STORAGE_KEY = "browser-intelligence:theme";

/** @returns {"dark"|"light"} the last explicit choice, else the OS preference. */
export function readStoredTheme() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "dark" || stored === "light") return stored;
  } catch {
    /* private mode / storage disabled - fall through to the OS preference */
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return "dark";
}

/**
 * Toggle the `.dark` class (Tailwind's `@custom-variant dark` targets it) and
 * remember the choice. `persist: false` is used by the pre-mount bootstrap,
 * which should not overwrite a stored value it just read.
 */
export function applyTheme(theme, { persist = true } = {}) {
  const next = theme === "light" ? "light" : "dark";
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.classList.toggle("dark", next === "dark");
    root.style.colorScheme = next;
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
