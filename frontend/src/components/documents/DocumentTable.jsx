/**
 * Corpus table.
 *
 * A CSS grid rather than `<table>`: one row markup serves both the mobile
 * (checkbox / title / menu) and desktop (8-column) layouts, so there is no
 * duplicated list to keep in sync. Sorting, filtering and selection all live in
 * the parent (LibraryPage) because the same table is reused for search results.
 *
 * Row anatomy: the title is a real `<button>` (opens the preview drawer), the
 * tags beside it are separate `role="button"` chips (add to the tag filter), and
 * the kebab menu holds the destructive actions - nothing is nested inside
 * anything else, which keeps keyboard and screen-reader behaviour sane.
 */
import { Copy, ExternalLink, FileText, Folder, Layers, MoreHorizontal, Move, RefreshCcw, Star, Tag as TagIcon, Trash2, Undo2 } from "lucide-react";

import { fullTime, hostOf, number as fmtNumber, relativeTime } from "@/lib/format.js";
import { IconButton, StatusBadge, TagChip } from "@/components/ui/Button.jsx";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuSub, MenuSubContent, MenuSubTrigger, MenuTrigger, Tooltip } from "@/components/ui/Overlays.jsx";
import { JobProgress } from "@/components/documents/JobProgress.jsx";
import { isJobActive } from "@/hooks/queries.js";

/**
 * Shared column template for header + rows. Display itself is decided per use
 * site (header: `hidden md:grid`, row: `grid`), and the class names are written
 * out in full - Tailwind's scanner cannot see through string interpolation.
 */
const GRID_COLS =
  "grid-cols-[1.1rem_minmax(0,1fr)_1.75rem] md:grid-cols-[1.1rem_minmax(0,1.4fr)_7.5rem_4.5rem_4.5rem_4.5rem_6rem_1.75rem]";

/** Sort toggles, matching the values the API accepts (newest|oldest|title|chunks|words). */
function nextSort(current, field) {
  if (field === "updated") return current === "newest" ? "oldest" : "newest";
  return field;
}

/** Current collection memberships (many-to-many), falling back to the legacy primary pointer. */
function membershipsOf(item) {
  return item.collection_ids?.length ? item.collection_ids : item.collection_id ? [item.collection_id] : [];
}

function HeaderCell({ children, field, sort, onSortChange, align = "left" }) {
  const active =
    (field === "updated" && (sort === "newest" || sort === "oldest")) ||
    (field !== "updated" && sort === field);
  const arrow = active ? (["oldest", "oltitle"].includes(sort) ? " ↑" : " ↓") : "";
  // Literal class names only (see GRID_COLS note).
  const alignment = align === "right" ? "text-right" : "text-left";
  if (!field) {
    return <span className={`hidden md:block ${alignment} text-[11px] font-semibold tracking-wide text-muted uppercase`}>{children}</span>;
  }
  return (
    <button
      type="button"
      onClick={() => onSortChange?.(nextSort(sort, field))}
      className={`hidden md:block ${alignment} text-[11px] font-semibold tracking-wide uppercase transition-colors ${
        active ? "text-ink" : "text-muted hover:text-ink"
      }`}
      title={`Sort by ${field}`}
    >
      {children}
      {arrow}
    </button>
  );
}

