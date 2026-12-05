/**
 * Top-bar Search button (F-UX-02 discoverability).
 *
 * Global search hides behind Ctrl+K, which nobody can discover from the UI
 * alone. This button sits in every top bar (the page `Header` and the home
 * landing bar), looks like the search field it opens, and wears its shortcut
 * as a kbd hint - so "how do I search everything?" answers itself at a glance.
 * On narrow widths it collapses to the icon alone; the kbd hint shows from lg.
 */
import { Search } from "lucide-react";

import { useCommandPaletteStore } from "@/store/uiStore.js";
import { useI18n } from "@/lib/i18n.js";

export function SearchButton() {
  const { t } = useI18n();
  const toggle = useCommandPaletteStore((state) => state.toggle);
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={`${t("search")} (Ctrl+K)`}
      title={`${t("search")} (Ctrl+K)`}
      className="inline-flex h-8 items-center gap-2 rounded-lg border border-line bg-surface-2 px-2.5 text-muted transition-colors hover:border-line-strong hover:text-ink"
    >
      <Search className="size-4 shrink-0" aria-hidden />
      <span className="hidden text-[12.5px] sm:inline">{t("search")}</span>
      <kbd className="hidden items-center gap-0.5 rounded border border-line bg-surface px-1 py-px font-mono text-[10px] leading-none text-muted lg:inline-flex">
        Ctrl K
      </kbd>
    </button>
  );
}

export default SearchButton;
