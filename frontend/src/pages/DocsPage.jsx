/**
 * Docs dock (F-UX-17): the repository's own Markdown spec, readable in the app.
 *
 * A developer can read README / STARTUP / tracker / future / SECURITY without
 * leaving the UI. Layout copies the Library's facets rail: a resizable,
 * collapsible file list on wide screens (persisted via `useDefaultLayout`), and a
 * plain dropdown + full-width content on narrow ones.
 *
 * Data comes from `GET /api/docs` (list) and `GET /api/docs/{name}` (content),
 * served straight from the repo root by the backend - no data model change.
 */
import { useSearchParams } from "react-router-dom";
import { useEffect, useMemo, useState } from "react";
import { BookOpen, ChevronRight, FileText, RefreshCcw } from "lucide-react";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";

import { cn } from "@/lib/format.js";
import { IconButton } from "@/components/ui/Button.jsx";
import { EmptyState, ErrorState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { Select } from "@/components/ui/Forms.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { PanelHeader } from "@/components/layout/PanelHeader.jsx";
import { Markdown } from "@/components/common/Markdown.jsx";
import { useMediaQuery } from "@/hooks/useMediaQuery.js";
import { useDoc, useDocsList } from "@/hooks/queries.js";

const DOCS_LAYOUT_ID = "browser-intelligence:docs-layout";
const RAIL_PANEL_ID = "docs-rail";
const RAIL_DEFAULT = "16rem";
const RAIL_MIN = "13rem";
const RAIL_MAX = "26rem";

export function DocsPage() {
  const list = useDocsList();
  const items = useMemo(() => list.data?.items ?? [], [list.data]);

  const [selected, setSelected] = useState("");
  const [searchParams] = useSearchParams();
  // Default to the first file once the list arrives (README is first by design),
  // unless the URL names one (?doc=MODELS.md - the Settings Models card links here).
  useEffect(() => {
    if (selected || !items.length) return;
    const requested = searchParams.get("doc");
    setSelected(items.some((item) => item.name === requested) ? requested : items[0].name);
  }, [items, selected, searchParams]);

  const doc = useDoc(selected);
  const active = items.find((item) => item.name === selected) ?? null;

  // --- File list as a resizable right-rail (wide screens only) --------------
  const isWide = useMediaQuery("(min-width: 1024px)");
  const { defaultLayout, onLayoutChanged: saveLayout } = useDefaultLayout({
    id: DOCS_LAYOUT_ID,
    onlySaveAfterUserInteractions: true,
  });
  const railPanel = usePanelRef();
  const [railOpen, setRailOpen] = useState(true);
  const railVisible = isWide && railOpen && items.length > 0;

  const onDocsLayoutChanged = (layout, meta) => {
    saveLayout(layout, meta);
    if (!meta?.isUserInteraction) return;
    setRailOpen((layout[RAIL_PANEL_ID] ?? 0) > 0);
  };

  useEffect(() => {
    const panel = railPanel.current;
    if (!panel) return;
    if (railVisible) {
      if (panel.isCollapsed()) panel.expand();
    } else if (!panel.isCollapsed()) {
      panel.collapse();
    }
  }, [railVisible, railPanel]);

  const header = (
    <Header
      title="Docs"
      subtitle="The repository's own spec — README, roadmap, tracker and security model, readable here."
      actions={
        <>
          {isWide && items.length ? (
            <Tooltip content={railOpen ? "Hide the file list" : "Show the file list"}>
              <IconButton
                label="Toggle file list"
                variant="ghost"
                className={railOpen ? "" : "text-muted"}
                onClick={() => setRailOpen(!railOpen)}
              >
                <BookOpen className="size-4" />
              </IconButton>
            </Tooltip>
          ) : null}
          <Tooltip content="Re-read the file list from the repo">
            <IconButton label="Refresh docs" variant="ghost" onClick={() => list.refetch()}>
              <RefreshCcw className={cn("size-4", list.isFetching && "animate-spin")} aria-hidden />
            </IconButton>
          </Tooltip>
        </>
      }
    />
  );

  const rail = (
    <aside className="rail-surface flex h-full min-h-0 w-full flex-col border-l border-line" aria-label="Documentation files">
      <PanelHeader title="Files" count={items.length} />
      <nav className="min-h-0 flex-1 overflow-y-auto p-2">
        {items.map((item) => {
          const isActive = item.name === selected;
          return (
            <button
              key={item.name}
              type="button"
              onClick={() => setSelected(item.name)}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "mb-1 flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors",
                isActive ? "bg-[color:color-mix(in_oklab,var(--brand)_12%,transparent)] text-ink" : "text-ink-soft hover:bg-surface-2",
              )}
            >
              <FileText className={cn("mt-0.5 size-4 shrink-0", isActive ? "text-[color:var(--brand)]" : "text-muted")} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-[12px] font-medium">{item.name}</span>
                {item.blurb ? <span className="mt-0.5 line-clamp-2 block text-[11px] leading-snug text-muted">{item.blurb}</span> : null}
              </span>
              {isActive ? <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden /> : null}
            </button>
          );
        })}
      </nav>
    </aside>
  );

  const content = () => {
    if (list.isLoading) {
      return (
        <div className="p-4">
          <SkeletonRows rows={8} />
        </div>
      );
    }
    if (list.error) {
      return <ErrorState title="The docs could not be loaded" error={list.error?.message} onRetry={list.refetch} />;
    }
    if (!items.length) {
      return (
        <EmptyState
          icon={BookOpen}
          title="No Markdown documents found"
          description="The Docs dock reads the repository's root .md files (README, MODELS, STARTUP, tracker, future, SECURITY). None were found in this deployment's docs directory."
        />
      );
    }
    if (!selected) return null;

    return (
      <article className="mx-auto w-full max-w-[1440px] px-5 py-6 sm:px-8 lg:px-10">
        <div className="mb-3 flex items-center gap-2 text-[12px] text-muted">
          <FileText className="size-3.5" aria-hidden />
          <span className="font-mono">{active?.name ?? selected}</span>
        </div>
        {doc.isLoading ? (
          <SkeletonRows rows={8} />
        ) : doc.error ? (
          <ErrorState title="This document could not be read" error={doc.error?.message} onRetry={doc.refetch} />
        ) : (
          <Markdown content={doc.data?.content ?? ""} size="base" />
        )}
      </article>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header}
      {isWide ? (
        <Group id={DOCS_LAYOUT_ID} orientation="horizontal" defaultLayout={defaultLayout} onLayoutChanged={onDocsLayoutChanged}>
          <Panel id="docs-main" className="flex min-h-0 w-full flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto scroll-smooth">{content()}</div>
          </Panel>

          <Separator aria-label="Resize the file list" className="separator" />

          <Panel
            id={RAIL_PANEL_ID}
            panelRef={railPanel}
            className="flex min-h-0 w-full flex-col"
            defaultSize={RAIL_DEFAULT}
            minSize={RAIL_MIN}
            maxSize={RAIL_MAX}
            collapsible
            collapsedSize="0rem"
          >
            {rail}
          </Panel>
        </Group>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {items.length ? (
            <div className="border-b border-line px-3 py-2.5">
              <Select value={selected} onChange={(event) => setSelected(event.target.value)} aria-label="Choose a document" className="w-full sm:w-72">
                {items.map((item) => (
                  <option key={item.name} value={item.name}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </div>
          ) : null}
          <div className="min-h-0 flex-1 overflow-y-auto scroll-smooth">{content()}</div>
        </div>
      )}
    </div>
  );
}

export default DocsPage;