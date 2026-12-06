/**
 * Command palette (F-UX-01) — Ctrl/⌘+K.
 *
 * One keyboard box for the things that used to need a mouse: jump to a page, open
 * a recent conversation, or run an action (new chat, save a page, toggle theme,
 * toggle the sidebar). Built on the same Radix Dialog primitive as the rest of the
 * overlays, so focus trapping / Esc / scroll-lock come for free.
 *
 * The list is grouped (Navigate / Actions / Conversations) and filtered by the
 * typed text; ↑/↓ move the selection, Enter runs it, Esc closes. Typing two or
 * more characters also runs a global search (F-UX-02): saved documents and
 * conversations are queried on the server and grouped into the same box.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useHotkeys } from "react-hotkeys-hook";
import {
  Activity,
  BookmarkPlus,
  Boxes,
  CornerDownLeft,
  FileText,
  Home,
  LayoutDashboard,
  Keyboard,
  MessageSquare,
  PanelLeft,
  Plus,
  Search,
  Settings as SettingsIcon,
  SunMoon,
} from "lucide-react";

import { cn } from "@/lib/format.js";
import { applyTheme, nextTheme, readStoredTheme } from "@/lib/theme.js";
import { useConversations } from "@/hooks/queries.js";
import { useCommandPaletteStore, useIngestStore, useDrawerStore } from "@/store/uiStore.js";
import { useQuery } from "@tanstack/react-query";
import { conversationsApi, documentsApi } from "@/lib/api.js";
import { queryKeys } from "@/lib/queryClient.js";

const NAV = [
  { to: "/", label: "Home", hint: "Overview and recent activity", icon: Home },
  { to: "/chat", label: "Chat", hint: "Ask with citations", icon: MessageSquare },
  { to: "/library", label: "Library", hint: "Saved pages, chunks, tags", icon: Boxes },
  { to: "/search", label: "Retrieval lab", hint: "Compare search strategies", icon: Search },
  { to: "/dashboard", label: "Dashboard", hint: "Corpus and pipeline health", icon: LayoutDashboard },
  { to: "/settings", label: "Settings", hint: "Interface and retrieval defaults", icon: SettingsIcon },
  { to: "/docs", label: "Docs", hint: "The repo's own spec", icon: FileText },
  { to: "/status", label: "Status", hint: "Backend health and recent actions", icon: Activity },
];

/**
 * @param {{onToggleSidebar?: ()=>void, onShowShortcuts?: ()=>void}} props
 */
