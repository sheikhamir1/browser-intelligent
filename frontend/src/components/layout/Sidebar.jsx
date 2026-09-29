/**
 * Left rail: navigation, conversation history, live ingestion jobs.
 *
 * Notes on the design:
 *   - Collapsed mode shows icons only (tooltips carry the labels) and the state
 *     persists; on small screens `App` renders this same component inside a sheet,
 *     so there is one implementation of the conversation list.
 *   - Row actions (rename / pin / re-title / export / clear / delete) go straight
 *     to the API and then `refetch()` this view's own query. That keeps the sidebar
 *     free of per-conversation hook instances (a `usePatchConversation(id)` per row
 *     would mean one hook per thread, which React forbids inside loops).
 *   - Jobs panel polls only while something is running (see useIngestJobList).
 */
import { useMemo, useState } from "react";
import { NavLink, useNavigate, useLocation } from "react-router-dom";
import {
  Boxes,
  ChevronRight,
  Download,
  LayoutDashboard,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCcw,
  Search,
  Settings as SettingsIcon,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { cn, relativeTime } from "@/lib/format.js";
import { conversationsApi, downloadConversation } from "@/lib/api.js";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { EmptyState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { Menu, MenuContent, MenuItem, MenuSeparator, Tooltip } from "@/components/ui/Overlays.jsx";
import { Input, SearchInput } from "@/components/ui/Forms.jsx";
import { errorMessage, useConversations, useDeleteConversation, useIngestJobList } from "@/hooks/queries.js";
import { JobProgress } from "@/components/documents/JobProgress.jsx";
import { useSidebarStore } from "@/store/uiStore.js";

const NAV = [
  { to: "/chat", label: "Chat", icon: MessageSquare, hint: "Ask with citations" },
  { to: "/library", label: "Library", icon: Boxes, hint: "Saved pages, chunks, tags" },
  { to: "/search", label: "Retrieval lab", icon: Search, hint: "Compare search strategies" },
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard, hint: "Corpus and pipeline health" },
  { to: "/settings", label: "Settings", icon: SettingsIcon, hint: "Interface and retrieval defaults" },
];

function ConversationRow({ conversation, collapsed, active, onOpen, onRename, onPin, onRegenerate, onExport, onClear, onDelete }) {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(conversation.title ?? "");

  if (renaming) {
    return (
      <li className="px-1.5 py-1">
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            setRenaming(false);
            const next = draft.trim();
            if (next && next !== conversation.title) onRename(next);
          }}
        >
          <Input
            value={draft}
            autoFocus
            aria-label="Conversation title"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => event.key === "Escape" && setRenaming(false)}
            className="h-7 text-[12.5px]"
          />
          <Button type="submit" size="sm" variant="primary">
            Save
          </Button>
        </form>
      </li>
    );
  }

  return (
    <li className="group/item">
      <div
        className={cn(
          "flex items-center gap-1 rounded-lg pe-1 ps-1.5 transition-colors",
          active ? "bg-[color:color-mix(in_oklab,var(--brand)_12%,transparent)]" : "hover:bg-surface-2/70",
        )}
      >
        <button type="button" onClick={onOpen} className="min-w-0 flex-1 py-1.5 text-left" title={conversation.title || "Untitled"}>
          <span className="flex items-center gap-1.5">
            {conversation.pinned ? <Pin className="size-3 shrink-0 text-[color:var(--brand)]" aria-hidden /> : null}
            <span className={cn("truncate text-[13px]", active ? "font-medium text-ink" : "text-ink-soft group-hover/item:text-ink")}>
              {collapsed ? (conversation.title || "?").slice(0, 2) : conversation.title || "Untitled"}
            </span>
          </span>
          {!collapsed ? (
            <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-muted">
              <span className="font-mono">{conversation.message_count ?? 0} msg</span>
              <span aria-hidden>·</span>
              <span>{relativeTime(conversation.last_message_at ?? conversation.updated_at)}</span>
            </span>
          ) : null}
        </button>

        <Menu>
          <IconButton
            label={`Actions for ${conversation.title || "conversation"}`}
            size="icon-sm"
            variant="ghost"
            className="opacity-0 transition-opacity group-hover/item:opacity-100 focus-visible:opacity-100"
          >
            <MoreHorizontal className="size-3.5" />
          </IconButton>
          <MenuContent>
            <MenuItem icon={<Pencil className="size-3.5" />} onSelect={() => setRenaming(true)}>
              Rename
            </MenuItem>
            <MenuItem icon={conversation.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />} onSelect={() => onPin(!conversation.pinned)}>
              {conversation.pinned ? "Unpin" : "Pin to top"}
            </MenuItem>
            <MenuItem icon={<Sparkles className="size-3.5" />} onSelect={onRegenerate}>
              Re-title with model
            </MenuItem>
            <MenuItem icon={<Download className="size-3.5" />} onSelect={() => onExport("markdown")}>
              Export Markdown
            </MenuItem>
            <MenuItem icon={<Download className="size-3.5" />} onSelect={() => onExport("json")}>
              Export JSON
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={<RefreshCcw className="size-3.5" />} onSelect={onClear}>
              Clear messages
            </MenuItem>
            <MenuItem icon={<Trash2 className="size-3.5" />} danger onSelect={onDelete}>
              Delete conversation
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </li>
  );
}

