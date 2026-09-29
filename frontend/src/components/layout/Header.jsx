/**
 * Page header: title, subtitle, page actions, and the three always-present
 * controls (mobile nav, health, theme).
 *
 * The Add-page CTA lives here rather than on each page because saving content is
 * the app's front door - it must be reachable from the chat, the library and the
 * dashboard alike.
 */
import { Moon, PanelLeft, Plus, Sun } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Button, IconButton } from "@/components/ui/Button.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { HealthBadge } from "@/components/common/HealthBadge.jsx";
import { useTheme } from "@/hooks/useTheme.js";
import { useIngestStore, useSidebarStore } from "@/store/uiStore.js";

export function Header({ title, subtitle, actions, className, sticky = true }) {
  const setMobileOpen = useSidebarStore((state) => state.setMobileOpen);
  const openIngest = useIngestStore((state) => state.openDialog);
  // Reactive, because `applyTheme` writes a class on <html> outside React.
  const { theme, toggle } = useTheme();

  return (
    <header
      className={cn(
        "flex items-center gap-2 border-b border-line bg-canvas/85 px-3 py-2.5 backdrop-blur sm:px-5",
        sticky && "sticky top-0 z-20",
        className,
      )}
    >
      <IconButton label="Open navigation" variant="ghost" className="lg:hidden" onClick={() => setMobileOpen(true)}>
        <PanelLeft className="size-4.5" />
      </IconButton>

      <div className="min-w-0 flex-1">
        <h1 className="truncate text-[15px] leading-tight font-semibold tracking-tight">{title}</h1>
        {subtitle ? <p className="mt-0.5 truncate text-[12px] text-muted">{subtitle}</p> : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {actions}
        <Tooltip content="The backend is reachable and its subsystems are healthy">
          <HealthBadge />
        </Tooltip>
        <Tooltip content={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}>
          <IconButton label="Toggle theme" variant="ghost" onClick={toggle}>
            {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </IconButton>
        </Tooltip>
        <Button variant="secondary" size="md" icon={<Plus className="size-4" />} onClick={() => openIngest()} className="hidden sm:inline-flex">
          New page
        </Button>
        <IconButton label="Add a page" variant="secondary" className="sm:hidden" onClick={() => openIngest()}>
          <Plus className="size-4" />
        </IconButton>
      </div>
    </header>
  );
}

export default Header;