export function CommandPalette({ onToggleSidebar, onShowShortcuts }) {
  const open = useCommandPaletteStore((state) => state.open);
  const setOpen = useCommandPaletteStore((state) => state.setOpen);
  const togglePalette = useCommandPaletteStore((state) => state.toggle);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef(null);
  // Focus return (U-UX-04): controlled open has no Radix Trigger to return
  // to, so capture the focused element on open and restore it on close.
  const returnFocusRef = useRef(null);
  const navigate = useNavigate();
  const openIngest = useIngestStore((state) => state.openDialog);
  const openAtChunk = useDrawerStore((state) => state.openAtChunk);
  const conversations = useConversations(8);

  // Global search (F-UX-02): one box, two corpora. While the palette is open and
  // the text is long enough to be worth a round trip, search saved documents
  // (title/URL/site/tags) and conversations on the server - the same `q` the
  // Library and the conversation rail already use - instead of only filtering
  // the commands and recent threads already in memory.
  const searchText = query.trim();
  const searching = open && searchText.length >= 2;
  const documentHits = useQuery({
    queryKey: queryKeys.documents({ q: searchText, limit: 8 }),
    queryFn: () => documentsApi.list({ q: searchText, limit: 8 }),
    enabled: searching,
    staleTime: 15_000,
  });
  const conversationHits = useQuery({
    queryKey: queryKeys.conversations({ q: searchText, limit: 8 }),
    queryFn: () => conversationsApi.list({ q: searchText, limit: 8, offset: 0, status: "active" }),
    enabled: searching,
    staleTime: 15_000,
  });

  // Ctrl/⌘+K toggles the palette from anywhere (including inside inputs). The
  // top bars' Search button toggles the same store flag, so the shortcut and
  // the button can never disagree about whether the palette is open.
  useHotkeys(
    "mod+k",
    (event) => {
      event.preventDefault();
      togglePalette();
    },
    { enableOnFormTags: true },
  );

  // Reset the search + selection each time it opens, and focus the input.
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    const id = setTimeout(() => inputRef.current?.focus(), 20);
    return () => clearTimeout(id);
  }, [open]);

  const commands = useMemo(() => {
    const go = (to) => () => {
      navigate(to);
      setOpen(false);
    };
    const list = [
      {
        id: "action-new-chat",
        group: "Actions",
        label: "New chat",
        hint: "Start a fresh conversation",
        icon: Plus,
        run: go("/chat"),
      },
      {
        id: "action-save-page",
        group: "Actions",
        label: "Save a page…",
        hint: "Add a URL to the library",
        icon: BookmarkPlus,
        run: () => {
          openIngest();
          setOpen(false);
        },
      },
      {
        id: "action-toggle-theme",
        group: "Actions",
        label: "Cycle theme",
        hint: "Daylight → Midnight → Contrast → Neon → Ember",
        icon: SunMoon,
        run: () => {
          applyTheme(nextTheme(readStoredTheme()));
          setOpen(false);
        },
      },
      {
        id: "action-toggle-sidebar",
        group: "Actions",
        label: "Toggle sidebar",
        hint: "Show or hide the navigation rail",
        icon: PanelLeft,
        run: () => {
          onToggleSidebar?.();
          setOpen(false);
        },
      },
      {
        id: "action-shortcuts",
        group: "Actions",
        label: "Keyboard shortcuts",
        hint: "Shortcut cheat-sheet (press ? anywhere)",
        icon: Keyboard,
        run: () => {
          setOpen(false);
          onShowShortcuts?.();
        },
      },
      ...NAV.map((item) => ({
        id: `nav-${item.to}`,
        group: "Navigate",
        label: item.label,
        hint: item.hint,
        icon: item.icon,
        run: go(item.to),
      })),
    ];
    if (searching) {
      for (const item of documentHits.data?.items ?? []) {
        list.push({
          id: `doc-${item.id}`,
          group: "Documents",
          label: item.title || item.url || "Untitled document",
          hint: item.description || item.site_name || item.url || "",
          icon: FileText,
          server: true,
          run: () => {
            setOpen(false);
            navigate("/library");
            openAtChunk(item.id, 0);
          },
        });
      }
      for (const conversation of conversationHits.data?.items ?? []) {
        list.push({
          id: `conv-${conversation.id}`,
          group: "Conversations",
          label: conversation.title || "Untitled conversation",
          hint: conversation.preview || "",
          icon: MessageSquare,
          server: true,
          run: go(`/c/${conversation.id}`),
        });
      }
    } else {
      for (const conversation of conversations.data?.items ?? []) {
        list.push({
          id: `conv-${conversation.id}`,
          group: "Conversations",
          label: conversation.title || "Untitled conversation",
          hint: conversation.preview || "",
          icon: MessageSquare,
          run: go(`/c/${conversation.id}`),
        });
      }
    }
    return list;
  }, [navigate, openIngest, onToggleSidebar, onShowShortcuts, conversations.data, searching, documentHits.data, conversationHits.data, openAtChunk, setOpen]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return commands;
    // Server hits already matched `q` on fields that may not be shown (tags,
    // URL) - filtering them again on label/hint would hide valid results.
    return commands.filter(
      (command) =>
        command.server ||
        `${command.group} ${command.label} ${command.hint ?? ""}`.toLowerCase().includes(needle),
    );
  }, [commands, query]);

  // Keep the selection in range as the filter narrows the list.
  useEffect(() => {
    setActive((index) => (index >= filtered.length ? 0 : index));
  }, [filtered.length]);

  const groups = useMemo(() => {
    const order = [];
    const byName = new Map();
    for (const command of filtered) {
      if (!byName.has(command.group)) {
        byName.set(command.group, []);
        order.push(command.group);
      }
      byName.get(command.group).push(command);
    }
    return order.map((name) => ({ name, items: byName.get(name) }));
  }, [filtered]);

  const onKeyDown = (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => (filtered.length ? (index + 1) % filtered.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => (filtered.length ? (index - 1 + filtered.length) % filtered.length : 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      filtered[active]?.run();
    }
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={setOpen}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] animate-[fade_120ms_ease-out]" />
        <DialogPrimitive.Content
          onOpenAutoFocus={() => {
            returnFocusRef.current = document.activeElement;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = returnFocusRef.current;
            if (target instanceof HTMLElement && document.contains(target)) target.focus();
          }}
          className="fixed top-[12vh] left-1/2 z-50 flex max-h-[70vh] w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-panel animate-[pop_140ms_ease-out]"
          aria-describedby={undefined}
        >
          <DialogPrimitive.Title className="sr-only">Command palette</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            Search pages, conversations and actions. Use arrow keys and Enter.
          </DialogPrimitive.Description>

          <div className="flex items-center gap-2.5 border-b border-line px-3.5 py-3">
            <Search className="size-4 shrink-0 text-muted" aria-hidden />
            <input
              ref={inputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Type a command or search…"
              className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-muted"
              aria-label="Command"
            />
            <kbd className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted">esc</kbd>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {groups.map((group) => (
              <div key={group.name} className="mb-1">
                <div className="px-2 py-1 text-[10px] font-semibold tracking-wide text-muted uppercase">{group.name}</div>
                {group.items.map((command) => {
                  const index = filtered.indexOf(command);
                  const isActive = index === active;
                  const Icon = command.icon;
                  return (
                    <button
                      key={command.id}
                      type="button"
                      onMouseEnter={() => setActive(index)}
                      onClick={() => command.run()}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                        isActive ? "bg-surface-2 text-ink" : "text-ink-soft hover:bg-surface-2",
                      )}
                    >
                      <Icon className="size-4 shrink-0 text-muted" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px]">{command.label}</span>
                        {command.hint ? <span className="block truncate text-[11.5px] text-muted">{command.hint}</span> : null}
                      </span>
                      {isActive ? <CornerDownLeft className="size-3.5 shrink-0 text-muted" aria-hidden /> : null}
                    </button>
                  );
                })}
              </div>
            ))}
            {searching && (documentHits.isFetching || conversationHits.isFetching) ? (
              <p className="px-3 py-2 text-[12px] text-muted">Searching documents and conversations…</p>
            ) : null}
            {!filtered.length ? (
              <p className="px-3 py-6 text-center text-[13px] text-muted">No commands match “{query}”.</p>
            ) : null}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export default CommandPalette;