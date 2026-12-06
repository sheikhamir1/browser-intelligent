/**
 * Provider matrix: pick the chat model and the embedding model independently.
 *
 * Why this card exists. The two decisions are separate in the backend
 * (`LLM_PROVIDER` and `EMBEDDING_PROVIDER`), and the useful combinations are the
 * crossed ones, not just the aligned ones: hosted embeddings give the best retrieval
 * while a local model keeps the question and the answer text on your machine; a local
 * embedding model removes the per-document embedding cost while Gemini keeps
 * answering. A single "provider" dropdown would force a choice nobody wants.
 *
 * What the card does beyond two selects:
 *   - shows whether each arm is actually reachable right now (the Ollama probe),
 *     including which models that daemon has installed - because "answers are bad"
 *     is usually "the model I typed was never pulled";
 *   - warns when the stored vectors were produced by a different embedding space and
 *     links to the re-index flow, since vectors from two models are not comparable
 *     and the retriever cannot tell;
 *   - states plainly that switching is a running-process change (`.env` is untouched),
 *     because a setting that silently reverts on restart must not look like a bug.
 *
 * The Apply button sends `require_ready=true` unless you turn that off, so a typo in a
 * model name is refused with the daemon's model list instead of being applied and
 * failing later on some other screen.
 */
import { useEffect, useMemo, useState } from "react";
import { toastSuccess } from "@/lib/toast.js";
import { Cpu, Database, HardDriveDownload, RefreshCcw, Send, Server, Sparkles, TriangleAlert } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { Card, CardBody, CardHeader, ErrorState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { Field, Input, Segmented, Select, Switch } from "@/components/ui/Forms.jsx";
import { errorMessage, useModelCatalog, useProviders, useReindexMany, useSwitchProviders } from "@/hooks/queries.js";

/** The chat arm's choices, in the order a reader weighs them. */
const CHAT_OPTIONS = [
  { value: "gemini", label: "Gemini", hint: "Hosted. Needs GOOGLE_API_KEY." },
  { value: "nvidia", label: "NVIDIA", hint: "Hosted NIM models. Needs NVIDIA_API_KEY (build.nvidia.com)." },
  { value: "openai", label: "OpenAI-compatible", hint: "OpenAI, Groq, OpenRouter, LM Studio… Needs an API key + base URL in .env." },
  { value: "ollama", label: "Ollama (local)", hint: "Your machine, any model you have pulled." },
  { value: "offline", label: "Offline extractive", hint: "No model at all: answers are assembled from the retrieved passages." },
];

/** The embedding arm's choices. `local` is the keyless fallback, not Ollama. */
const EMBEDDING_OPTIONS = [
  { value: "gemini", label: "Gemini", hint: "768-d semantic vectors, the best free-tier option." },
  { value: "ollama", label: "Ollama (local)", hint: "nomic-embed-text and friends; nothing leaves the box." },
  { value: "local", label: "Hashed (offline)", hint: "Deterministic bag of words. Lexical recall only - for demos and tests." },
];

/**
 * Seed the draft selects from the server's *resolved* values.
 *
 * `auto` is deliberately invisible here: the backend resolves it to gemini-or-offline
 * depending on whether a key exists, and a Settings screen that said "auto" would
 * leave you guessing which one you are actually on. Choosing explicitly is also what
 * makes the choice survive a key being removed from `.env`.
 */
function seedDraft(data, currents = {}) {
  if (!data) return null;
  const geminiResolved = currents.gemini || (data.chat?.provider === "gemini" ? (data.chat?.model ?? "") : "");
  return {
    llm: data.chat?.provider ?? "gemini",
    embedding: data.embedding?.provider ?? "gemini",
    ollamaBaseUrl: data.chat?.base_url ?? "",
    llmModel: data.chat?.model ?? "",
    geminiModel: geminiResolved,
    geminiCurrent: geminiResolved,
    nvidiaModel: currents.nvidia || "",
    nvidiaCurrent: currents.nvidia || "",
    openaiModel: currents.openai || "",
    openaiCurrent: currents.openai || "",
    fastModel: data.chat?.fast_model ?? "",
    embeddingModel: data.embedding?.model ?? "",
  };
}

function ArmStatus({ arm, label }) {
  const ok = arm?.provider !== "ollama" ? true : Boolean(arm?.reachable);
  const installed = arm?.model_installed;
  const tone = !ok || installed === false ? "danger" : installed === true ? "ok" : arm?.api_key_configured === false ? "warn" : "ok";
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge tone={tone}>
        <span
          className={cn(
            "size-1.5 rounded-full",
            tone === "ok" ? "bg-[color:var(--ok)]" : tone === "warn" ? "bg-[color:var(--warn)]" : "bg-[color:var(--danger)]",
          )}
          aria-hidden
        />
        {label}
      </Badge>
      {arm?.detail ? <span className="min-w-0 text-[11.5px] break-words text-muted">{arm.detail}</span> : null}
    </div>
  );
}

