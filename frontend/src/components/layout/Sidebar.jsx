/**
 * Left rail: navigation and nothing else.
 *
 * The sidebar's one job is wayfinding - where you can go in the app. Anything
 * that belongs to a section (conversation history, tag facets, job lists, the
 * scope picker) lives inside that section's own panel instead, so this rail is
 * identical on every page and always means the same thing.
 *
 * Design goals:
 *   - Logo + workspace identity, the "New chat" CTA, the primary nav.
 *   - Collapsed (icon-rail) mode is driven by the resizable panel's width.
 */
import { NavLink, useNavigate, useLocation } from "react-router-dom";
import {
  Activity,
  Boxes,
  ChevronRight,
  FileText,
  LayoutDashboard,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings as SettingsIcon,
  X,
} from "lucide-react";

import { cn } from "@/lib/format.js";
import { Button, IconButton } from "@/components/ui/Button.jsx";
import { Logo } from "@/components/ui/Logo.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { useSidebarStore } from "@/store/uiStore.js";
import { useI18n } from "@/lib/i18n.js";

const NAV = [
  { to: "/chat", labelKey: "navChat", icon: MessageSquare, hint: "Ask with citations" },
  { to: "/library", labelKey: "navLibrary", icon: Boxes, hint: "Saved pages, chunks, tags" },
  { to: "/search", labelKey: "navSearch", icon: Search, hint: "Compare search strategies" },
  { to: "/dashboard", labelKey: "navDashboard", icon: LayoutDashboard, hint: "Corpus and pipeline health" },
  { to: "/settings", labelKey: "navSettings", icon: SettingsIcon, hint: "Interface and retrieval defaults" },
  { to: "/docs", labelKey: "navDocs", icon: FileText, hint: "The repo's own spec" },
  { to: "/status", labelKey: "navStatus", icon: Activity, hint: "Backend health and recent actions" },
];

/**
 * `collapsed` is icon-rail mode. It is passed in (not read from a store) so the
 * app shell can derive it from the resizable panel's real width — dragging the
 * separator closed and pressing the collapse button then produce the same
 * sidebar, from one source of truth.
 *
 * `onToggleCollapse` only exists on the desktop panel, where it collapses or
 * expands that panel; the mobile drawer omits it and hides the button.
 */
export function Sidebar({ onNavigate, collapsed = false, onToggleCollapse }) {
  const { t } = useI18n();
  const setMobileOpen = useSidebarStore((state) => state.setMobileOpen);
  const navigate = useNavigate();
  const location = useLocation();

  return (
    <aside
      className={cn(
        "rail-surface flex h-full min-h-0 w-full flex-col border-r border-line",
        "min-w-0",
      )}
      aria-label="Primary navigation"
    >
      <div
        className={cn(
          // h-14 is the shared top-bar token: the sidebar identity block, the page
          // Header and every PanelHeader must line up so the shell reads as one grid.
          "flex h-14 shrink-0 items-center gap-2 border-b border-line px-3",
          // Rail mode stacks the logo above the toggle: side by side they do not
          // fit in the 3.5rem collapsed width.
          collapsed && "h-auto flex-col gap-1.5 px-2 py-2",
        )}
      >
        <NavLink
          to="/"
          onClick={onNavigate}
          className={cn(
            "flex min-w-0 items-center gap-2 rounded-xl transition-opacity hover:opacity-80",
            collapsed ? "flex-col gap-0" : "flex-1",
          )}
          aria-label="Home"
        >
          <span className="shrink-0">
            <Logo size={36} />
          </span>
          {!collapsed ? (
            <div className="min-w-0 flex-1">
              <p className="display truncate text-[13.5px] leading-tight text-ink">Browser Intelligence</p>
              <p className="truncate text-[10px] tracking-[0.02em] text-muted">Local RAG knowledge base</p>
            </div>
          ) : null}
        </NavLink>
        {onToggleCollapse ? (
          <Tooltip content={collapsed ? "Expand sidebar" : "Collapse sidebar"} disabled={collapsed}>
            <IconButton label={collapsed ? "Expand sidebar" : "Collapse sidebar"} size="icon-sm" variant="ghost" onClick={onToggleCollapse}>
              {collapsed ? <PanelLeftOpen className="size-4.5" /> : <PanelLeftClose className="size-4.5" />}
            </IconButton>
          </Tooltip>
        ) : null}
        <IconButton label="Close menu" size="icon-sm" variant="ghost" className="lg:hidden" onClick={() => setMobileOpen(false)}>
          <X className="size-4" />
        </IconButton>
      </div>

      <div className={cn("flex min-h-0 flex-1 flex-col gap-1 p-2.5", collapsed && "px-1")}>
        <Button
          variant="primary"
          size="md"
          className={cn("sheen", collapsed ? "h-10 w-10 p-0" : "w-full")}
          icon={<Plus className="size-4" />}
          title={t("newChat")}
          onClick={() => {
            navigate("/chat");
            onNavigate?.();
          }}
        >
          {collapsed ? null : t("newChat")}
        </Button>

        <nav className={cn("mt-1", collapsed ? "space-y-1" : "space-y-0.5")} aria-label="Sections">
          {NAV.map(({ to, labelKey, icon: Icon, hint }) => {
            const label = t(labelKey);
            const isActive = location.pathname === to || location.pathname.startsWith(to + "/");
            return (
              <Tooltip key={to} content={collapsed ? `${label}: ${hint}` : null} side="right" disabled={!collapsed}>
                <NavLink
                  to={to}
                  onClick={onNavigate}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    // `group` is required by the icon's group-hover below - without
                    // it the icon never reacted, which is why the rail felt static.
                    "group relative flex items-center gap-2 rounded-xl px-2 py-1.5 text-[12.5px] font-medium",
                    "transition-[background-color,color,box-shadow] duration-200",
                    collapsed && "justify-center px-0 py-2",
                    isActive
                      ? "bg-[color:color-mix(in_oklab,var(--brand)_14%,transparent)] text-ink shadow-sm"
                      : "text-ink-soft hover:bg-surface-2 hover:text-ink",
                  )}
                >
                  {/* Active indicator: a 2px accent bar that grows in. Cheaper and
                      more legible than a filled pill at this row height. */}
                  {isActive && !collapsed ? (
                    <span
                      aria-hidden
                      className="absolute inset-y-1.5 start-0 w-[2px] origin-top rounded-full bg-[color:var(--brand)] motion-safe:animate-[underline-grow_260ms_cubic-bezier(0.16,1,0.3,1)]"
                    />
                  ) : null}
                  <div
                    className={cn(
                      "grid size-7 shrink-0 place-items-center rounded-lg transition-colors duration-200",
                      isActive
                        ? "accent-gradient text-accent-ink shadow-sm"
                        : "bg-surface-2 text-ink-soft group-hover:bg-surface-3 group-hover:text-ink",
                    )}
                  >
                    <Icon className="size-4" aria-hidden />
                  </div>
                  {collapsed ? null : (
                    <>
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      {isActive ? (
                        <ChevronRight className="size-3.5 text-[color:var(--brand)]" aria-hidden />
                      ) : null}
                    </>
                  )}
                </NavLink>
              </Tooltip>
            );
          })}
        </nav>
      </div>
    </aside>
  );
}

export default Sidebar;