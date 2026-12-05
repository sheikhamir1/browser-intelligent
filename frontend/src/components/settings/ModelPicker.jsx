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
 *     comparable with another's, so changing it forces a re-index. It is therefore
 *     read-only here: the card reports the model the backend is actually using (and
 *     its native width vs the database column) rather than pretending to switch it.
 *   - **Reranker** is a process-level path fixed by `RERANKER_MODEL_PATH`. It is shown
 *     read-only alongside the .env variable that selects it.
 */
import { useNavigate } from "react-router-dom";
import { BookOpen, Cpu, Database, Layers, RefreshCcw, TriangleAlert } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Card, CardBody, CardHeader, ErrorState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { errorMessage, useModelCatalog } from "@/hooks/queries.js";
import { useSettings } from "@/store/settingsStore.js";

/** Non-interactive "this is what the backend is using" row - set from .env, not here. */
function ReadOnlyModel({ title, meta, tone = "ok", badge = "in use" }) {
  return (
    <div className="rounded-lg border border-line bg-surface-2 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 truncate font-mono text-[12.5px] text-ink">{title}</span>
        <Badge tone={tone}>{badge}</Badge>
      </div>
      {meta ? <p className="mt-1 text-[11px] leading-relaxed text-muted">{meta}</p> : null}
    </div>
  );
}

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
  const navigate = useNavigate();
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
  const embeddingWidth = embeddingOptions.find((option) => option.id === embedding?.current)?.width;
  const currentReranker = reranker?.current
    ? ((reranker.options ?? []).find((option) => option.id && option.id === reranker.current) ?? { label: reranker.current })
    : null;

  const header = (
    <CardHeader
      title="Models"
      subtitle="Pick the model that answers each question. The embedding and reranker models come from the backend's environment and are shown read-only."
      actions={
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" icon={<BookOpen className="size-3.5" aria-hidden />} onClick={() => navigate("/docs?doc=MODELS.md")}>
            Supported models
          </Button>
          <Button size="sm" variant="ghost" icon={<RefreshCcw className={cn("size-3.5", catalog.isFetching && "animate-spin")} aria-hidden />} onClick={() => catalog.refetch()}>
            Refresh
          </Button>
        </div>
      }
    />
  );

  // Loading / first-load error states (U-UX-03): the catalog probes Ollama
  // live, so it is the slowest query on this screen - skeleton, not empty
  // sections pretending there are no models.
  if (catalog.isLoading) {
    return (
      <Card>
        {header}
        <CardBody>
          <SkeletonRows rows={4} />
        </CardBody>
      </Card>
    );
  }
  if (catalog.error && !catalog.data) {
    return (
      <Card>
        {header}
        <CardBody>
          <ErrorState title="Could not load models" error={errorMessage(catalog.error)} onRetry={() => catalog.refetch()} />
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      {header}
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

        {/* ---------------- Embedding model - reported, not switched ---------------- */}
        <section className="border-t border-line pt-4">
          <h3 className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold tracking-wide text-muted uppercase">
            <Database className="size-3.5" aria-hidden /> Embedding model
            <Badge tone="neutral">read-only</Badge>
          </h3>
          <p className="mb-2 text-[12px] leading-relaxed text-muted">
            The backend embeds documents with this model. Changing it changes the vector space, so every existing
            document would need re-indexing - it is set in <code className="font-mono text-ink">.env</code>, not here.
          </p>
          {embedding?.current ? (
            <ReadOnlyModel
              title={embedding.current}
              meta={[
                embeddingWidth ? `${embeddingWidth}-d` : null,
                embedding.column_width != null ? `vector column ${embedding.column_width}-d` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            />
          ) : (
            <p className="text-[12.5px] text-muted">No embedding model reported by the backend.</p>
          )}
          {widthConflict ? (
            <p className="mt-2 flex items-start gap-1.5 rounded-lg border border-[color:color-mix(in_oklab,var(--warn)_40%,transparent)] bg-[color:var(--warn-soft)]/40 px-2.5 py-2 text-[12px] leading-relaxed">
              <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-[color:var(--warn)]" aria-hidden />
              The current model's native width differs from the database column ({embedding.column_width}d). Existing
              vectors must be re-embedded or retrieval scores stop meaning anything.
            </p>
          ) : null}
          <p className="mt-2 text-[11.5px] text-muted">
            Set with <code className="font-mono text-ink">EMBEDDING_MODEL</code> /{" "}
            <code className="font-mono text-ink">OLLAMA_EMBEDDING_MODEL</code> in{" "}
            <code className="font-mono text-ink">.env</code>.
          </p>
        </section>

        {/* ---------------- Reranker - reported, not switched ---------------- */}
        <section className="border-t border-line pt-4">
          <h3 className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold tracking-wide text-muted uppercase">
            <Layers className="size-3.5" aria-hidden /> Reranker
            <Badge tone="neutral">read-only</Badge>
          </h3>
          <p className="mb-2 text-[12px] leading-relaxed text-muted">
            The backend re-orders the hybrid shortlist with this local cross-encoder. It is fixed by the environment,
            not chosen on this screen.
          </p>
          {currentReranker ? (
            <ReadOnlyModel title={currentReranker.label} meta="active - reranking the shortlist" />
          ) : (
            <ReadOnlyModel title="None" meta="no reranker: the hybrid order stands" tone="neutral" badge="off" />
          )}
          <p className="mt-2 text-[11.5px] text-muted">
            Set with <code className="font-mono text-ink">RERANKER_MODELS</code> /{" "}
            <code className="font-mono text-ink">RERANKER_MODEL_PATH</code> in{" "}
            <code className="font-mono text-ink">.env</code>.
          </p>
        </section>
      </CardBody>
    </Card>
  );
}

export default ModelPicker;