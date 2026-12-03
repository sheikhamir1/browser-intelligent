/**
 * Model picker: which model answers, which one embeds, which one reranks.
 *
 * The options are NOT hardcoded here - they come from `GET /api/providers/models`,
 * which reads the backend's environment (`OLLAMA_LLM_MODELS`, `OLLAMA_EMBEDDING_MODELS`,
 * `RERANKER_MODELS`, ...). Adding a model is an .env edit and a restart, and it shows
 * up here; the frontend never needs a code change.
 *
 * The three arms behave differently on purpose:
 *   - **Chat** is a per-request choice. Picking one stores it in the local overrides
 *     map and it is sent with every question, so switching is instant, reversible and
 *     needs no restart. This is the one the user was missing: "which model answers?"
 *     was invisible before, and the answer differed between the scratch thread and a
 *     conversation.
 *   - **Embedding** changes the vector space. Vectors written by one model are not
 *     comparable with another's, so the picker is honest: it lists the options with
 *     each model's native width next to the width the database column was created
 *     with, flags the mismatch, and points at the Provider card where the switch (and
 *     the re-index it forces) actually happens.
 *   - **Reranker** is a process-level path. It is listed with its .env variable so
 *     "where do I add the model I just converted?" has an answer instead of a search.
 */
import { Cpu, Database, Layers, RefreshCcw, TriangleAlert } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Card, CardBody, CardHeader } from "@/components/ui/Surfaces.jsx";
import { errorMessage, useModelCatalog } from "@/hooks/queries.js";
import { useSettings } from "@/store/settingsStore.js";

function OptionRow({ selected, disabled, title, meta, badge, onSelect }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-pressed={selected}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
        selected
          ? "border-[color:color-mix(in_oklab,var(--brand)_45%,transparent)] bg-[color:var(--accent-soft)]/40"
          : "border-line bg-surface hover:border-[color:color-mix(in_oklab,var(--brand)_35%,transparent)] hover:bg-surface-2",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      <span
        className={cn(
          "grid size-4 shrink-0 place-items-center rounded-full border",
          selected ? "border-[color:var(--brand)] bg-[color:var(--brand)]" : "border-line",
        )}
        aria-hidden
      >
        {selected ? <span className="size-1.5 rounded-full bg-accent-ink" /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate font-mono text-[12.5px] text-ink">{title}</span>
          {badge}
        </span>
        {meta ? <span className="mt-0.5 block truncate text-[11px] text-muted">{meta}</span> : null}
      </span>
    </button>
  );
}