export function Sidebar({ onNavigate }) {
  const collapsed = useSidebarStore((state) => state.collapsed);
  const toggle = useSidebarStore((state) => state.toggle);
  const setMobileOpen = useSidebarStore((state) => state.setMobileOpen);
  const navigate = useNavigate();
  const location = useLocation();

  const conversations = useConversations({ limit: 40 });
  const jobs = useIngestJobList({ limit: 4 });
  const removeConversation = useDeleteConversation();
  const [filter, setFilter] = useState("");
  const [pendingDelete, setPendingDelete] = useState(null);

  const activeId = location.pathname.match(/\/c\/([^/]+)/)?.[1] ?? null;

  const refresh = () => conversations.refetch();
  /** One place that turns an API failure into a toast for all row actions. */
  const run = (label, work) =>
    work()
      .then(refresh)
      .catch((error) => toast.error(`${label}: ${errorMessage(error)}`));

  const items = useMemo(() => {
    const list = conversations.data?.items ?? [];
    const needle = filter.trim().toLowerCase();
    const visible = needle ? list.filter((item) => (item.title ?? "").toLowerCase().includes(needle)) : list;
    return [...visible].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return String(b.last_message_at ?? b.updated_at ?? "").localeCompare(String(a.last_message_at ?? a.updated_at ?? ""));
    });
  }, [conversations.data, filter]);

  return (
    <aside
      className={cn(
        "flex h-full min-h-0 flex-col border-r border-line bg-surface transition-[width] duration-200",
        collapsed ? "w-[3.75rem]" : "w-[16.5rem]",
      )}
      aria-label="Primary navigation"
    >
      <div className={cn("flex items-center gap-2 border-b border-line px-3 py-3", collapsed && "justify-center px-2")}>
        <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-[color:var(--accent-soft)] text-[color:var(--brand)] ring-1 ring-[color:color-mix(in_oklab,var(--brand)_35%,transparent)]">
          <Boxes className="size-4" aria-hidden />
        </span>
        {!collapsed ? (
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13.5px] leading-tight font-semibold tracking-tight">Browser Intelligence</p>
            <p className="truncate font-mono text-[10.5px] text-muted">local RAG knowledge base</p>
          </div>
        ) : null}
        <Tooltip content={collapsed ? "Expand sidebar" : "Collapse sidebar"} disabled={collapsed}>
          <IconButton label={collapsed ? "Expand sidebar" : "Collapse sidebar"} size="icon-sm" variant="ghost" onClick={toggle}>
            {collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
          </IconButton>
        </Tooltip>
        <IconButton label="Close menu" size="icon-sm" variant="ghost" className="lg:hidden" onClick={() => setMobileOpen(false)}>
          <X className="size-4" />
        </IconButton>
      </div>

      <div className={cn("space-y-1 p-2", collapsed && "px-1.5")}>
        <Button
          variant="primary"
          size="md"
          className={cn(collapsed ? "h-9 w-9 p-0" : "w-full")}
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
          {NAV.map(({ to, label, icon: Icon, hint }) => (
            <Tooltip key={to} content={collapsed ? `${label}: ${hint}` : null} side="right" disabled={!collapsed}>
              <NavLink
                to={to}
                onClick={onNavigate}
                className={({ isActive }) =>
                  cn(
                    "flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] font-medium transition-colors",
                    collapsed && "justify-center px-0 py-2",
                    isActive
                      ? "bg-[color:color-mix(in_oklab,var(--brand)_14%,transparent)] text-ink"
                      : "text-muted hover:bg-surface-2 hover:text-ink",
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <Icon className="size-4 shrink-0" aria-hidden />
                    {collapsed ? null : (
                      <>
                        <span className="min-w-0 flex-1 truncate">{label}</span>
                        {isActive ? <ChevronRight className="size-3.5 text-muted" aria-hidden /> : null}
                      </>
                    )}
                  </>
                )}
              </NavLink>
            </Tooltip>
          ))}
        </nav>
      </div>

      <div className={cn("flex min-h-0 flex-1 flex-col border-t border-line", collapsed && "hidden lg:flex")}>
        <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
          <h2 className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Conversations</h2>
          <Badge tone="neutral">{conversations.data?.total ?? 0}</Badge>
          <IconButton label="Refresh conversations" size="icon-sm" variant="ghost" className="ms-auto" onClick={refresh}>
            <Loader2 className={cn("size-3.5", conversations.isFetching && "animate-spin")} aria-hidden />
          </IconButton>
        </div>

        {(conversations.data?.items?.length ?? 0) > 4 ? (
          <div className="px-2.5 pb-1.5">
            <SearchInput value={filter} onChange={setFilter} placeholder="Filter threads" icon={<Search className="size-3.5" />} />
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
          {conversations.isLoading ? (
            <SkeletonRows rows={3} className="px-1" />
          ) : conversations.error ? (
            <EmptyState
              title="Cannot list threads"
              description={conversations.error?.message}
              action={
                <Button size="sm" variant="secondary" onClick={refresh}>
                  Retry
                </Button>
              }
            />
          ) : !items.length ? (
            <EmptyState
              className="py-6"
              icon={MessageSquare}
              title={filter ? "No matching thread" : "No conversations yet"}
              description={filter ? "Clear the filter to see every thread." : "Ask a question and the thread appears here."}
            />
          ) : (
            <ul className="space-y-0.5">
              {items.map((conversation) => (
                <ConversationRow
                  key={conversation.id}
                  conversation={conversation}
                  collapsed={collapsed}
                  active={activeId === conversation.id}
                  onOpen={() => {
                    navigate(`/c/${conversation.id}`);
                    onNavigate?.();
                  }}
                  onRename={(title) => run("Rename failed", () => conversationsApi.update(conversation.id, { title }))}
                  onPin={(pinned) => run("Pin failed", () => conversationsApi.update(conversation.id, { pinned }))}
                  onRegenerate={() => run("Re-title failed", () => conversationsApi.rename(conversation.id))}
                  onExport={(format) => {
                    downloadConversation(conversation.id, format).catch((error) => toast.error(`Export failed: ${errorMessage(error)}`));
                  }}
                  onClear={() => run("Clear failed", () => conversationsApi.clear(conversation.id))}
                  onDelete={() => setPendingDelete(conversation)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>

      {!collapsed ? (
        <div className="border-t border-line px-2.5 py-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Ingest jobs</h2>
            <NavLink to="/dashboard" className="text-[11px] text-[color:var(--brand)] hover:underline">
              all
            </NavLink>
          </div>
          {jobs.isLoading ? (
            <p className="py-2 text-[12px] text-muted">loading jobs...</p>
          ) : !jobs.data?.items?.length ? (
            <p className="py-1 text-[12px] leading-relaxed text-muted">No jobs yet - save a page from the extension or use “New page”.</p>
          ) : (
            <ul className="mt-1.5 space-y-2">
              {jobs.data.items.slice(0, 3).map((job) => (
                <li key={job.id}>
                  <JobProgress job={job} variant="bar" />
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {pendingDelete ? (
        <div className="border-t border-[color:color-mix(in_oklab,var(--danger)_30%,transparent)] bg-[color:var(--danger-soft)]/40 px-2.5 py-2">
          <p className="text-[12.5px] leading-snug">
            Delete <span className="font-medium">“{pendingDelete.title || "this thread"}”</span> and its{" "}
            {pendingDelete.message_count ?? 0} message(s)?
          </p>
          <div className="mt-2 flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setPendingDelete(null)}>
              Keep
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                removeConversation.mutate(pendingDelete.id);
                setPendingDelete(null);
                if (activeId === pendingDelete.id) navigate("/chat");
              }}
            >
              Delete
            </Button>
          </div>
        </div>
      ) : null}
    </aside>
  );
}

export default Sidebar;
