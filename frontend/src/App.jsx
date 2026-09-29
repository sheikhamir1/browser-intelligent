/**
 * App shell: sidebar + routed views + the two global overlays (document drawer,
 * ingest dialog) + global hotkeys.
 *
 * Why the drawer and dialog live here: any view can open them (a citation in chat,
 * a row in the library, a job on the dashboard, the New-page button in the
 * header), and one instance each means one state, one animation and no
 * prop-drilling. `useJobWatcher` at this level keeps polling the jobs the user
 * just queued until they finish, wherever the user has navigated in the meantime.
 */
import { useCallback, useState } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { useHotkeys } from "react-hotkeys-hook";
import { toast } from "sonner";

import { Sidebar } from "@/components/layout/Sidebar.jsx";
import { DocumentPreviewDrawer } from "@/components/documents/DocumentPreviewDrawer.jsx";
import { IngestDialog } from "@/components/documents/IngestDialog.jsx";
import { ErrorBoundary } from "@/components/common/HealthBadge.jsx";
import { Compass } from "lucide-react";
import { Button } from "@/components/ui/Button.jsx";
import { EmptyState } from "@/components/ui/Surfaces.jsx";

import ChatPage from "@/pages/ChatPage.jsx";
import LibraryPage from "@/pages/LibraryPage.jsx";
import DashboardPage from "@/pages/DashboardPage.jsx";
import SearchPage from "@/pages/SearchPage.jsx";
import SettingsPage from "@/pages/SettingsPage.jsx";

import { useJobWatcher } from "@/hooks/queries.js";
import { useDrawerStore, useIngestStore, useSidebarStore } from "@/store/uiStore.js";

function NotFound() {
  const navigate = useNavigate();
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6">
      <EmptyState
        icon={Compass}
        title="That page does not exist"
        description="The router knows /chat, /library, /search, /dashboard and /settings."
        action={
          <Button variant="primary" size="sm" onClick={() => navigate("/chat")}>
            Go to chat
          </Button>
        }
      />
    </div>
  );
}

export default function App() {
  const mobileOpen = useSidebarStore((state) => state.mobileOpen);
  const setMobileOpen = useSidebarStore((state) => state.setMobileOpen);
  const toggleSidebar = useSidebarStore((state) => state.toggle);

  const drawerId = useDrawerStore((state) => state.documentId);
  const closeDrawer = useDrawerStore((state) => state.close);
  const openAtChunk = useDrawerStore((state) => state.openAtChunk);

  const ingest = useIngestStore();
  const navigate = useNavigate();

  // Jobs queued from anywhere in the app, watched until they settle.
  const [queued, setQueued] = useState({});
  const watcher = useJobWatcher(queued);

  const onQueued = useCallback((jobs, response) => {
    if (jobs && Object.keys(jobs).length) setQueued((previous) => ({ ...previous, ...jobs }));
    const documentId = response?.document_id;
    if (documentId) {
      toast("Saved - embedding in the background", {
        action: { label: "Inspect", onClick: () => openAtChunk(documentId, 0) },
        duration: 8000,
      });
    }
  }, [openAtChunk]);

  // Global shortcuts. `enableOnFormTags` stays false so "n" while typing a note
  // does not throw away your question.
  useHotkeys(
    "n",
    () => navigate("/chat"),
    { description: "New chat", enableOnFormTags: false, preventDefault: true },
    [navigate],
  );
  useHotkeys(
    "b",
    () => toggleSidebar(),
    { description: "Collapse sidebar", enableOnFormTags: false, preventDefault: true },
    [toggleSidebar],
  );

  // The watcher already knows whether anything is unfinished; reuse that rather
  // than re-implementing the terminal-status list here.
  const activeCount = watcher.hasActive ? Object.keys(queued).length : 0;

  return (
    <div className="relative flex h-full min-h-0 overflow-hidden bg-canvas text-ink">
      {/* Static sidebar on desktop */}
      <div className="hidden h-full shrink-0 lg:block">
        <Sidebar />
      </div>

      {/* Same component as a sheet on small screens: one implementation, two hosts. */}
      <AnimatePresence>
        {mobileOpen ? (
          <>
            <motion.div
              className="fixed inset-0 z-40 bg-black/55 lg:hidden"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setMobileOpen(false)}
              aria-hidden
            />
            <motion.div
              className="fixed inset-y-0 left-0 z-50 w-[16.5rem] max-w-[85vw] shadow-panel lg:hidden"
              initial={{ x: -24, opacity: 0 }}
              animate={{ x: 0, opacity: 1 }}
              exit={{ x: -24, opacity: 0 }}
              transition={{ type: "spring", stiffness: 420, damping: 34 }}
            >
              <Sidebar onNavigate={() => setMobileOpen(false)} />
            </motion.div>
          </>
        ) : null}
      </AnimatePresence>

      <main className="flex min-w-0 flex-1 flex-col" aria-live="polite">
        {/* One error boundary around the routed view: a crash in one page must not
            blank the sidebar or the overlays you need to recover. */}
        <ErrorBoundary>
          <Routes>
            <Route path="/" element={<Navigate to="/chat" replace />} />
            <Route path="/chat" element={<ChatPage />} />
            <Route path="/c/:id" element={<ChatPage />} />
            <Route path="/library" element={<LibraryPage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </ErrorBoundary>
      </main>

      <ErrorBoundary>
        <DocumentPreviewDrawer documentId={drawerId} open={Boolean(drawerId)} onClose={closeDrawer} />
      </ErrorBoundary>

      <IngestDialog
        open={ingest.open}
        // The store owns open/close so the header button, the empty states and the
        // library all open the same dialog instance.
        onOpenChange={(value) => (value ? ingest.openDialog() : ingest.closeDialog())}
        seed={ingest.seed}
        onQueued={onQueued}
      />

      {/* Small footer chip while just-queued work is running, so the user knows a
          refresh is automatic and does not hammer the save button. */}
      {activeCount ? (
        <div className="pointer-events-none fixed bottom-3 left-1/2 z-30 -translate-x-1/2">
          <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-line bg-surface px-3 py-1.5 text-[12px] shadow-panel">
            <span className="size-1.5 animate-pulse rounded-full bg-[color:var(--warn)]" aria-hidden />
            embedding {activeCount} job{activeCount === 1 ? "" : "s"}
            <button type="button" onClick={() => navigate("/dashboard")} className="text-[color:var(--brand)] hover:underline">
              view
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
