/**
 * Retrieval / generation panel (spec §15 "wire up settings to the API").
 *
 * Two halves:
 *   - the knobs themselves, each showing the server default when overridden, with
 *     a one-click revert (the whole point of the sparse override bag in
 *     settingsStore: the backend config stays the source of truth);
 *   - a live "inspect retrieval" probe against `POST /api/chat/preview`, which
 *     returns the passages a question would actually use *without* paying for a
 *     generation. This is the tool that turns "the answer is wrong" into "the
 *     wrong passages were retrieved" in one click.
 */
import { useState } from "react";
import { RotateCcw, Search, Send } from "lucide-react";
import { toast } from "sonner";

import { chatApi } from "@/lib/api.js";
import { cn, duration, hostOf, number as fmtNumber } from "@/lib/format.js";
import { describeOverrides } from "@/lib/overrides.js";
import { errorMessage, useConfig, usePatchConversation } from "@/hooks/queries.js";
import { useSettings } from "@/store/settingsStore.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { OverrideControls } from "@/components/settings/OverrideControls.jsx";
import { Input } from "@/components/ui/Forms.jsx";
import { Modal, Tooltip } from "@/components/ui/Overlays.jsx";

export function RetrievalPanel({
  open,
  onOpenChange,
  conversation = null,
  question = "",
  scopedDocumentIds = [],
  scopedCollectionIds = [],
  scopedChunkIds = [],
}) {
  const config = useConfig().data;
  const overrides = useSettings((state) => state.overrides);
  const setOverride = useSettings((state) => state.setOverride);
  const clearOverrides = useSettings((state) => state.clearOverrides);
  const patchConversation = usePatchConversation(conversation?.id ?? "");

  const summary = describeOverrides(overrides, config);

  const [probe, setProbe] = useState(question);
  const [probing, setProbing] = useState(false);
  const [preview, setPreview] = useState(null);
  const [probeError, setProbeError] = useState("");

  const runProbe = async () => {
    const message = probe.trim();
    if (message.length < 3) {
      setProbeError("Type at least a few words to probe retrieval.");
      return;
    }
    setProbeError("");
    setProbing(true);
    try {
      const data = await chatApi.preview({
        message,
        // Chunk scope is the exact context and wins over every weaker scope.
        // Document and collection scope are both sent (the backend intersects them).
        ...(scopedChunkIds.length
          ? { chunk_ids: scopedChunkIds }
          : {
              ...(scopedDocumentIds.length ? { document_ids: scopedDocumentIds } : {}),
              ...(scopedCollectionIds.length ? { collection_ids: scopedCollectionIds } : {}),
            }),
        ...(Object.keys(overrides).length
          ? {
              retrieval: Object.fromEntries(
                Object.entries(overrides).filter(([key]) => ["top_k", "candidate_k", "hybrid", "rerank", "min_similarity", "max_chunks_per_document"].includes(key)),
              ),
            }
          : {}),
      });
      setPreview(data);
    } catch (error) {
      setPreview(null);
      setProbeError(errorMessage(error));
    } finally {
      setProbing(false);
    }
  };

  const applyToConversation = async () => {
    if (!conversation?.id) return;
    const body = {};
    for (const key of ["temperature", "max_tokens", "top_p", "system_prompt", "model"]) {
      if (overrides[key] !== undefined) body[key] = overrides[key];
    }
    const retrieval = {};
    if (overrides.hybrid !== undefined) retrieval.enable_hybrid_search = overrides.hybrid;
    if (overrides.rerank !== undefined) retrieval.enable_reranking = overrides.rerank;
    for (const key of ["top_k", "candidate_k", "min_similarity", "max_chunks_per_document"]) {
      if (overrides[key] !== undefined) retrieval[key] = overrides[key];
    }
    if (Object.keys(retrieval).length) body.retrieval_overrides = retrieval;
    try {
      await patchConversation.mutateAsync(body);
      toast.success("Applied to this conversation");
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title="Retrieval & generation"
      description="Overrides apply to the next question. Nothing is sent until you ask."
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={clearOverrides} icon={<RotateCcw className="size-3.5" />} disabled={!Object.keys(overrides).length}>
            Reset all to server defaults
          </Button>
          {conversation?.id ? (
            <Button variant="secondary" size="sm" onClick={applyToConversation} loading={patchConversation.isPending}>
              Pin to this conversation
            </Button>
          ) : null}
          <Button variant="primary" size="sm" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        {scopedDocumentIds.length || scopedChunkIds.length || summary ? (
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
            {summary ? <Badge tone="brand">{summary}</Badge> : null}
            {scopedChunkIds.length ? (
              <Badge tone="info">this thread is scoped to {scopedChunkIds.length} chunk(s) - exact context</Badge>
            ) : scopedDocumentIds.length ? (
              <Badge tone="info">this thread is scoped to {scopedDocumentIds.length} document(s)</Badge>
            ) : null}
          </div>
        ) : null}

        <OverrideControls config={config} overrides={overrides} onChange={setOverride} onReset={clearOverrides} />

        <section className="space-y-2 rounded-xl border border-line bg-surface-2/40 p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[12px] font-semibold tracking-wide text-muted uppercase">Inspect retrieval</h3>
            {preview ? (
              <span className="font-mono text-[11px] text-muted">
                {fmtNumber(preview.count)} hits · {preview.strategy} · {duration(preview.timing_ms?.total_ms)}
              </span>
            ) : null}
          </div>
          <p className="text-[11.5px] leading-relaxed text-muted">
            Runs the search only - no tokens spent - so you can see exactly which passages the model would be given.
          </p>
          <div className="flex items-center gap-2">
            <Input
              value={probe}
              onChange={(event) => setProbe(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && runProbe()}
              placeholder="Why does chunking use a 15% overlap?"
              aria-label="Probe question"
            />
            <Button variant="secondary" size="md" onClick={runProbe} loading={probing} icon={<Search className="size-3.5" />}>
              Probe
            </Button>
          </div>
          {probe?.length ? (
            <p className="text-[11px] text-muted">
              Tip: press <Send className="inline size-3 align-text-bottom" aria-hidden /> to send this as the actual question.
            </p>
          ) : null}
          {probeError ? <p className="text-[12px] text-[color:var(--danger)]">{probeError}</p> : null}

          {preview ? (
            <ol className="max-h-64 space-y-1.5 overflow-y-auto">
              {(preview.hits ?? []).map((hit, index) => (
                <li key={hit.chunk_id ?? index} className="rounded-lg border border-line bg-surface p-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <Badge tone="neutral" mono>
                      #{index + 1}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink" title={hit.title}>
                      {hit.title}
                    </span>
                    <Tooltip content={`vector ${hit.similarity?.toFixed?.(3) ?? "-"} · keyword ${hit.keyword_score?.toFixed?.(3) ?? "-"}`}>
                      <span className="font-mono text-muted">{fmtNumber(Math.round((hit.fused_score ?? 0) * 1000) / 1000)}</span>
                    </Tooltip>
                    <span className="font-mono text-muted">chunk {Number(hit.chunk_index ?? 0) + 1}</span>
                  </div>
                  <p className="mt-1 line-clamp-2 font-mono text-[11px] leading-snug break-words text-muted">{hit.snippet}</p>
                  <div className="mt-1 flex items-center gap-2 text-[10.5px] text-muted">
                    <span className="font-mono">{hostOf(hit.url)}</span>
                    {hit.matched_by?.length ? <span className="font-mono">{hit.matched_by.join(" + ")}</span> : null}
                    {hit.heading_path ? <span className="truncate">{hit.heading_path}</span> : null}
                  </div>
                </li>
              ))}
              {!preview.count ? (
                <li className="rounded-lg border border-dashed border-line px-2 py-3 text-center text-[12px] text-muted">
                  Nothing matched. Lower the similarity floor, enable hybrid search, or save the page you expected.
                </li>
              ) : null}
            </ol>
          ) : null}

          {preview?.context_preview ? (
            <details className={cn("rounded-lg border border-line bg-surface p-2")}>
              <summary className="cursor-pointer text-[11.5px] font-medium text-muted hover:text-ink">
                Context handed to the model ({fmtNumber(preview.context_chars)} chars)
              </summary>
              <pre className="mt-2 max-h-52 overflow-auto font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-ink-soft">
                {preview.context_preview}
              </pre>
            </details>
          ) : null}
        </section>
      </div>
    </Modal>
  );
}

export default RetrievalPanel;