/**
 * Diff the draft against what the server reported, into a POST body.
 *
 * Extracted (and exported for tests) because this is the only place that decides what
 * "apply" means: an empty object must be sent as *nothing to change*, unrelated
 * fields must stay untouched, and the nested `ollama` block must be omitted entirely
 * when neither arm is local. Getting that wrong is how a UI quietly rewrites
 * settings a user never touched.
 */
export function buildPatch(data, draft) {
  if (!data || !draft) return {};
  const next = {};
  if (draft.llm && draft.llm !== data.chat?.provider) next.llm_provider = draft.llm;
  if (draft.embedding && draft.embedding !== data.embedding?.provider) next.embedding_provider = draft.embedding;
  // Hosted-arm model: without this the switch could change provider but never
  // WHICH Gemini model answers, so plain API calls kept using the .env default.
  const geminiCurrent =
    draft.geminiCurrent ?? (data.chat?.provider === "gemini" ? (data.chat?.model ?? "") : "");
  if (draft.geminiModel && geminiCurrent && draft.geminiModel !== geminiCurrent) {
    next.gemini_llm_model = draft.geminiModel;
  }
  const nvidiaCurrent =
    draft.nvidiaCurrent ?? (data.chat?.provider === "nvidia" ? (data.chat?.model ?? "") : "");
  if (draft.nvidiaModel && nvidiaCurrent && draft.nvidiaModel !== nvidiaCurrent) {
    next.nvidia_model = draft.nvidiaModel;
  }
  const openaiCurrent =
    draft.openaiCurrent ?? (data.chat?.provider === "openai" ? (data.chat?.model ?? "") : "");
  if (draft.openaiModel && openaiCurrent && draft.openaiModel !== openaiCurrent) {
    next.openai_model = draft.openaiModel;
  }
  const local = draft.llm === "ollama" || draft.embedding === "ollama";
  if (local) {
    const ollama = {};
    // /api/config nests this under `ollama`, /api/providers under each arm; accept either
    // so the card works off whichever payload it was given.
    const currentBaseUrl = data.ollama?.base_url ?? data.chat?.base_url ?? "";
    if (draft.ollamaBaseUrl && draft.ollamaBaseUrl !== currentBaseUrl) ollama.base_url = draft.ollamaBaseUrl;
    if (draft.llmModel && draft.llmModel !== (data.chat?.model ?? "")) ollama.llm_model = draft.llmModel;
    if (draft.fastModel !== undefined && draft.fastModel !== (data.chat?.fast_model ?? "")) ollama.fast_model = draft.fastModel;
    if (draft.embeddingModel && draft.embeddingModel !== (data.embedding?.model ?? "")) ollama.embedding_model = draft.embeddingModel;
    if (Object.keys(ollama).length) next.ollama = ollama;
  }
  return next;
}

/** Models worth offering for one field: embedding names for vectors, the rest for chat. */
export function suggestionsFor(models = [], kind = "chat") {
  const embeds = models.filter((name) => /embed/i.test(name));
  const others = models.filter((name) => !/embed/i.test(name));
  if (kind === "embedding") return embeds.length ? embeds : others;
  return others.length ? others : embeds;
}

/**
 * One Ollama model box, with the installed models as one-click suggestions.
 *
 * The chips are the part that saves a debugging session: they are read from
 * `/api/tags`, so what you see is what the daemon can actually serve - and a name you
 * type that is not on the list is caught by the pre-switch probe. Chat and embedding
 * fields get separate lists (`suggestionsFor`) because one daemon hosts both kinds.
 */
