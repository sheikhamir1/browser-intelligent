/**
 * App shell — single source of truth for the sidebar/main split.
 *
 * Uses `react-resizable-panels` (v4, already a dependency) instead of a
 * hand-rolled drag hook:
 *   - built-in pointer capture + keyboard resize on the separator, with the
 *     ARIA separator role and focus handling the library owns;
 *   - layout persistence through the `useDefaultLayout` hook (localStorage) —
 *     v4 removed v3's `autoSaveId` prop, so persistence is wired here;
 *   - a collapsible sidebar: dragging the separator past the minimum, the
 *     collapse button, and the "b" hotkey all snap it to an icon rail.
 *
 * The panel is the single source of truth for the sidebar's width. Icon-rail
 * mode is *derived* from the panel's rendered width (ResizeObserver), so a drag
 * that snaps the panel closed and the collapse button can never disagree about
 * what the sidebar looks like.
 *
 * Two trees on purpose: below `lg` the sidebar is an overlay drawer opened from
 * the header hamburger, so no panel machinery is mounted and the main column
 * takes the full width. At `lg` and up the two-panel Group is rendered.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Route, Routes, useNavigate } from "react-router-dom";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useHotkeys } from "react-hotkeys-hook";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { toast } from "sonner";

import { Sidebar } from "@/components/layout/Sidebar.jsx";
import { OfflineEmbeddingBanner } from "@/components/layout/OfflineEmbeddingBanner.jsx";
import { AppLockScreen } from "@/components/layout/AppLockScreen.jsx";
import { CommandPalette } from "@/components/command/CommandPalette.jsx";
import { ShortcutsDialog } from "@/components/layout/ShortcutsDialog.jsx";
import { OnboardingWizard } from "@/components/onboarding/OnboardingWizard.jsx";
import { DocumentPreviewDrawer } from "@/components/documents/DocumentPreviewDrawer.jsx";
import { IngestDialog } from "@/components/documents/IngestDialog.jsx";
import { ErrorBoundary } from "@/components/common/HealthBadge.jsx";

import ChatPage from "@/pages/ChatPage.jsx";
import HomePage from "@/pages/HomePage.jsx";
import LibraryPage from "@/pages/LibraryPage.jsx";
import DashboardPage from "@/pages/DashboardPage.jsx";
import SearchPage from "@/pages/SearchPage.jsx";
import SettingsPage from "@/pages/SettingsPage.jsx";
import StatusPage from "@/pages/StatusPage.jsx";
import DocsPage from "@/pages/DocsPage.jsx";
import DesignLabPage from "@/pages/DesignLabPage.jsx";
import NotFoundPage from "@/pages/NotFoundPage.jsx";
import OfflinePage from "@/pages/OfflinePage.jsx";

import { useHealth, useJobWatcher, useConfig } from "@/hooks/queries.js";
import { friendlyJobPhase } from "@/lib/format.js";
import { APP_LOCK_TOKEN_KEY, appLockToken } from "@/lib/api.js";
import { useI18n } from "@/lib/i18n.js";
import { useMediaQuery } from "@/hooks/useMediaQuery.js";
import { useDrawerStore, useIngestStore, useSidebarStore } from "@/store/uiStore.js";

const SIDEBAR_MIN = "16rem";
/** Generous but bounded: beyond this the content area stops being usable. */
const SIDEBAR_MAX = "40rem";
const SIDEBAR_DEFAULT = "17rem";
/** Collapsed to an icon rail rather than to zero: navigation survives a drag. */
const SIDEBAR_COLLAPSED = "3.5rem";
/** Rendered width at which the sidebar content switches to the rail layout. */
const SIDEBAR_RAIL_MAX_PX = 88;
/** SIDEBAR_MIN as pixels, for the remembered-width check. */
const SIDEBAR_MIN_PX = 256;
/**
 * The panel's own persisted layout stores the *rail* width once collapsed, and
 * its "most recent size" memory is in-memory only - so a collapsed sidebar that
 * is reloaded would expand to the minimum instead of where the user left it.
 * This key remembers the last expanded width separately, VS Code style.
 */
