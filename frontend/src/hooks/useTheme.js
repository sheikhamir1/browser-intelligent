/**
 * Reactive theme hook.
 *
 * `lib/theme.js` owns the source of truth (`data-theme` + localStorage) so it can
 * run before React mounts. This hook observes that attribute instead of keeping
 * its own copy, so the picker, the header button, the command palette and a
 * manual devtools edit all agree on what is rendered.
 */
import { useCallback, useEffect, useState } from "react";

import { applyTheme, nextTheme, readStoredTheme, themeMeta } from "@/lib/theme.js";

export function useTheme() {
  const [theme, setTheme] = useState(() => (typeof document === "undefined" ? "dark" : readStoredTheme()));

  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setTheme(root.getAttribute("data-theme") || readStoredTheme());
    sync();
    if (typeof MutationObserver === "undefined") return undefined;
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  const select = useCallback((id) => setTheme(applyTheme(id)), []);
  // Cycles through all five themes; the header button shows which is next.
  const cycle = useCallback(() => setTheme((current) => applyTheme(nextTheme(current))), []);

  return { theme, meta: themeMeta(theme), setTheme: select, cycle };
}
