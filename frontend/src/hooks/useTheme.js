/**
 * Reactive theme hook.
 *
 * `lib/theme.js` owns the source of truth (the `.dark` class + localStorage) so it
 * can run before React mounts. This hook observes that class instead of
 * duplicating the state, so the toggle, the pre-mount bootstrap and a manual DOM
 * edit in devtools all agree on what is rendered.
 */
import { useCallback, useEffect, useState } from "react";

import { applyTheme, readStoredTheme } from "@/lib/theme.js";

export function useTheme() {
  const [theme, setTheme] = useState(() => (typeof document === "undefined" ? "dark" : readStoredTheme()));

  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setTheme(root.classList.contains("dark") ? "dark" : "light");
    sync();
    if (typeof MutationObserver === "undefined") return undefined;
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  const toggle = useCallback(() => {
    setTheme((current) => applyTheme(current === "dark" ? "light" : "dark"));
  }, []);

  return { theme, setTheme: (next) => setTheme(applyTheme(next)), toggle };
}
