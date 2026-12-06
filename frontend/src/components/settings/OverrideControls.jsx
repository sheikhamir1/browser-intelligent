/**
 * The retrieval/generation override controls, shared by two surfaces:
 * the chat "Retrieval & generation" modal and the Settings page.
 *
 * Duplicated controls drift; one component means the chat popover and Settings
 * cannot disagree about what `top_k` does or how the floor is spelled. Every
 * control shows the *server* default and offers "revert", because these are
 * overrides, not copies: leaving them untouched means the backend stays the
 * source of truth (`/api/config`), so a server-side default change reaches the UI
 * without a migration.
 */
import { RotateCcw } from "lucide-react";

import { resolveValues } from "@/lib/overrides.js";
import { Badge, IconButton } from "@/components/ui/Button.jsx";
import { Field, Input, Slider, Switch, Textarea } from "@/components/ui/Forms.jsx";

function Row({ children, configDefault, value, onRevert }) {
  const overridden = value !== configDefault;
  return (
    <div className="rounded-xl border border-line bg-surface-2/50 p-2.5">
      {children}
      <div className="mt-1.5 flex items-center justify-between gap-2">
        <span className="truncate font-mono text-[11px] text-muted">
          server default {typeof configDefault === "boolean" ? (configDefault ? "on" : "off") : String(configDefault)}
        </span>
        {overridden ? (
          <button type="button" onClick={onRevert} className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[color:var(--brand)] hover:underline">
            <RotateCcw className="size-3" aria-hidden /> revert
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * @param {{config?: object, overrides: object, onChange: (key:string, value:any)=>void,
 *          onReset?: ()=>void, showGeneration?: boolean, dense?: boolean}} props
 */
export function OverrideControls({ config, overrides = {}, onChange, onReset, showGeneration = true, dense = false }) {
  const values = resolveValues({ config, overrides });
  const retrieval = config?.retrieval ?? {};
  const llm = config?.llm ?? {};
  const activeCount = Object.keys(overrides).length;

  return (
    <div className={dense ? "space-y-3" : "space-y-5"}>
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
        <span className="text-[11px] font-semibold tracking-wide uppercase">Overrides</span>
        {activeCount ? <Badge tone="brand">{activeCount} active</Badge> : <Badge tone="neutral">none - using server defaults</Badge>}
        {onReset ? (
          <button
            type="button"
            onClick={onReset}
            disabled={!activeCount}
            className="ms-auto inline-flex items-center gap-1 text-[12px] text-[color:var(--brand)] hover:underline disabled:text-muted disabled:no-underline"
          >
            <RotateCcw className="size-3" aria-hidden /> reset all
          </button>
        ) : null}
      </div>

      <section className="grid gap-2.5 sm:grid-cols-2">
        <Row configDefault={retrieval.top_k ?? 6} value={values.top_k} onRevert={() => onChange("top_k", undefined)}>
          <Slider
            label="Passages used (top_k)"
            hint="More context, more latency, higher chance of drifting off-topic."
            value={values.top_k}
            min={1}
            max={20}
            step={1}
            onValueChange={(value) => onChange("top_k", value)}
          />
        </Row>
        <Row configDefault={retrieval.candidate_k ?? 25} value={values.candidate_k} onRevert={() => onChange("candidate_k", undefined)}>
          <Slider
            label="Candidates per arm"
            hint="Recall pool for each search arm before fusion."
            value={values.candidate_k}
            min={5}
            max={100}
            step={5}
            onValueChange={(value) => onChange("candidate_k", value)}
          />
        </Row>
        <Row configDefault={retrieval.min_similarity ?? 0.2} value={values.min_similarity} onRevert={() => onChange("min_similarity", undefined)}>
          <Slider
            label="Similarity floor"
            hint="Raise it to reject weak matches; keep it low with hybrid search."
            value={values.min_similarity}
            min={0}
            max={0.9}
            step={0.05}
            format={(value) => Number(value).toFixed(2)}
            onValueChange={(value) => onChange("min_similarity", value)}
          />
        </Row>
        <Row
          configDefault={retrieval.max_chunks_per_document ?? 2}
          value={values.max_chunks_per_document}
          onRevert={() => onChange("max_chunks_per_document", undefined)}
        >
          <Slider
            label="Max chunks per document"
            hint="Diversity cap so one long page cannot dominate the context."
            value={values.max_chunks_per_document}
            min={1}
            max={6}
            step={1}
            onValueChange={(value) => onChange("max_chunks_per_document", value)}
          />
        </Row>
      </section>

      <section className="grid gap-3 rounded-xl border border-line bg-surface-2/40 p-3 sm:grid-cols-3">
        <Row configDefault={retrieval.hybrid_enabled ?? true} value={values.hybrid} onRevert={() => onChange("hybrid", undefined)}>
          <Switch
            label="Hybrid search"
            description="pgvector + Postgres full-text, fused with RRF"
            checked={Boolean(values.hybrid)}
            onCheckedChange={(value) => onChange("hybrid", value)}
          />
        </Row>
        <Row configDefault={retrieval.rerank_enabled ?? false} value={values.rerank} onRevert={() => onChange("rerank", undefined)}>
          <Switch
            label="LLM re-rank"
            description="One extra model call to order the candidates"
            checked={Boolean(values.rerank)}
            onCheckedChange={(value) => onChange("rerank", value)}
          />
        </Row>
        <Row configDefault={retrieval.query_rewrite_enabled ?? true} value={values.rewrite_query} onRevert={() => onChange("rewrite_query", undefined)}>
          <Switch
            label="Query rewrite"
            description="Turn follow-ups into standalone questions"
            checked={Boolean(values.rewrite_query)}
            onCheckedChange={(value) => onChange("rewrite_query", value)}
          />
        </Row>
        <Row configDefault={retrieval.query_expansion_enabled ?? false} value={values.hyde} onRevert={() => onChange("hyde", undefined)}>
          <Switch
            label="HyDE expansion"
            description="Embed a hypothetical answer instead of the question (extra model call)"
            checked={Boolean(values.hyde)}
            onCheckedChange={(value) => onChange("hyde", value)}
          />
        </Row>
      </section>

      {showGeneration ? (
        <section className="space-y-3 border-t border-line pt-3">
          <h3 className="text-[11px] font-semibold tracking-wide text-muted uppercase">Generation</h3>
          <div className="grid gap-2.5 sm:grid-cols-3">
            <Row configDefault={llm.temperature ?? 0.2} value={values.temperature} onRevert={() => onChange("temperature", undefined)}>
              <Slider
                label="Temperature"
                value={values.temperature}
                min={0}
                max={1}
                step={0.05}
                format={(value) => Number(value).toFixed(2)}
                onValueChange={(value) => onChange("temperature", value)}
              />
            </Row>
            <Row configDefault={llm.top_p ?? 0.95} value={values.top_p} onRevert={() => onChange("top_p", undefined)}>
              <Slider
                label="Top-p"
                value={values.top_p}
                min={0.1}
                max={1}
                step={0.05}
                format={(value) => Number(value).toFixed(2)}
                onValueChange={(value) => onChange("top_p", value)}
              />
            </Row>
            <Row configDefault={llm.max_tokens ?? 2048} value={values.max_tokens} onRevert={() => onChange("max_tokens", undefined)}>
              <Slider
                label="Max answer tokens"
                value={values.max_tokens}
                min={256}
                max={8192}
                step={256}
                onValueChange={(value) => onChange("max_tokens", value)}
              />
            </Row>
          </div>

          <Field
            label="Model"
            htmlFor="override-model"
            // The name comes from /api/config, which reports the ACTIVE arm - a Gemini
            // model name here would be a lie on a local deployment, and a pinned value
            // is handed straight to that provider, so only its own model names work.
            hint={`The server uses ${llm.model ?? "the configured model"} (${llm.provider ?? "server default"}). Anything typed here is stored per conversation when you pin it, and must be a model that provider knows.`}
          >
            <div className="flex items-center gap-2">
              <Input
                id="override-model"
                value={overrides.model ?? ""}
                placeholder={llm.model ?? ""}
                onChange={(event) => onChange("model", event.target.value.trim() || undefined)}
              />
              {overrides.model ? (
                <IconButton label="Use server model" variant="ghost" onClick={() => onChange("model", undefined)}>
                  <RotateCcw className="size-3.5" />
                </IconButton>
              ) : null}
            </div>
          </Field>

          <Field
            label="System prompt"
            htmlFor="override-system-prompt"
            hint="Stored per conversation. Empty means the backend's grounded-answer prompt."
          >
            <Textarea
              id="override-system-prompt"
              rows={dense ? 3 : 4}
              value={overrides.system_prompt ?? ""}
              placeholder="Answer only from the provided passages..."
              onChange={(event) => onChange("system_prompt", event.target.value || undefined)}
              className="font-mono text-[12px]"
            />
          </Field>
        </section>
      ) : null}
    </div>
  );
}

export default OverrideControls;