const SIDEBAR_REMEMBER_KEY = "browser-intelligence:sidebar-width";
const LAYOUT_STORAGE_ID = "browser-intelligence:app-layout";

function readRememberedWidth() {
  try {
    const value = Number(window.localStorage.getItem(SIDEBAR_REMEMBER_KEY));
    return Number.isFinite(value) && value >= SIDEBAR_MIN_PX ? value : null;
  } catch {
    return null; // private mode / storage disabled
  }
}

function writeRememberedWidth(width) {
  try {
    window.localStorage.setItem(SIDEBAR_REMEMBER_KEY, String(width));
  } catch {
    // storage unavailable: the in-memory ref still covers this session
  }
}

export default function App() {
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const { locale, dir, t } = useI18n();

  // Language + text direction follow the persisted locale (U-UX-09).
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = dir;
  }, [locale, dir]);

  const mobileOpen = useSidebarStore((state) => state.mobileOpen);
  const setMobileOpen = useSidebarStore((state) => state.setMobileOpen);
  // Focus return for the mobile nav dialog (U-UX-04), same pattern as Overlays.
  const mobileReturnFocusRef = useRef(null);

  const drawerId = useDrawerStore((state) => state.documentId);
  const closeDrawer = useDrawerStore((state) => state.close);
  const openAtChunk = useDrawerStore((state) => state.openAtChunk);

  const ingest = useIngestStore();
  const navigate = useNavigate();

  const [queued, setQueued] = useState({});
  const watcher = useJobWatcher(queued);

  // Jobs queued outside the ingest dialog (file drops, sample loads) announce
  // themselves so the pill tracks them too (F-USR-02/08).
  useEffect(() => {
    const onAnnounced = (event) => {
      const jobs = event.detail;
      if (jobs && Object.keys(jobs).length) setQueued((previous) => ({ ...previous, ...jobs }));
    };
    window.addEventListener("bi:queued-jobs", onAnnounced);
    return () => window.removeEventListener("bi:queued-jobs", onAnnounced);
  }, []);
  // Server-unreachable swap (U-UX-06): health probe failure replaces the
  // routed page with the offline page instead of N partial error states.
  const health = useHealth();
  // App lock (U-SEC-13): when the backend advertises the lock and this tab
  // has no token yet, the lock screen replaces the shell.
  const appConfig = useConfig().data;
  const [lockToken, setLockToken] = useState(() => appLockToken());
  const appLocked = appConfig?.features?.app_lock === true && !lockToken;

  const onQueued = useCallback(
    (jobs, response) => {
      if (jobs && Object.keys(jobs).length) setQueued((previous) => ({ ...previous, ...jobs }));
      const documentId = response?.document_id;
      if (documentId) {
        toast("Saved - embedding in the background", {
          action: { label: "Inspect", onClick: () => openAtChunk(documentId, 0) },
          duration: 8000,
        });
      }
    },
    [openAtChunk],
  );

  // --- Sidebar panel: persisted layout, imperative handle, rail detection ---
  const { defaultLayout, onLayoutChanged: saveLayout } = useDefaultLayout({ id: LAYOUT_STORAGE_ID });
  const sidebarPanel = usePanelRef();
  const sidebarElement = useRef(null);
  const [railMode, setRailMode] = useState(false);
  const lastExpandedWidth = useRef(null);
  const seededWidth = useRef(false);

  // Icon-rail mode follows the panel's real rendered width, so it stays correct
  // whether the width came from the collapse button, the "b" hotkey, or a drag.
  useEffect(() => {
    const element = sidebarElement.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width ?? 0;
      setRailMode(width > 0 && width <= SIDEBAR_RAIL_MAX_PX);
      if (width <= SIDEBAR_RAIL_MAX_PX) return;
      lastExpandedWidth.current = width;
      // Seed the memory on first paint, so a collapse/expand that never saw a
      // drag still returns to the default width rather than the minimum.
      if (!seededWidth.current) {
        seededWidth.current = true;
        if (!readRememberedWidth()) writeRememberedWidth(Math.round(width));
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [isDesktop]);

  // Persist the drag result once the pointer is released (onLayoutChanged does
  // not fire per pointer move), so a later expand restores this exact width.
  const onShellLayoutChanged = useCallback(
    (layout, meta) => {
      saveLayout(layout, meta);
      if (!meta?.isUserInteraction) return;
      const width = sidebarPanel.current?.getSize?.().inPixels ?? 0;
      if (width > SIDEBAR_RAIL_MAX_PX) writeRememberedWidth(Math.round(width));
    },
    [saveLayout, sidebarPanel],
  );

  const toggleSidebar = useCallback(() => {
    const panel = sidebarPanel.current;
    if (!panel) return;
    if (!panel.isCollapsed()) {
      panel.collapse();
      return;
    }
    const remembered = lastExpandedWidth.current ?? readRememberedWidth();
    if (remembered && remembered >= SIDEBAR_MIN_PX) panel.resize(remembered);
    else panel.expand();
    // `sidebarPanel` is the stable ref object from usePanelRef(), not the panel.
  }, [sidebarPanel]);

  // Sidebar toggle shared by the "b" hotkey and the command palette: on desktop
  // it collapses/expands the panel, on mobile it opens/closes the drawer.
  const toggleNav = useCallback(() => {
    if (isDesktop) toggleSidebar();
    else setMobileOpen(!mobileOpen);
  }, [isDesktop, toggleSidebar, setMobileOpen, mobileOpen]);

  useHotkeys("n", () => navigate("/chat"), { description: "New chat", enableOnFormTags: false, preventDefault: true }, [navigate]);

  // F-UX-14: "?" opens the shortcuts cheat-sheet (never while typing in a field).
  // Deliberately a plain listener, not useHotkeys: react-hotkeys-hook parses "?"
  // to a literal key but matches against e.code plus a shift-less modifier set,
  // so neither "?" nor "shift+?" with useKey fires for a real Shift+/ press
  // (verified live in Chromium; b/n bindings are unaffected and stay on the hook).
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useEffect(() => {
    const onKey = (event) => {
      if (event.key !== "?") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }
      event.preventDefault();
      setShortcutsOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useHotkeys(
    "b",
    toggleNav,
    { description: "Toggle sidebar", enableOnFormTags: false, preventDefault: true },
    [toggleNav],
  );

  // The drawer is a mobile-only affordance: leaving the breakpoint closes it so
  // it can never reappear over the desktop panels when the window grows back.
  useEffect(() => {
    if (isDesktop && mobileOpen) setMobileOpen(false);
  }, [isDesktop, mobileOpen, setMobileOpen]);

  const activeCount = watcher.hasActive ? Object.keys(queued).length : 0;

  const mainColumn = (
    <>
      {/* Mobile navigation as a real dialog (U-UX-04): Radix supplies the
          focus trap, Esc/outside-click close, and focus return to the
          hamburger - the previous hand-rolled overlay had none of those. */}
      <DialogPrimitive.Root open={mobileOpen} onOpenChange={setMobileOpen}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px] lg:hidden" />
          <DialogPrimitive.Content
            onOpenAutoFocus={() => {
              mobileReturnFocusRef.current = document.activeElement;
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const target = mobileReturnFocusRef.current;
              if (target instanceof HTMLElement && document.contains(target)) target.focus();
            }}
            className="fixed inset-y-0 left-0 z-50 flex w-[16.5rem] max-w-[85vw] flex-col shadow-panel rtl:left-auto rtl:right-0 lg:hidden"
            aria-describedby={undefined}
          >
            <DialogPrimitive.Title className="sr-only">Navigation</DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">App sections</DialogPrimitive.Description>
            <Sidebar onNavigate={() => setMobileOpen(false)} />
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      <OfflineEmbeddingBanner />

      {/* min-h-0 is load-bearing: without it the flex column refuses to shrink below
          its content height, the chat's panel group overflows the shell, and the
          composer ends up below the fold with a dead gap in the transcript. */}
      <main id="main-content" tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col outline-none" aria-live="polite">
        <ErrorBoundary>
          {health.isError ? (
            <OfflinePage onRetry={() => health.refetch()} />
          ) : (
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/chat" element={<ChatPage />} />
              <Route path="/c/:id" element={<ChatPage />} />
              <Route path="/library" element={<LibraryPage />} />
              <Route path="/search" element={<SearchPage />} />
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/status" element={<StatusPage />} />
              <Route path="/docs" element={<DocsPage />} />
              {/* Design-direction comparison. Dev-only: gated off unless
                  VITE_ENABLE_DESIGN_LAB=true (U-UX-17 decision recorded on
                  the page itself). */}
              {import.meta.env.VITE_ENABLE_DESIGN_LAB === "true" ? (
                <Route path="/design-lab" element={<DesignLabPage />} />
              ) : null}
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          )}
        </ErrorBoundary>
      </main>
    </>
  );

  if (appLocked) {
    return (
      <AppLockScreen
        onUnlock={(token) => {
          try {
            sessionStorage.setItem(APP_LOCK_TOKEN_KEY, token);
          } catch {
            // Private mode: token stays in memory for this mount only.
          }
          setLockToken(token || "unlocked");
        }}
      />
    );
  }

  return (
    // No opaque `bg-canvas` here on purpose: <body> already paints the canvas,
    // and a background on this node would cover the soft corner wash in
    // `index.css` (body::before) that gives the shell depth behind the panels.
    <div className="relative flex h-full min-h-0 overflow-hidden text-ink">
      {/* Skip link (U-UX-04): first Tab stop on every screen, jumps past the
          sidebar/nav straight into <main>. Visually hidden until focused. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100] focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:text-[13px] focus:font-medium focus:text-ink focus:shadow-panel"
      >
        {t("skipToContent")}
      </a>
      {isDesktop ? (
        <Group
          id={LAYOUT_STORAGE_ID}
          orientation="horizontal"
          defaultLayout={defaultLayout}
          onLayoutChanged={onShellLayoutChanged}
        >
          <Panel
            id="sidebar"
            elementRef={sidebarElement}
            panelRef={sidebarPanel}
            className="flex min-h-0 w-full flex-col"
            defaultSize={SIDEBAR_DEFAULT}
            minSize={SIDEBAR_MIN}
            maxSize={SIDEBAR_MAX}
            collapsible
            collapsedSize={SIDEBAR_COLLAPSED}
          >
            <Sidebar collapsed={railMode} onToggleCollapse={toggleSidebar} />
          </Panel>

          <Separator aria-label="Resize sidebar" className="separator" />

          <Panel id="main" className="flex min-h-0 w-full flex-col">
            {mainColumn}
          </Panel>
        </Group>
      ) : (
        <div className="flex min-h-0 w-full flex-1 flex-col">{mainColumn}</div>
      )}

      <ErrorBoundary>
        <DocumentPreviewDrawer documentId={drawerId} open={Boolean(drawerId)} onClose={closeDrawer} />
      </ErrorBoundary>

      <IngestDialog open={ingest.open} onOpenChange={(value) => (value ? ingest.openDialog() : ingest.closeDialog())} seed={ingest.seed} onQueued={onQueued} />

      <CommandPalette onToggleSidebar={toggleNav} onShowShortcuts={() => setShortcutsOpen(true)} />

      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />

      <OnboardingWizard />

      {activeCount ? (
        <div className="pointer-events-none fixed bottom-3 left-1/2 z-30 -translate-x-1/2">
          <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-line bg-surface px-3 py-1.5 text-[12px] shadow-panel">
            <span className="size-1.5 animate-pulse rounded-full bg-[color:var(--warn)]" aria-hidden />
            {friendlyJobPhase(Object.values(watcher.progress ?? {}).map((job) => job?.status))}… · {activeCount} job{activeCount === 1 ? "" : "s"}
            <button type="button" onClick={() => navigate("/dashboard")} className="text-[color:var(--brand)] hover:underline">
              view
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}