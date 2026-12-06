/**
 * Page header: title, subtitle, page actions, and the always-present controls
 * (mobile nav, health, theme).
 *
 * Consistency contract - this is the one top bar in the app:
 *   - fixed `h-14`, the same token the sidebar identity block and every
 *     `PanelHeader` use, so all horizontal rules in the shell share a baseline;
 *   - the global "New page" action lives here and nowhere else. A page that
 *     renders its own add button produces two of them in one row (which is
 *     exactly what Library and Dashboard used to do);
 *   - page-specific actions are passed as `children`/`actions`, and they are
 *     rendered before the constant health/theme pair so the constant controls
 *     never jump position between routes.
 *
 * `sticky` is opt-in: inside the resizable panel groups the header scrolls with
 * its own column, so sticking it to the viewport would leave it floating over
 * the neighbouring panel.
 */
import { PanelLeft, Plus, ShieldAlert, ShieldCheck } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { HealthBadge } from "@/components/common/HealthBadge.jsx";
import { SearchButton } from "@/components/command/SearchButton.jsx";
import { ThemeMenu } from "@/components/ui/ThemeMenu.jsx";
import { useConfig } from "@/hooks/queries.js";
import { useIngestStore, useSidebarStore } from "@/store/uiStore.js";

/** F-SAFE-01: the header's local-only posture, straight from /api/config. */
function LocalOnlyBadge() {
  const config = useConfig();
  const security = config.data?.security;
  if (!security) return null;
  const local = Boolean(security.local_only);
  const host = security.backend_host || "127.0.0.1";
  return (
    <Tooltip
      content={
        local
          ? `Local only — the backend binds to ${host} on this machine. Your pages, questions and keys never leave it unless you export them.`
          : `Heads up — the backend binds to ${host}, reachable from your network. Set BACKEND_HOST=127.0.0.1 in .env to keep it local-only.`
      }
    >
      <Badge tone={local ? "ok" : "warn"} className="hidden gap-1 md:inline-flex" aria-label={local ? "Secure local only" : "Backend exposed to network"}>
        {local ? <ShieldCheck className="size-3" aria-hidden /> : <ShieldAlert className="size-3" aria-hidden />}
        <span className="hidden lg:inline">{local ? "Secure local only" : "Network-exposed"}</span>
      </Badge>
    </Tooltip>
  );
}

export function Header({ title, subtitle, actions, className, sticky = false, showAddPage = true }) {
  const setMobileOpen = useSidebarStore((state) => state.setMobileOpen);
  const openIngest = useIngestStore((state) => state.openDialog);

  return (
    <header
      className={cn(
        "relative flex h-14 shrink-0 items-center gap-2 border-b border-line bg-canvas/70 px-3 backdrop-blur-xl sm:px-4",
        sticky && "sticky top-0 z-20",
        className,
      )}
    >
      <IconButton label="Open navigation" variant="ghost" className="lg:hidden" onClick={() => setMobileOpen(true)}>
        <PanelLeft className="size-4.5" />
      </IconButton>

      <div className="min-w-0 flex-1">
        <h1 className="truncate font-[family-name:var(--font-display)] text-[15px] leading-tight font-semibold tracking-[var(--tracking-tight)]">
          {title}
        </h1>
        {subtitle ? (
          <p className="mt-0.5 truncate text-[11.5px] leading-tight tracking-[0.005em] text-muted">{subtitle}</p>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {actions}
        <LocalOnlyBadge />
        <SearchButton />
        {/* HealthBadge is its own button with its own tooltip; wrapping it in
            another Tooltip would nest two triggers and break the a11y chain. */}
        <HealthBadge />
        <ThemeMenu />
        {showAddPage ? (
          <>
            <Button
              variant="primary"
              size="sm"
              icon={<Plus className="size-3.5" />}
              onClick={() => openIngest()}
              className="ms-1 hidden sm:inline-flex"
            >
              New page
            </Button>
            <IconButton label="Add a page" variant="primary" size="icon-sm" className="sm:hidden" onClick={() => openIngest()}>
              <Plus className="size-3.5" />
            </IconButton>
          </>
        ) : null}
      </div>
    </header>
  );
}

export default Header;