function ModelSuggestions({ models = [], value, onPick, emptyText }) {
  if (!models.length) {
    return <p className="text-[11.5px] text-muted">{emptyText}</p>;
  }
  return (
    <div className="flex flex-wrap gap-1">
      {models.map((name) => (
        <button
          key={name}
          type="button"
          onClick={() => onPick(name)}
          className={cn(
            "rounded-md border px-1.5 py-0.5 font-mono text-[11px] transition-colors",
            name === value
              ? "border-[color:var(--accent)] bg-[color:var(--accent-soft)] text-ink"
              : "border-line bg-surface-2 text-muted hover:text-ink",
          )}
          title={name === value ? "Currently selected" : `Use ${name}`}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

export function ProviderMatrix() {
  const providers = useProviders();
  const catalog = useModelCatalog();
  const switchProviders = useSwitchProviders();
  const reindexMany = useReindexMany();
  const [draft, setDraft] = useState(null);
  const [requireReady, setRequireReady] = useState(true);

  const data = providers.data;

  // Refresh the draft when the server data changes (initial load, after a switch,
  // after a probe), but never overwrite a half-typed model name: only re-seed when
  // the arms actually moved.
  const geminiArm = catalog.data?.chat?.arms?.find((arm) => arm.provider === "gemini");
  const nvidiaArm = catalog.data?.chat?.arms?.find((arm) => arm.provider === "nvidia");
  const openaiArm = catalog.data?.chat?.arms?.find((arm) => arm.provider === "openai");
  const geminiCurrent = geminiArm?.current ?? "";
  const nvidiaCurrent = nvidiaArm?.current ?? "";
  const openaiCurrent = openaiArm?.current ?? "";
  const geminiOptions = [...new Set([geminiCurrent, ...(geminiArm?.options ?? []).map((o) => o.id)].filter(Boolean))];
  const nvidiaOptions = [...new Set([nvidiaCurrent, ...(nvidiaArm?.options ?? []).map((o) => o.id)].filter(Boolean))];
  const openaiOptions = [...new Set([openaiCurrent, ...(openaiArm?.options ?? []).map((o) => o.id)].filter(Boolean))];
  const serverSignature = data ? `${data.chat?.provider}|${data.embedding?.provider}` : "";
  useEffect(() => {
    setDraft((previous) =>
      previous
        ? {
            ...previous,
            geminiModel: previous.geminiModel || geminiCurrent,
            geminiCurrent: geminiCurrent || previous.geminiCurrent,
            nvidiaModel: previous.nvidiaModel || nvidiaCurrent,
            nvidiaCurrent: nvidiaCurrent || previous.nvidiaCurrent,
            openaiModel: previous.openaiModel || openaiCurrent,
            openaiCurrent: openaiCurrent || previous.openaiCurrent,
          }
        : seedDraft(data, { gemini: geminiCurrent, nvidia: nvidiaCurrent, openai: openaiCurrent }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSignature, geminiCurrent, nvidiaCurrent, openaiCurrent]);

  // The request body is a *diff* against the server's current state, so Apply can
  // never send fields the user did not touch (see buildPatch).
  const patch = useMemo(() => buildPatch(data, draft), [data, draft]);

  const hasChanges = Object.keys(patch).length > 0;
  // One listing per daemon; the embedding arm may point elsewhere (its own field
  // falls back to the same list, which is right for the single-daemon default).
  const installed = data?.chat?.installed_models ?? data?.embedding?.installed_models ?? [];
  const isOllamaChat = draft?.llm === "ollama";
  const isOllamaEmbedding = draft?.embedding === "ollama";

  const apply = async () => {
    try {
      await switchProviders.mutateAsync({ patch, requireReady });
    } catch {
      // useSwitchProviders surfaces the failure as a toast; nothing else to do here.
    }
  };

  const stale = data?.corpus?.stale ?? 0;
  const unknown = data?.corpus?.unknown ?? 0;

  const header = (
    <CardHeader
      icon={<Server className="size-4" aria-hidden />}
      title="Model providers"
      subtitle="Chat and embeddings are chosen separately, so a hosted model and a local one can be mixed. Switching applies to the running backend; .env is what makes it permanent."
      actions={
        <IconButton
          label="Re-probe providers"
          size="icon-sm"
          onClick={() => providers.refetch()}
          title="Re-probe both arms (a live probe costs one model call)"
        >
          <RefreshCcw className="size-3.5" />
        </IconButton>
      }
    />
  );

  // Loading / first-load error states (U-UX-03): skeleton, not defaulted
  // controls pretending to be real provider state.
  if (providers.isLoading) {
    return (
      <Card>
        {header}
        <CardBody>
          <SkeletonRows rows={4} />
        </CardBody>
      </Card>
    );
  }
  if (providers.isError && !data) {
    return (
      <Card>
        {header}
        <CardBody>
          <ErrorState
            title="Could not load providers"
            error={errorMessage(providers.error)}
            onRetry={() => providers.refetch()}
          />
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      {header}
      <CardBody className="space-y-4">
        {providers.isError ? (
          <p className="rounded-lg border border-line bg-surface-2 px-3 py-2 text-[12.5px] text-muted">
            The backend did not answer the provider query: {errorMessage(providers.error)}. Providers still work - this
            card only reads status.
          </p>
        ) : null}

        <div className="grid gap-4 lg:grid-cols-2">
          {/* ------------------------------------------------------ chat arm */}
          <section className="min-w-0 space-y-3" aria-labelledby="provider-chat-heading">
            <h3 id="provider-chat-heading" className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <Sparkles className="size-3.5 text-muted" aria-hidden />
              Answers (chat)
            </h3>
            <Select
              aria-label="Chat provider"
              value={draft?.llm ?? data?.chat?.provider ?? "gemini"}
              onChange={(event) => setDraft((current) => ({ ...current, llm: event.target.value }))}
            >
              {CHAT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
            <p className="text-[12px] leading-relaxed text-muted">
              {(CHAT_OPTIONS.find((option) => option.value === draft?.llm) ?? CHAT_OPTIONS[0]).hint}
            </p>
            {data?.chat ? <ArmStatus arm={data.chat} label={`${data.chat.provider}${data.chat.model ? ` · ${data.chat.model}` : ""}`} /> : null}
            {data?.chat?.provider === "gemini" && data?.chat?.api_key_configured === false ? (
              <p className="text-[12px] text-[color:var(--warn)]">
                No GOOGLE_API_KEY is configured on the backend, so this arm falls back to offline answers. Add the key to
                <code className="mx-1 font-mono text-[11px]">.env</code>and restart.
              </p>
            ) : null}
            {draft?.llm === "gemini" ? (
              <Field
                label="Gemini chat model"
                hint="Hosted by Google — nothing to install. Applies to chat answers here and to plain API calls (curl, scripts) until the backend restarts; write GEMINI_LLM_MODEL in .env to make it permanent."
              >
                <Select
                  aria-label="Gemini chat model"
                  value={draft.geminiModel ?? geminiCurrent}
                  onChange={(event) => setDraft((current) => ({ ...current, geminiModel: event.target.value }))}
                >
                  {(geminiOptions.length ? geminiOptions : [geminiCurrent || data?.chat?.model || "gemini-3.1-flash-lite"]).map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {draft?.llm === "nvidia" ? (
              <Field
                label="NVIDIA chat model"
                hint="Live list from your NVIDIA account catalog (embeddings/guards filtered out). Default: minimaxai/minimax-m3.1-flash. Applies everywhere until restart; NVIDIA_MODEL in .env makes it permanent."
              >
                <Select
                  aria-label="NVIDIA chat model"
                  value={draft.nvidiaModel ?? nvidiaCurrent}
                  onChange={(event) => setDraft((current) => ({ ...current, nvidiaModel: event.target.value }))}
                >
                  {(nvidiaOptions.length ? nvidiaOptions : [nvidiaCurrent || "minimaxai/minimax-m3.1-flash"]).map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {draft?.llm === "openai" ? (
              <Field
                label="OpenAI-compatible chat model"
                hint="Endpoint and key come from .env (OPENAI_BASE_URL / OPENAI_API_KEY). Applies everywhere until restart; OPENAI_MODEL in .env makes it permanent."
              >
                <Select
                  aria-label="OpenAI chat model"
                  value={draft.openaiModel ?? openaiCurrent}
                  onChange={(event) => setDraft((current) => ({ ...current, openaiModel: event.target.value }))}
                >
                  {(openaiOptions.length ? openaiOptions : [openaiCurrent || "gpt-4o-mini"]).map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {draft?.llm === "offline" ? (
              <Field label="Chat model" hint="The offline arm has no model to choose — answers are assembled from retrieved passages.">
                <Select aria-label="Chat model" value="" disabled>
                  <option value="">No model (extractive answers)</option>
                </Select>
              </Field>
            ) : null}
          </section>

          {/* ------------------------------------------------- embedding arm */}
          <section className="min-w-0 space-y-3" aria-labelledby="provider-embedding-heading">
            <h3 id="provider-embedding-heading" className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <Database className="size-3.5 text-muted" aria-hidden />
              Vectors (embeddings)
            </h3>
            <Segmented
              aria-label="Embedding provider"
              value={draft?.embedding ?? data?.embedding?.provider ?? "gemini"}
              onValueChange={(value) => setDraft((current) => ({ ...current, embedding: value }))}
              items={EMBEDDING_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            />
            <p className="text-[12px] leading-relaxed text-muted">
              {(EMBEDDING_OPTIONS.find((option) => option.value === draft?.embedding) ?? EMBEDDING_OPTIONS[0]).hint}
            </p>
            {data?.embedding ? (
              <ArmStatus
                arm={data.embedding}
                label={`${data.embedding.provider}${data.embedding.model ? ` · ${data.embedding.model}` : ""}${
                  data.embedding.dimension ? ` · ${data.embedding.dimension}d` : ""
                }`}
              />
            ) : null}
            <p className="text-[11.5px] leading-relaxed text-muted">
              Current vector space: <span className="font-mono">{data?.corpus?.active_space ?? "-"}</span> · {data?.corpus?.current ?? 0} of{" "}
              {data?.corpus?.documents ?? 0} documents indexed with it.
            </p>
            {(() => {
              const embedding = catalog.data?.embedding;
              const widthConflict = embedding
                ? (embedding.options ?? []).some(
                    (option) => option.id === embedding.current && option.width != null && option.width !== embedding.column_width,
                  )
                : false;
              return widthConflict ? (
                <p className="rounded-lg border border-[color:color-mix(in_oklab,var(--warn)_40%,transparent)] bg-[color:var(--warn-soft)]/40 px-2.5 py-2 text-[12px] leading-relaxed">
                  The current embedding model's native width differs from the database column ({embedding.column_width}d)
                  — documents must be re-embedded or scores lose meaning.
                </p>
              ) : null;
            })()}
            {catalog.data?.reranker?.current ? (
              <p className="text-[11.5px] leading-relaxed text-muted">
                Reranker: <span className="font-mono text-ink-soft">{catalog.data.reranker.current}</span> (local
                cross-encoder, set by RERANKER_MODEL_PATH in .env)
              </p>
            ) : null}
          </section>
        </div>

        {/* ------------------------------------------- ollama-only parameters */}
        {isOllamaChat || isOllamaEmbedding ? (
          <div className="grid gap-3 rounded-xl border border-line bg-surface-2/50 p-3 sm:grid-cols-2">
            <p className="text-[12px] leading-relaxed text-muted sm:col-span-2">
              Only the fields relevant to the arm you picked are sent. Ollama must be running with
              <code className="mx-1 font-mono text-[11px]">ollama serve</code>
              (default port 11434) and the models pulled with
              <code className="mx-1 font-mono text-[11px]">ollama pull &lt;name&gt;</code>.
            </p>
            <Field label="Ollama base URL" hint="Both arms use this unless a separate embedding daemon is set in .env.">
              <Input
                value={draft?.ollamaBaseUrl ?? ""}
                onChange={(event) => setDraft((current) => ({ ...current, ollamaBaseUrl: event.target.value }))}
                placeholder="http://127.0.0.1:11434"
                spellCheck={false}
              />
            </Field>
            {isOllamaChat ? (
              <Field label="Chat model" hint="Anything `ollama list` shows. A name that is not installed is rejected before switching.">
                <Input
                  value={draft?.llmModel ?? ""}
                  onChange={(event) => setDraft((current) => ({ ...current, llmModel: event.target.value }))}
                  placeholder="llama3.1:8b"
                  spellCheck={false}
                />
              </Field>
            ) : null}
            {isOllamaEmbedding ? (
              <Field
                label="Embedding model"
                hint="768-d models (nomic-embed-text) match the stored column width; wider ones need EMBEDDING_DIMENSION in .env."
              >
                <Input
                  value={draft?.embeddingModel ?? ""}
                  onChange={(event) => setDraft((current) => ({ ...current, embeddingModel: event.target.value }))}
                  placeholder="nomic-embed-text"
                  spellCheck={false}
                />
              </Field>
            ) : null}
            {isOllamaChat ? (
              <Field label="Fast model (optional)" hint="Used for titles, query rewrites and reranking. Leave empty to reuse the chat model.">
                <Input
                  value={draft?.fastModel ?? ""}
                  onChange={(event) => setDraft((current) => ({ ...current, fastModel: event.target.value }))}
                  placeholder="(same as chat model)"
                  spellCheck={false}
                />
              </Field>
            ) : null}
            {isOllamaChat ? (
              <div className="space-y-1.5">
                <p className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Chat models installed on the daemon</p>
                <ModelSuggestions
                  models={suggestionsFor(installed, "chat")}
                  value={draft?.llmModel}
                  onPick={(name) => setDraft((current) => ({ ...current, llmModel: name }))}
                  emptyText={
                    data?.chat?.reachable === false
                      ? "Nothing to list - the daemon was unreachable from the backend."
                      : "No chat model reported. Pull one: ollama pull llama3.1:8b"
                  }
                />
              </div>
            ) : null}
            {isOllamaEmbedding ? (
              <div className="space-y-1.5">
                <p className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Embedding models on the daemon</p>
                <ModelSuggestions
                  models={suggestionsFor(installed, "embedding")}
                  value={draft?.embeddingModel}
                  onPick={(name) => setDraft((current) => ({ ...current, embeddingModel: name }))}
                  emptyText={
                    data?.embedding?.reachable === false
                      ? "Nothing to list - the daemon was unreachable from the backend."
                      : "No embedding model reported. Pull one: ollama pull nomic-embed-text"
                  }
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* ------------------------------------------- re-index notice + apply */}
        {stale > 0 || unknown > 0 ? (
          <div className="rounded-xl border border-[color:color-mix(in_oklab,var(--warn)_35%,transparent)] bg-[color:var(--warn-soft)] px-3 py-2.5">
            <div className="flex items-center gap-3">
              <TriangleAlert className="size-4 shrink-0 text-[color:var(--warn)]" aria-hidden />
              <p className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink-soft">
                {stale > 0 ? (
                  <>
                    <strong className="font-semibold">{stale}</strong> document{stale === 1 ? "" : "s"} were embedded with a
                    different model. Their vectors are not comparable with the current provider&apos;s, so retrieval over them will
                    be quietly wrong.
                  </>
                ) : (
                  <>
                    <strong className="font-semibold">{unknown}</strong> document{unknown === 1 ? "" : "s"} were indexed before
                    embedding provenance was recorded, so their vector space is unknown.
                  </>
                )}{" "}
                Re-indexing reuses the stored text and only re-runs the embedding step.
              </p>
              <Button
                variant="secondary"
                size="sm"
                className="shrink-0"
                icon={<HardDriveDownload className="size-3.5" aria-hidden />}
                loading={reindexMany.isPending}
                onClick={() =>
                  reindexMany.mutate(null, {
                    onSuccess: (result) => {
                      if (result?.scheduled) toastSuccess(`Re-indexing all ${result.scheduled} documents`);
                    },
                  })
                }
                title="Re-embed the whole corpus with the current embedding model, in the background"
              >
                Re-index all
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-4 border-t border-line pt-3">
          <div className="min-w-0 flex-1">
            <label htmlFor="require-ready" className="block text-[13px] font-medium text-ink">
              Refuse the switch if the provider is not ready
            </label>
            <p className="mt-0.5 text-[12px] leading-relaxed text-muted">
              Probes Ollama first and rejects an unreachable daemon or a missing model instead of leaving the app unable to
              answer.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <Switch
              bare
              id="require-ready"
              label="Refuse the switch if the provider is not ready"
              checked={requireReady}
              onCheckedChange={setRequireReady}
            />
            {hasChanges ? (
              <Badge tone="info">
                <Cpu className="size-3" aria-hidden />
                {Object.keys(patch).length} change{Object.keys(patch).length === 1 ? "" : "s"} pending
              </Badge>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              icon={<Send className="size-3.5" aria-hidden />}
              onClick={apply}
              disabled={!hasChanges}
              loading={switchProviders.isPending}
            >
              Apply to this process
            </Button>
          </div>
        </div>
        <p className="text-[11.5px] leading-relaxed text-muted">
          Nothing is written to disk: a restart re-reads <code className="font-mono">.env</code>. When the combination is the one
          you want, copy it into <code className="font-mono">.env</code> as <code className="font-mono">LLM_PROVIDER</code>/
          <code className="font-mono">EMBEDDING_PROVIDER</code> (plus the <code className="font-mono">OLLAMA_*</code> names) so
          it survives - see the README&apos;s provider section.
        </p>
      </CardBody>
    </Card>
  );
}
