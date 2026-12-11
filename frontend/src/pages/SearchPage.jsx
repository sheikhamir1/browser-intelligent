/**
 * Retrieval lab (`/search`).
 *
 * A direct window onto `POST /api/search`, which is the half of a RAG system people
 * tune most and never get to see in a UI. Three things make it useful rather than
 * a curl alias:
 *   - side-by-side arm comparison (vector / keyword / both) with per-stage timings,
 *     so "hybrid is what saved this query" is visible;
 *   - scoping to the documents selected in the Library, and (more usually, once
 *     the corpus grows) to the collections they are filed into;
 *   - one click from a hit to the chunk in context, or to a grounded question
 *     about that document (which hands the text to Chat and sends it).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Braces, Check, FileText, Layers, MessageCircleQuestionMark, Search, Timer, WandSparkles, X } from "lucide-react";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";

import { searchApi } from "@/lib/api.js";
import { cn, duration, hostOf, number as fmtNumber, percent } from "@/lib/format.js";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { Card, CardHeader, CardBody, EmptyState, ErrorState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { Field, Input, Segmented, Slider, Switch } from "@/components/ui/Forms.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { Term } from "@/components/common/Term.jsx";
import { PanelHeader } from "@/components/layout/PanelHeader.jsx";
import { useConfig, useCollections, useDocumentList, errorMessage } from "@/hooks/queries.js";
import { useMediaQuery } from "@/hooks/useMediaQuery.js";
import { useDrawerStore, useScopeStore } from "@/store/uiStore.js";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@/lib/queryClient.js";

/** Persisted sizing for the results/scope split (wide screens only). */
const SEARCH_LAYOUT_ID = "browser-intelligence:search-layout";
const SCOPE_PANEL_ID = "search-scope";
/** The scope rail is a ~400px workspace: collections on top, documents below. */
const SCOPE_DEFAULT = "25rem";
const SCOPE_MIN = "15rem";
const SCOPE_MAX = "30rem";

// The API exposes exactly two arms to choose between (`SearchRequest.hybrid`): the
// keyword arm is always part of a hybrid search, so offering a third option the
// backend could not honour would be a lying control.
const STRATEGIES = [
  { value: "hybrid", label: "Hybrid" },
  { value: "vector", label: "Vector only" },
];

/** Colour-code which arm matched a chunk - the one fact that explains most ranking surprises. */
function MatchBadges({ matchedBy }) {
  const list = Array.isArray(matchedBy) ? matchedBy : matchedBy ? [matchedBy] : [];
  if (!list.length) return null;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {list.includes("vector") ? <Badge tone="brand">vector</Badge> : null}
      {list.includes("keyword") ? <Badge tone="info">keyword</Badge> : null}
      {list.includes("both") ? <Badge tone="ok">both arms</Badge> : null}
      {list
        .filter((value) => !["vector", "keyword", "both"].includes(value))
        .map((value) => (
          <Badge key={value} tone="neutral">
            {value}
          </Badge>
        ))}
    </span>
  );
}