export function ModelPicker() {
  const catalog = useModelCatalog({ probe: true });
  const chatModel = useSettings((state) => state.overrides.model ?? null);
  const setOverride = useSettings((state) => state.setOverride);

  const chat = catalog.data?.chat;
  const embedding = catalog.data?.embedding;
  const reranker = catalog.data?.reranker;

  const chatOptions = chat?.options ?? [];
  const currentChat = chat?.current;
  const embeddingOptions = embedding?.options ?? [];
  const widthConflict = embedding
    ? embeddingOptions.some((option) => option.id === embedding.current && option.width != null && option.width !== embedding.column_width)
    : false;

  return (
    <Card>
      <CardHeader
        title="Models"
        subtitle="Which model answers, embeds and reranks. The options come from the backend's configuration, so they follow your .env - nothing here is fixed in code."
        actions={
          <Button size="sm" variant="ghost" icon={<RefreshCcw className={cn("size-3.5", catalog.isFetching && "animate-spin")} aria-hidden />} onClick={() => catalog.refetch()}>
            Refresh
          </Button>
        }
      />
      <CardBody className="space-y-5">
        {catalog.error ? <p className="text-[12.5px] text-[color:var(--danger)]">{errorMessage(catalog.error)}</p> : null}

        {/* ---------------- Chat model - the per-request choice ---------------- */}
        <section>
          <h3 className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold tracking-wide text-muted uppercase">
            <Cpu className="size-3.5" aria-hidden /> Chat model
            <Badge tone="brand">per question</Badge>
          </h3>
          <p className="mb-2 text-[12px] leading-relaxed text-muted">
            Sent with every question and shown on each answer. Omit it and the server's default is used, so this is
            safe to leave alone.
          </p>
          <div className="grid gap-1.5 sm:grid-cols-2">
            <OptionRow
              selected={!chatModel}
              title="Server default"
              meta={currentChat ? `Currently: ${currentChat}` : "Whatever the backend is configured to use"}
              onSelect={() => setOverride("model", null)}
            />
            {chatOptions.map((option) => (
              <OptionRow
                key={option.id}
                selected={chatModel === option.id}
                title={option.id}
                meta={option.id === currentChat ? "The server's default" : "Available for questions"}
                badge={
                  option.installed === false ? (
                    <Badge tone="danger" title="Not pulled in Ollama yet - run: ollama pull {name}">
                      not installed
                    </Badge>
                  ) : option.installed ? (
                    <Badge tone="ok">installed</Badge>
                  ) : null
                }
                onSelect={() => setOverride("model", option.id)}
              />
            ))}
          </div>
          {chat?.provider === "offline" ? (
            <p className="mt-2 text-[12px] text-muted">
              The offline arm has no model to choose - it assembles answers from the retrieved passages.
            </p>
          ) : null}
        </section>

        {/* ---------------- Embedding model - switch with care ---------------- */}
        <section className="border-t border-line pt-4">
          <h3 className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold tracking-wide text-muted uppercase">
            <Database className="size-3.5" aria-hidden /> Embedding model
            <Badge tone="neutral">server setting</Badge>
          </h3>
          <p className="mb-2 text-[12px] leading-relaxed text-muted">{embedding?.note}</p>
          {widthConflict ? (
            <p className="mb-2 flex items-start gap-1.5 rounded-lg border border-[color:color-mix(in_oklab,var(--warn)_40%,transparent)] bg-[color:var(--warn-soft)]/40 px-2.5 py-2 text-[12px] leading-relaxed">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-[color:var(--warn)]" aria-hidden />
              The current model's native width differs from the database column ({embedding.column_width}d). Existing
              vectors must be re-embedded or retrieval scores stop meaning anything.
            </p>
          ) : null}
          <div className="grid gap-1.5 sm:grid-cols-2">
            {embeddingOptions.map((option) => (
              <OptionRow
                key={option.id}
                selected={option.id === embedding?.current}
                disabled
                title={option.id}
                meta={[
                  option.width ? `${option.width}-d` : null,
                  option.id === embedding?.current ? "current" : null,
                  option.width && option.width !== embedding?.column_width ? `column is ${embedding?.column_width}d` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              />
            ))}
          </div>
          <p className="mt-2 text-[12px] text-muted">
            Switching happens in the Provider card above - it validates against the daemon and tells you when a
            re-index is required. The environment variable for this list is{" "}
            <code className="font-mono text-ink">EMBEDDING_MODELS</code> /{" "}
            <code className="font-mono text-ink">OLLAMA_EMBEDDING_MODELS</code>.
          </p>
        </section>

        {/* ---------------- Reranker ---------------- */}
        <section className="border-t border-line pt-4">
          <h3 className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold tracking-wide text-muted uppercase">
            <Layers className="size-3.5" aria-hidden /> Reranker
            <Badge tone="neutral">server setting</Badge>
          </h3>
          <p className="mb-2 text-[12px] leading-relaxed text-muted">
            A local cross-encoder that re-orders the hybrid shortlist. Add your own by putting the folder path in{" "}
            <code className="font-mono text-ink">RERANKER_MODELS</code> (comma-separated) and pointing{" "}
            <code className="font-mono text-ink">RERANKER_MODEL_PATH</code> at the one to use.
          </p>
          <div className="grid gap-1.5">
            {(reranker?.options ?? []).map((option) => (
              <OptionRow
                key={option.label}
                selected={Boolean(option.id) && option.id === reranker?.current}
                disabled
                title={option.label}
                meta={
                  Boolean(option.id) && option.id === reranker?.current
                    ? "active - reranking the shortlist"
                    : option.id
                      ? "available"
                      : "no reranker: hybrid order stands"
                }
              />
            ))}
          </div>
        </section>
      </CardBody>
    </Card>
  );
}

export default ModelPicker;