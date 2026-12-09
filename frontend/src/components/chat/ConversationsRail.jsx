/**
 * Conversation history, owned by the Chat page rather than the app shell.
 *
 * The app sidebar is navigation only - where you can go. This panel is
 * *contextual*: the threads you can open, which only means something while you
 * are inside Chat. It is rendered as the left pane of the chat's resizable
 * panel group (and as an overlay below `xl`, where the panel group is not
 * mounted), which is the same pattern the Library's tag facets and the
 * Retrieval lab's scope picker already use.
 *
 * Row actions go straight to the API, then `refetch()` this view's query.
 */
import { useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import {
  Download,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  RefreshCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { cn, relativeTime } from "@/lib/format.js";
import { conversationsApi, downloadConversation } from "@/lib/api.js";
import { Button, IconButton } from "@/components/ui/Button.jsx";
import { EmptyState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { PanelHeader } from "@/components/layout/PanelHeader.jsx";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/Overlays.jsx";
import { Input, SearchInput } from "@/components/ui/Forms.jsx";
import { errorMessage, useConversations, useDeleteConversation } from "@/hooks/queries.js";

function ConversationRow({ conversation, active, onOpen, onRename, onPin, onRegenerate, onExport, onClear, onDelete }) {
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
    <motion.li
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -8 }}
      // The <li> is only a positioning/hover wrapper. The active state lives on
      // the rounded child below, so the fill and the ring follow the same
      // radius - painting them here produced a square box behind a rounded row.
      className="group/item relative"
    >
      <div
        className={cn(
          "flex items-center gap-1 rounded-xl pe-1 ps-1.5 transition-colors duration-200",
          active
            ? "bg-[color:color-mix(in_oklab,var(--brand)_12%,transparent)] text-ink ring-1 ring-inset ring-[color:color-mix(in_oklab,var(--brand)_38%,transparent)]"
            : "text-ink-soft hover:bg-surface-2 hover:text-ink",
        )}
      >
        <button type="button" onClick={onOpen} className="min-w-0 flex-1 py-2 text-left" title={conversation.title || "Untitled"}>
          <span className="flex items-center gap-1.5">
            {conversation.pinned ? <Pin className="size-3 shrink-0 text-[color:var(--brand)]" aria-hidden /> : null}
            <span className={cn("truncate text-[13px]", active ? "font-medium" : "font-normal")}>
              {conversation.title || "Untitled"}
            </span>
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-muted">
            <span className="font-mono">{conversation.message_count ?? 0} msg</span>
            <span aria-hidden>·</span>
            <span>{relativeTime(conversation.last_message_at ?? conversation.updated_at)}</span>
          </span>
        </button>

        <Menu>
          <MenuTrigger asChild>
            <IconButton
              label={`Actions for ${conversation.title || "conversation"}`}
              size="icon-sm"
              variant="ghost"
              className="opacity-60 transition-opacity group-hover/item:opacity-100 focus-visible:opacity-100"
            >
              <MoreHorizontal className="size-3.5" />
            </IconButton>
          </MenuTrigger>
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
    </motion.li>
  );
}

/**
 * `overlay` renders the same list as a slide-in panel for narrow screens, where
 * the chat's resizable panel group is not mounted.
 */
export function ConversationsRail({ onNavigate, overlay = false }) {
  const navigate = useNavigate();
  const location = useLocation();

  const conversations = useConversations({ limit: 40 });
  const removeConversation = useDeleteConversation();
  const [filter, setFilter] = useState("");
  const [pendingDelete, setPendingDelete] = useState(null);

  const activeId = location.pathname.match(/\/c\/([^/]+)/)?.[1] ?? null;

  const refresh = () => conversations.refetch();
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

  const list = (
    <>
      <PanelHeader
        title="History"
        count={conversations.data?.total ?? 0}
        actions={
          <>
            <IconButton label="Refresh conversations" size="icon-sm" variant="ghost" onClick={refresh}>
              <Loader2 className={cn("size-3.5", conversations.isFetching && "animate-spin")} aria-hidden />
            </IconButton>
            {/* The overlay has no page header above it, so it carries its own close. */}
            {overlay ? (
              <IconButton label="Close history" size="icon-sm" variant="ghost" onClick={() => onNavigate?.()}>
                <X className="size-4" />
              </IconButton>
            ) : null}
          </>
        }
      />

      {(conversations.data?.items?.length ?? 0) > 4 ? (
        <div className="px-2 py-1.5">
          <SearchInput value={filter} onChange={setFilter} placeholder="Filter threads" icon={<Search className="size-3.5" />} />
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2 smooth-scroll">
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
            className="py-6 px-2"
            icon={MessageSquare}
            title={filter ? "No matching thread" : "No conversations yet"}
            description={filter ? "Clear the filter to see every thread." : "Ask a question and the thread appears here."}
          />
        ) : (
          <ul className="space-y-0.5">
            <AnimatePresence>
              {items.map((conversation) => (
                <ConversationRow
                  key={conversation.id}
                  conversation={conversation}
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
            </AnimatePresence>
          </ul>
        )}
      </div>

      {pendingDelete ? (
        <div className="border-t border-[color:color-mix(in_oklab,var(--danger)_30%,transparent)] bg-[color:var(--danger-soft)]/40 px-2.5 py-2">
          <p className="text-[12.5px] leading-snug">
            Delete <span className="font-medium">"{pendingDelete.title || "this thread"}"</span> and its{" "}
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
    </>
  );

  if (overlay) {
    return (
      <motion.div
        className="fixed inset-0 z-50"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
      >
        <div className="absolute inset-0 bg-black/55" onClick={() => onNavigate?.()} aria-hidden />
        <motion.div
          className="absolute inset-y-0 left-0 w-[17.5rem] max-w-[85vw] border-r border-line bg-surface shadow-panel"
          initial={{ x: -24 }}
          animate={{ x: 0 }}
          exit={{ x: -24 }}
          transition={{ type: "spring", stiffness: 420, damping: 34 }}
          role="dialog"
          aria-label="Conversation history"
        >
          <div className="flex h-full min-h-0 flex-col">
            {list}
          </div>
        </motion.div>
      </motion.div>
    );
  }

  return (
    <aside className="rail-surface flex h-full min-h-0 w-full flex-col" aria-label="Conversation history">
      {list}
    </aside>
  );
}

export default ConversationsRail;