export function DocumentTable({
  items = [],
  selected = [],
  onToggleSelect,
  onToggleAll,
  onOpen,
  onReindex,
  onDelete,
  onRestore,
  onToggleStar,
  collectionNames = {},
  collections = [],
  onSetCollections,
  trashed = false,
  softDelete = true,
  onTagClick,
  activeTags = [],
  busyIds = [],
  sort = "newest",
  onSortChange,
  total = 0,
}) {
  const allChecked = items.length > 0 && items.every((item) => selected.includes(item.id));
  const someChecked = items.some((item) => selected.includes(item.id));

  return (
    <div className="min-w-0">
      <div className={`${GRID_COLS} hidden items-center gap-3 border-b border-line px-3 py-2 md:grid`} aria-hidden>
        <input
          type="checkbox"
          className="size-3.5 accent-[color:var(--accent)]"
          checked={allChecked}
          aria-label="Select all documents on this page"
          onChange={() => onToggleAll?.(!allChecked, items.map((item) => item.id))}
          ref={(node) => {
            // Indeterminate has no HTML attribute, so it is set imperatively.
            if (node) node.indeterminate = someChecked && !allChecked;
          }}
        />
        <HeaderCell field="title" sort={sort} onSortChange={onSortChange}>
          Document
        </HeaderCell>
        <HeaderCell field={null}>Status</HeaderCell>
        <HeaderCell field="chunks" sort={sort} onSortChange={onSortChange} align="right">
          Chunks
        </HeaderCell>
        <HeaderCell field="words" sort={sort} onSortChange={onSortChange} align="right">
          Words
        </HeaderCell>
        <HeaderCell field={null} align="right">
          ~tok/chunk
        </HeaderCell>
        <HeaderCell field="updated" sort={sort} onSortChange={onSortChange} align="right">
          Updated
        </HeaderCell>
        <span />
      </div>

      <ul className="divide-y divide-[color:var(--line)]">
        {items.map((item) => {
          const checked = selected.includes(item.id);
          // A document is "busy" while its latest job is anything but terminal.
          const busy = busyIds.includes(item.id) || isJobActive(item.job?.status ?? item.ingestion_status);
          const tokensPerChunk = Number.isFinite(item.avg_chunk_tokens)
            ? Math.round(item.avg_chunk_tokens)
            : Math.ceil((((item.word_count ?? 0) * 1.33) / Math.max(1, item.chunk_count ?? 1)) || 0);

          return (
            <li
              key={item.id}
              className={`${GRID_COLS} grid items-center gap-3 px-3 py-2.5 transition-colors hover:bg-surface-2/60 ${
                checked ? "bg-[color:color-mix(in_oklab,var(--brand)_7%,transparent)]" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={checked}
                aria-label={`Select ${item.title}`}
                onChange={() => onToggleSelect?.(item.id)}
                className="size-3.5 accent-[color:var(--accent)]"
              />

              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <button type="button" onClick={() => onOpen?.(item)} className="block min-w-0 max-w-full truncate text-left text-[13.5px] font-medium text-ink hover:text-[color:var(--brand)]" title={item.title}>
                    {item.title}
                  </button>
                  {onToggleStar ? (
                    <button
                      type="button"
                      onClick={() => onToggleStar(item)}
                      aria-label={item.starred ? `Remove star from ${item.title}` : `Star ${item.title}`}
                      aria-pressed={Boolean(item.starred)}
                      title={item.starred ? "Remove star" : "Star this document"}
                      className={`shrink-0 rounded-md p-1 transition-colors ${
                        item.starred ? "text-[color:var(--warn)]" : "text-muted/50 hover:bg-surface-2 hover:text-[color:var(--warn)]"
                      }`}
                    >
                      <Star className="size-3.5" fill={item.starred ? "currentColor" : "none"} aria-hidden />
                    </button>
                  ) : null}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
                  <span className="inline-flex items-center gap-1 font-mono">
                    <FileText className="size-3" aria-hidden />
                    {hostOf(item.url)}
                  </span>
                  <span className="font-mono md:hidden">{fmtNumber(item.chunk_count)} chunks · {fmtNumber(item.word_count)}w</span>
                  {(() => {
                    const ids = membershipsOf(item);
                    const named = ids.map((cid) => collectionNames[cid]).filter(Boolean);
                    if (!named.length) return null;
                    return named.slice(0, 2).map((name) => (
                      <span key={name} className="inline-flex items-center gap-1 rounded-full border border-[color:color-mix(in_oklab,var(--brand)_35%,transparent)] bg-[color:color-mix(in_oklab,var(--brand)_8%,transparent)] px-1.5 py-px text-[10.5px] font-medium text-[color:var(--brand)]" title={`In collection ${name}`}>
                        <Folder className="size-2.5" aria-hidden />
                        {name}
                      </span>
                    ));
                  })()}
                  {(item.collection_ids?.length > 2) ? (
                    <span className="text-[10.5px] text-muted">+{item.collection_ids.length - 2} more</span>
                  ) : null}
                  {(item.tags ?? []).slice(0, 3).map((tag) => (
                    <TagChip key={tag} tag={tag} active={activeTags.includes(tag)} onClick={() => onTagClick?.(tag)} />
                  ))}
                  {(item.tags ?? []).length > 3 ? <span className="font-mono">+{item.tags.length - 3} more</span> : null}
                </div>
                {/* Mobile: status + progress inline, since the desktop columns are hidden. */}
                <div className="mt-1.5 flex items-center gap-2 md:hidden">
                  <StatusBadge status={item.job?.status ?? item.ingestion_status} />
                  <JobProgress job={item.job ?? { status: item.ingestion_status }} variant="bar" showEta={false} className="flex-1" />
                </div>
              </div>

              <span className="hidden md:block">
                <JobProgress job={item.job ?? { status: item.ingestion_status }} variant="bar" showEta={false} />
              </span>
              <span className="hidden text-right md:block">
                <Tooltip content={`${fmtNumber(item.job?.embedded_chunks ?? item.chunk_count ?? 0)} of ${fmtNumber(item.chunk_count ?? 0)} chunks embedded`}>
                  <span className="inline-flex items-center gap-1 font-mono text-[12.5px] tabular-nums">
                    <Layers className="size-3 text-muted" aria-hidden />
                    {fmtNumber(item.chunk_count)}
                  </span>
                </Tooltip>
              </span>
              <span className="hidden text-right font-mono text-[12.5px] text-ink-soft tabular-nums md:block">{fmtNumber(item.word_count)}</span>
              <span className="hidden text-right font-mono text-[12.5px] text-muted tabular-nums md:block">{tokensPerChunk || "-"}</span>
              <span className="hidden text-right text-[12px] text-muted md:block" title={fullTime(item.updated_at ?? item.created_at)}>
                {relativeTime(item.updated_at ?? item.created_at)}
              </span>

              <span className="justify-self-end">
                <Menu>
                  <MenuTrigger asChild>
                    <Tooltip content="Row actions">
                      <IconButton label={`Actions for ${item.title}`} size="icon-sm" variant="ghost">
                        <MoreHorizontal className="size-4" />
                      </IconButton>
                    </Tooltip>
                  </MenuTrigger>
                  <MenuContent>
                    {trashed ? (
                      <>
                        <MenuItem icon={<Undo2 className="size-3.5" />} onSelect={() => onRestore?.(item)}>
                          Restore document
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem icon={<Trash2 className="size-3.5" />} danger onSelect={() => onDelete?.(item)}>
                          Delete permanently
                        </MenuItem>
                      </>
                    ) : (
                      <>
                        <MenuItem icon={<FileText className="size-3.5" />} onSelect={() => onOpen?.(item)}>
                          Preview chunks
                        </MenuItem>
                        <MenuItem
                          icon={<ExternalLink className="size-3.5" />}
                          disabled={!String(item.url ?? "").startsWith("http")}
                          onSelect={() => window.open(item.url, "_blank", "noopener")}
                        >
                          Open original page
                        </MenuItem>
                        <MenuItem icon={<RefreshCcw className="size-3.5" />} disabled={busy} onSelect={() => onReindex?.(item.id)}>
                          Re-chunk &amp; re-embed
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem icon={<TagIcon className="size-3.5" />} onSelect={() => onOpen?.(item, "tags")}>
                          Edit tags
                        </MenuItem>
                        {onToggleStar ? (
                          <MenuItem icon={<Star className="size-3.5" fill={item.starred ? "currentColor" : "none"} />} onSelect={() => onToggleStar(item)}>
                            {item.starred ? "Remove star" : "Star document"}
                          </MenuItem>
                        ) : null}
                        <MenuItem icon={<Folder className="size-3.5" />} onSelect={() => onOpen?.(item, "organize")}>
                          Collection &amp; star…
                        </MenuItem>
                        {onSetCollections ? (
                          <>
                            <MenuSub>
                              <MenuSubTrigger icon={<Copy className="size-3.5" />}>Copy to collection</MenuSubTrigger>
                              <MenuSubContent>
                                {collections.length ? (
                                  collections.map((collection) => {
                                    const ids = membershipsOf(item);
                                    const already = ids.includes(collection.id);
                                    return (
                                      <MenuItem
                                        key={collection.id}
                                        disabled={already}
                                        onSelect={() => onSetCollections(item, [...ids, collection.id])}
                                      >
                                        {already ? "✓ " : ""}
                                        {collection.name}
                                      </MenuItem>
                                    );
                                  })
                                ) : (
                                  <MenuItem disabled>No collections yet — create one in the rail</MenuItem>
                                )}
                              </MenuSubContent>
                            </MenuSub>
                            <MenuSub>
                              <MenuSubTrigger icon={<Move className="size-3.5" />}>Move to collection</MenuSubTrigger>
                              <MenuSubContent>
                                {collections.length ? (
                                  collections.map((collection) => {
                                    const ids = membershipsOf(item);
                                    const sole = ids.length === 1 && ids[0] === collection.id;
                                    return (
                                      <MenuItem
                                        key={collection.id}
                                        disabled={sole}
                                        onSelect={() => onSetCollections(item, [collection.id])}
                                      >
                                        {sole ? "✓ " : ""}
                                        {collection.name}
                                      </MenuItem>
                                    );
                                  })
                                ) : (
                                  <MenuItem disabled>No collections yet — create one in the rail</MenuItem>
                                )}
                              </MenuSubContent>
                            </MenuSub>
                          </>
                        ) : null}
                        <MenuItem icon={<Trash2 className="size-3.5" />} danger onSelect={() => onDelete?.(item)}>
                          {softDelete ? "Move to Trash" : "Delete permanently"}
                        </MenuItem>
                      </>
                    )}
                  </MenuContent>
                </Menu>
              </span>
            </li>
          );
        })}
      </ul>

      {total > items.length ? (
        <p className="px-3 py-2 text-center text-[12px] text-muted">
          Showing {items.length} of {fmtNumber(total)} matching documents
        </p>
      ) : null}
    </div>
  );
}

export default DocumentTable;