export function SearchPage() {
  const navigate = useNavigate();
  const config = useConfig().data;
  const openAtChunk = useDrawerStore((state) => state.openAtChunk);
  const scope = useScopeStore((state) => state);
  const collections = useCollections();
  const recent = useDocumentList({ limit: 25, sort: "newest" });
  const [collectionQuery, setCollectionQuery] = useState("");
  const allCollections = collections.data?.items ?? [];
  const visibleCollections = allCollections.filter((collection) =>
    collection.name?.toLowerCase().includes(collectionQuery.trim().toLowerCase()),
  );

  const [query, setQuery] = useState("");
  const [strategy, setStrategy] = useState("hybrid");
  const [topK, setTopK] = useState(config?.retrieval?.top_k ?? 6);
  const [minSimilarity, setMinSimilarity] = useState(0);
  const [rerank, setRerank] = useState(true);
  const rerankDefaultApplied = useRef(false);
  const [hyde, setHyde] = useState(false);

  // Default Re-rank from the backend setting once config loads (on by default).
  useEffect(() => {
    if (rerankDefaultApplied.current || !config?.retrieval) return;
    rerankDefaultApplied.current = true;
    setRerank(Boolean(config.retrieval.rerank_enabled));
    setHyde(Boolean(config.retrieval.query_expansion_enabled));
  }, [config]);

  const [showPayload, setShowPayload] = useState(false);
  const [submitted, setSubmitted] = useState(null);

  const canSearch = query.trim().length >= 2;

  const buildPayload = useCallback(
    () => ({
      query: query.trim() || " ",
      top_k: topK,
      hybrid: strategy === "hybrid",
      rerank,
      hyde,
      ...(minSimilarity > 0 ? { min_similarity: minSimilarity } : {}),
      ...(scope.ids.length ? { documents: scope.ids } : {}),
      // Collection scope: the Library's filing target, one level above documents.
      // The backend intersects it with the document scope, so both can be active.
      ...(scope.collectionIds.length ? { collections: scope.collectionIds } : {}),
    }),
    [query, topK, strategy, rerank, hyde, minSimilarity, scope.ids, scope.collectionIds],
  );

  const previewPayload = buildPayload();

  const search = useQuery({
    queryKey: queryKeys.search(submitted),
    queryFn: () => searchApi.hybrid(submitted),
    enabled: Boolean(submitted),
    staleTime: 30_000,
    // Cached per payload: re-running the same query is instant, and the window
    // regaining focus must not silently re-spend an embedding + search round trip.
    refetchOnWindowFocus: false,
  });

  const hits = search.data?.hits ?? [];
  const timing = search.data?.timing_ms ?? {};

  const runNow = () => {
    if (!canSearch) return;
    const next = buildPayload();
    if (submitted && JSON.stringify(submitted) === JSON.stringify(next)) {
      void search.refetch();
      return;
    }
    setSubmitted(next);
  };

  /** A hit -> the descriptor `useScopeStore` keeps for chunk scope. */
  const chunkRef = (hit) => ({ id: hit.chunk_id, title: hit.title, chunkIndex: hit.chunk_index });

  /** Whole document (unchanged): retrieval searches every chunk of it. */
  const askAboutDocument = (hit) => {
    scope.setScope([hit.document_id], { [hit.document_id]: hit.title });
    navigate("/chat", {
      state: { question: `What does this document say about: ${hit.heading_path || hit.snippet.slice(0, 60)}?` },
    });
  };

  /**
   * Only this chunk: the backend uses the exact passage and skips ranking, so the
   * model cannot pull in the rest of the document. This is the distinction the
   * per-hit control had wrong before (it scoped to the document).
   */
  const askAboutChunk = (hit) => {
    scope.setChunkScope([chunkRef(hit)]);
    const topic = query.trim() || hit.heading_path || hit.snippet.slice(0, 60);
    navigate("/chat", {
      state: { question: `What does this passage (chunk ${Number(hit.chunk_index ?? 0) + 1}) say about: ${topic}?` },
    });
  };

  /** Multi-select path: every checked chunk, and only those, becomes the context. */
  const askAboutSelected = () => {
    const count = scope.chunkIds.length;
    if (!count) return;
    const topic = query.trim() || "the selected passages";
    navigate("/chat", {
      state: {
        question: `What do these ${count} selected passage${count === 1 ? "" : "s"} say about: ${topic}?`,
      },
    });
  };

  // --- Document scope as a resizable right panel (wide screens only) ---------
  const isWide = useMediaQuery("(min-width: 1280px)");
  const { defaultLayout: searchLayout, onLayoutChanged: saveSearchLayout } = useDefaultLayout({
    id: SEARCH_LAYOUT_ID,
    onlySaveAfterUserInteractions: true,
  });
  const scopePanel = usePanelRef();
  const [scopeOpen, setScopeOpen] = useState(true);

  const scopeVisible = isWide && scopeOpen;

  const onSearchLayoutChanged = useCallback(
    (layout, meta) => {
      saveSearchLayout(layout, meta);
      if (!meta?.isUserInteraction) return;
      setScopeOpen((layout[SCOPE_PANEL_ID] ?? 0) > 0);
    },
    [saveSearchLayout],
  );

  useLayoutEffect(() => {
    const panel = scopePanel.current;
    if (!panel) return;
    if (scopeVisible) {
      if (panel.isCollapsed()) panel.expand();
    } else if (!panel.isCollapsed()) {
      panel.collapse();
    }
  }, [scopeVisible, scopePanel]);

  const header = (
    <Header
      title="Retrieval lab"
      subtitle="Query the index directly: scores, timing and which arm matched, before the model is involved. Scope it with the collections panel on the right."
      actions={
        isWide ? (
          <Tooltip content={scopeOpen ? "Hide the scope panel" : "Show the scope panel"}>
            <IconButton label="Toggle scope panel" variant="ghost" onClick={() => setScopeOpen(!scopeOpen)}>
              <Layers className="size-4" />
            </IconButton>
          </Tooltip>
        ) : null
      }
    />
  );

  const scopeCount = (scope.collectionIds.length ? 1 : 0) + (scope.ids.length ? 1 : 0) + (scope.chunkIds.length ? 1 : 0);

  const scopeRail = (
    <aside className="rail-surface flex h-full min-h-0 w-full flex-col border-l border-line" aria-label="Search scope">
      <PanelHeader
        title="Scope"
        count={scope.ids.length ? scope.ids.length : undefined}
        actions={
          scopeCount ? (
            <button type="button" onClick={scope.clear} className="inline-flex items-center gap-1 text-[11px] text-muted hover:text-ink">
              <X className="size-3" aria-hidden /> clear
            </button>
          ) : (
            <span className="font-mono text-[11px] text-muted">all</span>
          )
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {/* Collections come first: with hundreds of saved pages, "which folder is
            this about?" is the question people actually have, and it is one click
            instead of hunting through pages. Select none = whole corpus. */}
        <div className="mb-3">
          <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted">Collections</p>
            {allCollections.length ? (
              <span className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="text-[11px] text-muted hover:text-ink"
                  onClick={() =>
                    scope.setCollectionScope(
                      allCollections.map((collection) => collection.id),
                      Object.fromEntries(allCollections.map((collection) => [collection.id, collection.name])),
                    )
                  }
                >
                  select all
                </button>
                <span className="text-muted">/</span>
                <button type="button" className="text-[11px] text-muted hover:text-ink" onClick={scope.clearCollections}>
                  unselect all
                </button>
              </span>
            ) : null}
          </div>
          {allCollections.length > 6 ? (
            <input
              type="text"
              value={collectionQuery}
              onChange={(event) => setCollectionQuery(event.target.value)}
              placeholder="Filter collections..."
              aria-label="Filter collections"
              className="mb-1.5 w-full rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] text-ink outline-none placeholder:text-muted/70 focus:border-[color:color-mix(in_oklab,var(--brand)_55%,transparent)]"
            />
          ) : null}
          <div className="max-h-[22rem] overflow-y-auto rounded-lg border border-line/60 p-1">
            {collections.isLoading ? (
              <SkeletonRows rows={3} />
            ) : collections.error ? (
              <ErrorState title="Could not list collections" error={errorMessage(collections.error)} onRetry={collections.refetch} />
            ) : !allCollections.length ? (
              <p className="px-1.5 py-2 text-[12px] leading-relaxed text-muted">
                No collections yet - create one in the Library's Collections panel.
              </p>
            ) : (
              <ul className="space-y-0.5">
                {visibleCollections.map((collection) => {
                  const checked = scope.collectionIds.includes(collection.id);
                  return (
                    <li key={collection.id}>
                      <button
                        type="button"
                        onClick={() => scope.toggleCollection(collection.id, collection.name)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors",
                          checked
                            ? "bg-[color:color-mix(in_oklab,var(--brand)_12%,transparent)] text-ink"
                            : "text-ink-soft hover:bg-surface-2 hover:text-ink",
                        )}
                      >
                        <span
                          className={cn(
                            "grid size-4 shrink-0 place-items-center rounded border",
                            checked ? "border-[color:var(--brand)] bg-[color:var(--brand)] text-accent-ink" : "border-line",
                          )}
                        >
                          {checked ? <Check className="size-3" aria-hidden /> : null}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{collection.name}</span>
                        <span className="shrink-0 font-mono text-[11px] text-muted">{collection.document_count ?? 0}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <p className="mb-2 px-0.5 text-[11px] leading-relaxed text-muted">
          Then pick documents to narrow it further. An empty scope searches the whole corpus.
        </p>
        {recent.isLoading ? (
          <SkeletonRows rows={5} />
        ) : recent.error ? (
          <ErrorState title="Could not list documents" error={errorMessage(recent.error)} onRetry={recent.refetch} />
        ) : !recent.data?.items?.length ? (
          <p className="px-0.5 text-[12px] text-muted">No documents saved yet.</p>
        ) : (
          <ul className="space-y-0.5">
            {recent.data.items.map((item) => {
              const checked = scope.ids.includes(item.id);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => scope.toggle(item.id, item.title)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] transition-colors",
                      checked
                        ? "bg-[color:color-mix(in_oklab,var(--brand)_12%,transparent)] text-ink"
                        : "text-ink-soft hover:bg-surface-2 hover:text-ink",
                    )}
                  >
                    <span
                      className={cn(
                        "grid size-4 shrink-0 place-items-center rounded border",
                        checked ? "border-[color:var(--brand)] bg-[color:var(--brand)] text-accent-ink" : "border-line",
                      )}
                    >
                      {checked ? <Check className="size-3" aria-hidden /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{item.title || "Untitled"}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );

  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto w-full max-w-[1100px] space-y-4">
          <Card>
            <CardBody className="space-y-3">
              {/* The button must align with the *input*, not with the whole Field.
                  Field renders label + input + hint, so `items-end` was aligning
                  the button to the hint's baseline - 25px below the input, which
                  read as a misaligned control. The hint now sits under the row
                  instead, so both the input and the button (both 38px) share one
                  bottom edge at any width. */}
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[14rem] flex-1">
                  <Field label="Query" htmlFor="lab-query">
                    <Input
                      id="lab-query"
                      autoFocus
                      value={query}
                      placeholder="how does the chunker decide boundaries"
                      onChange={(event) => setQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        runNow();
                      }}
                    />
                  </Field>
                </div>
                <Button variant="primary" size="md" icon={<Search className="size-4" />} onClick={runNow} disabled={!canSearch} loading={search.isFetching}>
                  Search
                </Button>
              </div>
              <p className="text-[12px] leading-relaxed text-muted">
                Typing does not search. Press Search or Enter to run this query.
              </p>

              {/* Four peer controls, so they must share one label style and one
                  vertical rhythm. The sliders already render their own label at
                  12.5px/ink-soft, so the Strategy and Re-rank columns match
                  that exactly instead of each inventing its own heading size. */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1.5">
                  <p className="text-[12.5px] font-medium text-ink-soft">Strategy</p>
                  <Segmented value={strategy} onValueChange={setStrategy} items={STRATEGIES} aria-label="Search strategy" />
                </div>
                <Slider label={<Term term="topk">top_k</Term>} value={topK} min={1} max={25} step={1} onValueChange={setTopK} hint="Results requested from the API" />
                <Slider
                  label={<Term term="similarityFloor">Similarity floor</Term>}
                  value={minSimilarity}
                  min={0}
                  max={0.8}
                  step={0.05}
                  format={(value) => Number(value).toFixed(2)}
                  onValueChange={setMinSimilarity}
                  hint="Filter weak vector matches (0 = off)"
                />
                {/* Same anatomy as the two sliders beside it: a plain label row,
                    then the control. Putting the switch *in* the label row made
                    that row 22px tall while its neighbours were 19px, so the
                    fourth heading sat 2px low and the row never lined up. */}
                <div className="space-y-1.5">
                  <p className="text-[12.5px] font-medium text-ink-soft"><Term term="reranker">Re-rank</Term></p>
                  <div className="flex h-5 items-center justify-between gap-2">
                    <Switch
                      bare
                      label="Re-rank"
                      title="Use the configured local cross-encoder, or LLM listwise reranking when no local model is set"
                      checked={rerank}
                      onCheckedChange={setRerank}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPayload((value) => !value)}
                      className="inline-flex items-center gap-1 text-[12px] text-muted hover:text-ink"
                    >
                      <Braces className="size-3" aria-hidden /> {showPayload ? "hide" : "show"} payload
                    </button>
                  </div>
                </div>
              </div>

              <div className="rounded-lg border border-line bg-surface-2/60 px-3 py-2">
                <Switch
                  label={<Term term="hyde">HyDE expansion</Term>}
                  description="Embed a hypothetical answer instead of the query (extra model call, opt-in)"
                  checked={hyde}
                  onCheckedChange={setHyde}
                />
              </div>

              {showPayload ? (
                <pre className="overflow-x-auto rounded-lg border border-line bg-surface-2 p-2.5 font-mono text-[11px] leading-relaxed text-ink-soft">
                  POST /api/search {"->"} {JSON.stringify(submitted ?? previewPayload)}
                </pre>
              ) : null}
            </CardBody>
          </Card>

          {scope.collectionIds.length ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-[color:color-mix(in_oklab,var(--brand)_7%,transparent)] px-3 py-2 text-[12.5px]">
              <Badge tone="brand">
                <Layers className="size-3" aria-hidden /> scoped to {scope.collectionIds.length} collection
                {scope.collectionIds.length === 1 ? "" : "s"}
              </Badge>
              <span className="min-w-0 flex-1 truncate text-muted">
                {scope.collectionIds
                  .slice(0, 3)
                  .map((id) => scope.collectionNames[id] ?? id.slice(0, 8))
                  .join(" · ")}
                {scope.collectionIds.length > 3 ? ` +${scope.collectionIds.length - 3} more` : ""}
              </span>
              <Button size="sm" variant="ghost" onClick={scope.clearCollections}>
                Clear collections
              </Button>
            </div>
          ) : null}

          {scope.ids.length ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-[color:color-mix(in_oklab,var(--brand)_7%,transparent)] px-3 py-2 text-[12.5px]">
              <Badge tone="brand">
                <Layers className="size-3" aria-hidden /> scoped to {scope.ids.length} document(s)
              </Badge>
              <span className="min-w-0 flex-1 truncate text-muted">
                {[...scope.ids].slice(0, 3).map((id) => scope.titles[id] ?? id.slice(0, 8)).join(" · ")}
                {scope.ids.length > 3 ? ` +${scope.ids.length - 3} more` : ""}
              </span>
              <Button size="sm" variant="ghost" onClick={scope.clear}>
                Clear scope
              </Button>
            </div>
          ) : null}

          {scope.chunkIds.length ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-[color:color-mix(in_oklab,var(--brand)_7%,transparent)] px-3 py-2 text-[12.5px]">
              <Badge tone="brand">
                <Check className="size-3" aria-hidden /> {scope.chunkIds.length} chunk{scope.chunkIds.length === 1 ? "" : "s"} selected
              </Badge>
              <span className="min-w-0 flex-1 truncate text-muted">
                {scope.chunkIds
                  .slice(0, 3)
                  .map((id) => {
                    const label = scope.chunkLabels[id];
                    return label ? `${label.title} · chunk ${Number(label.chunkIndex ?? 0) + 1}` : id.slice(0, 8);
                  })
                  .join(" · ")}
                {scope.chunkIds.length > 3 ? ` +${scope.chunkIds.length - 3} more` : ""}
                <span className="text-ink-soft"> - only these go to the model.</span>
              </span>
              <Button size="sm" variant="secondary" onClick={askAboutSelected} icon={<MessageCircleQuestionMark className="size-3.5" />}>
                Ask about selected
              </Button>
              <Button size="sm" variant="ghost" onClick={scope.clearChunks}>
                Clear
              </Button>
            </div>
          ) : null}

          {search.data ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-line bg-surface px-3 py-2 font-mono text-[11.5px] text-muted">
              <span className="inline-flex items-center gap-1.5 text-ink">
                <WandSparkles className="size-3.5 text-[color:var(--brand)]" aria-hidden />
                {fmtNumber(search.data.count)} hit(s)
              </span>
              <span>strategy {search.data.strategy}</span>
              <span className="inline-flex items-center gap-1">
                <Timer className="size-3" aria-hidden /> {duration(timing.total_ms)} total
              </span>
              {Object.entries(timing)
                .filter(([key, value]) => key !== "total_ms" && Number.isFinite(value) && value > 0)
                .map(([key, value]) => (
                  <span key={key}>
                    {key.replace("_ms", "")} {Math.round(value)}ms
                  </span>
                ))}
              {search.data.effective_query && search.data.effective_query !== search.data.query ? (
                <span className="text-[color:var(--brand)]">rewritten: “{search.data.effective_query}”</span>
              ) : null}
            </div>
          ) : null}

          {(search.data?.notes ?? []).length ? (
            <ul className="space-y-1">
              {search.data.notes.map((note) => (
                <li
                  key={note}
                  className="flex items-start gap-2 rounded-lg border border-[color:color-mix(in_oklab,var(--warn)_30%,transparent)] bg-[color:var(--warn-soft)] px-2.5 py-1.5 text-[12px] text-ink-soft"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-[color:var(--warn)]" aria-hidden />
                  {note}
                </li>
              ))}
            </ul>
          ) : null}

          <Card>
            <CardHeader
              title={submitted ? "Matches" : "Search the index"}
              subtitle={
                hits.length
                  ? `Ranked by fused score; the bar shows each arm's contribution.`
                  : submitted
                    ? "Vector recall from pgvector, keyword recall from Postgres full-text, merged with reciprocal rank fusion."
                    : "Type a query and press Search."
              }
              icon={<Search className="size-4" aria-hidden />}
              actions={
                recent.data?.items?.length ? (
                  <div className="hidden items-center gap-1 sm:flex">
                    <span className="text-[11px] text-muted">try:</span>
                    {recent.data.items.slice(0, 2).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setQuery((item.title ?? "").split(" ").slice(0, 4).join(" "))}
                        className="max-w-[16ch] truncate rounded-md border border-line px-1.5 py-0.5 text-[11px] text-muted hover:text-ink"
                        title={item.title}
                      >
                        {item.title}
                      </button>
                    ))}
                  </div>
                ) : null
              }
            />
            <CardBody>
              {!submitted ? (
                <EmptyState
                  icon={Search}
                  title="No search yet"
                  description="Type at least two characters, then press Search or Enter. Results are cached per payload, so re-running the same one is instant."
                />
              ) : search.isFetching && !hits.length ? (
                <SkeletonRows rows={4} />
              ) : search.error ? (
                <ErrorState title="Search failed" error={errorMessage(search.error)} onRetry={runNow} />
              ) : !hits.length ? (
                <EmptyState
                  icon={Search}
                  title="Nothing matched"
                  description={
                    strategy === "vector"
                      ? "No chunk cleared the similarity floor with pure vector search. Try Hybrid - the keyword arm catches exact terms, IDs and code that embeddings miss."
                      : "Nothing matched at all. Lower the floor, widen top_k, clear the document scope, or save the page you expected to be here."
                  }
                />
              ) : (
                <ol className="space-y-2">
                  {hits.map((hit, index) => (
                    <li key={`${hit.chunk_id}-${index}`} className="rounded-xl border border-line bg-surface-2/30 p-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="checkbox"
                          checked={scope.chunkIds.includes(hit.chunk_id)}
                          onChange={() => scope.toggleChunk(chunkRef(hit))}
                          aria-label={`Select chunk ${Number(hit.chunk_index ?? 0) + 1}`}
                          title="Select this chunk to send only it to the AI"
                          className="size-4 shrink-0 cursor-pointer accent-[var(--brand)]"
                        />
                        <span className="grid size-5 place-items-center rounded-md border border-line bg-surface font-mono text-[11px] font-semibold text-ink-soft">
                          {hit.rank ?? index + 1}
                        </span>
                        <button
                          type="button"
                          onClick={() => openAtChunk(hit.document_id, hit.chunk_index)}
                          className="min-w-0 flex-1 truncate text-left text-[13.5px] font-medium text-ink hover:text-[color:var(--brand)]"
                          title="Open this document at the matched chunk"
                        >
                          {hit.title}
                        </button>
                        {/* The chunk number is the most specific thing on this
                            card, so it is a control in its own right: clicking it
                            jumps straight to that chunk instead of making the
                            user find it among 74 in the drawer. */}
                        <button
                          type="button"
                          onClick={() => openAtChunk(hit.document_id, hit.chunk_index)}
                          className="rounded-md px-1 py-0.5 font-mono text-[11px] text-muted transition-colors hover:bg-surface-3 hover:text-[color:var(--brand)]"
                          title={`Open chunk ${Number(hit.chunk_index ?? 0) + 1} in the document`}
                          aria-label={`Open chunk ${Number(hit.chunk_index ?? 0) + 1}`}
                        >
                          chunk {Number(hit.chunk_index ?? 0) + 1}
                        </button>
                        <MatchBadges matchedBy={hit.matched_by} />
                      </div>

                      {hit.heading_path ? (
                        <p className="mt-1 truncate font-mono text-[10.5px] text-muted" title={hit.heading_path}>
                          {hit.heading_path}
                        </p>
                      ) : null}

                      <p className="mt-1.5 rounded-lg border-l-2 border-line bg-surface px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap text-ink-soft">
                        {hit.snippet}
                      </p>

                      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5">
                        <span className="flex items-center gap-1.5 text-[11px] text-muted" title="Cosine similarity between query and chunk (0–1; higher is closer)">
                          <span className="tracking-wide uppercase">vector</span>
                          <span className="relative h-1 w-16 overflow-hidden rounded-full bg-surface-3">
                            <span className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${Math.max(4, (hit.similarity ?? 0) * 100)}%` }} />
                          </span>
                          <span className="font-mono tabular-nums">{percent(hit.similarity)}</span>
                        </span>
                        <span className="flex items-center gap-1.5 text-[11px] text-muted" title="Keyword (full-text) match strength relative to the strongest keyword hit">
                          <span className="tracking-wide uppercase">keyword</span>
                          <span className="relative h-1 w-16 overflow-hidden rounded-full bg-surface-3">
                            <span className="absolute inset-y-0 left-0 rounded-full bg-[color:var(--info)]" style={{ width: `${Math.max(4, Math.min(100, (hit.keyword_score ?? 0) * 100))}%` }} />
                          </span>
                          <span className="font-mono tabular-nums">{Number(hit.keyword_score ?? 0).toFixed(3)}</span>
                        </span>
                        {Number.isFinite(hit.fused_score) ? (
                          <span className="font-mono text-[11px] text-muted" title="Reciprocal-rank fusion score — ranking only, not a probability">
                            fused {hit.fused_score.toFixed(4)}
                          </span>
                        ) : null}
                        {Number.isFinite(hit.rerank_score) ? (
                          <Badge tone="warn" title="Cross-encoder rerank logit (higher ranks first; scale depends on the reranker)">
                            rerank {hit.rerank_score.toFixed(2)}
                          </Badge>
                        ) : null}
                        <span className="ms-auto flex items-center gap-1">
                          <Tooltip content="Ask about only this chunk (the rest of the document is not sent)">
                            <IconButton label="Ask about this chunk" size="icon-sm" variant="ghost" onClick={() => askAboutChunk(hit)}>
                              <MessageCircleQuestionMark className="size-3.5" />
                            </IconButton>
                          </Tooltip>
                          <Tooltip content="Ask about the whole document">
                            <IconButton label="Ask about this document" size="icon-sm" variant="ghost" onClick={() => askAboutDocument(hit)}>
                              <FileText className="size-3.5" />
                            </IconButton>
                          </Tooltip>
                          {String(hit.url ?? "").startsWith("http") ? (
                            <Tooltip content="Open the original page">
                              <IconButton label="Open original page" size="icon-sm" variant="ghost" onClick={() => window.open(hit.url, "_blank", "noopener")}>
                                <span className="font-mono text-[10px]">{hostOf(hit.url).slice(0, 3)}</span>
                              </IconButton>
                            </Tooltip>
                          ) : null}
                        </span>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </CardBody>
          </Card>
        </div>
      </div>
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {isWide ? (
        <Group
          id={SEARCH_LAYOUT_ID}
          orientation="horizontal"
          defaultLayout={searchLayout}
          onLayoutChanged={onSearchLayoutChanged}
        >
          <Panel id="lab" className="flex min-h-0 w-full flex-col">
            {header}
            {body}
          </Panel>

          <Separator aria-label="Resize scope panel" className="separator" />

          <Panel
            id={SCOPE_PANEL_ID}
            panelRef={scopePanel}
            className="flex min-h-0 w-full flex-col"
            defaultSize={SCOPE_DEFAULT}
            minSize={SCOPE_MIN}
            maxSize={SCOPE_MAX}
            collapsible
            collapsedSize="0rem"
          >
            {scopeRail}
          </Panel>
        </Group>
      ) : (
        <>
          {header}
          {body}
        </>
      )}
    </div>
  );
}

export default SearchPage;
