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

const NAV = [
  { to: "/chat", label: "Chat", icon: MessageSquare, hint: "Ask with citations" },
  { to: "/library", label: "Library", icon: Boxes, hint: "Saved pages, chunks, tags" },
  { to: "/search", label: "Retrieval lab", icon: Search, hint: "Compare search strategies" },
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard, hint: "Corpus and pipeline health" },
  { to: "/settings", label: "Settings", icon: SettingsIcon, hint: "Interface and retrieval defaults" },
  { to: "/docs", label: "Docs", icon: FileText, hint: "The repo's own spec" },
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
  const setMobileOpen = useSidebarStore((state) => state.setMobileOpen);
  const navigate = useNavigate();
  const location = useLocation();

  return (
    <aside
      className={cn(
        "flex h-full min-h-0 w-full flex-col border-r border-line bg-surface shadow-sm",
        "min-w-0",
      )}
      aria-label="Primary navigation"
    >
      <div
        className={cn(
          "flex items-center gap-2 border-b border-line px-3 py-3.5",
          // Rail mode stacks the logo above the toggle: side by side they do not
          // fit in the 3.5rem collapsed width.
          collapsed && "flex-col gap-1.5 px-2 py-2.5",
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
              <p className="truncate text-[13px] leading-tight font-bold tracking-tight text-ink">Browser Intelligence</p>
              <p className="truncate font-mono text-[10px] text-muted">Local RAG knowledge base</p>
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
          className={cn(collapsed ? "h-10 w-10 p-0" : "w-full")}
          icon={<Plus className="size-4" />}
          title="New chat"
          onClick={() => {
            navigate("/chat");
            onNavigate?.();
          }}
        >
          {collapsed ? null : "New chat"}
        </Button>

        <nav className={cn("mt-1", collapsed ? "space-y-1" : "space-y-0.5")} aria-label="Sections">
          {NAV.map(({ to, label, icon: Icon, hint }) => {
            const isActive = location.pathname === to || location.pathname.startsWith(to + "/");
            return (
              <Tooltip key={to} content={collapsed ? `${label}: ${hint}` : null} side="right" disabled={!collapsed}>
                <NavLink
                  to={to}
                  onClick={onNavigate}
                  className={cn(
                    "flex items-center gap-2 rounded-xl px-2 py-1.5 text-[12.5px] font-medium transition-colors duration-200",
                    collapsed && "justify-center px-0 py-2",
                    isActive
                      ? "bg-[color:color-mix(in_oklab,var(--brand)_12%,transparent)] text-[color:var(--brand)] shadow-sm"
                      : "text-ink-soft hover:bg-surface-2 hover:text-ink",
                  )}
                >
                  <div className="grid size-7 shrink-0 place-items-center rounded-lg bg-surface-2 text-ink-soft group-hover:bg-brand group-hover:text-accent-ink transition-colors">
                    <Icon className="size-4" aria-hidden />
                  </div>
                  {collapsed ? null : (
                    <>
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      {isActive ? <ChevronRight className="size-3.5 text-muted" aria-hidden /> : null}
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