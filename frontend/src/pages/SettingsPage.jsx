/**
 * Settings.
 *
 * Split by *who owns the value*, which is the distinction that matters when
 * something does not take effect:
 *   - Interface: this browser only (localStorage).
 *   - Retrieval/generation overrides: this browser, sent with each question, and
 *     pinnable to a conversation from the chat panel.
 *   - Providers and models: the running backend, switchable without editing files.
 *   - Server defaults (chunking, limits): `.env` - shown read-only with the
 *     variable name, because "where do I change chunk size?" otherwise becomes a
 *     code hunt.
 *
 * Layout: a two-column grid rather than one narrow centered column. Seven stacked
 * cards at `max-w-4xl` left ~220px of empty canvas on each side on a desktop and
 * made the page ~4000px tall; the grid pairs related cards so the page uses the
 * width it is given and reads in two eyefuls instead of six.
 *
 * The diagnostics runner is deliberately ordered cheapest-first and stops at the
 * first failure with the message from the API, so a broken setup reads as one
 * clear line instead of five red badges.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Activity, CheckCircle2, ChevronRight, CircleDashed, ExternalLink, Loader2, Moon, PlayCircle, Sun, XCircle } from "lucide-react";

import { API_BASE, chatApi, documentsApi, healthApi, searchApi, statsApi } from "@/lib/api.js";
import { cn, duration } from "@/lib/format.js";
import { Button } from "@/components/ui/Button.jsx";import { Card, CardBody, CardHeader, ErrorState, SkeletonRows } from "@/components/ui/Surfaces.jsx";
import { ConfirmDialog } from "@/components/ui/Overlays.jsx";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/lib/queryClient.js";
import { toastError, toastSuccess } from "@/lib/toast.js";
import { Field, Input, Segmented, Slider, Switch } from "@/components/ui/Forms.jsx";
import { Kbd } from "@/components/ui/Forms.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { Term } from "@/components/common/Term.jsx";
import { OverrideControls } from "@/components/settings/OverrideControls.jsx";
import { EnvSecurityCard, NeverSaveCard, SampleDataCard } from "@/components/settings/SecurityCards.jsx";
import { ApiSnippetsCard, WebhooksCard } from "@/components/settings/DevCards.jsx";
import { ProviderMatrix } from "@/components/settings/ProviderMatrix.jsx";
import { WhereSettingsLive } from "@/components/settings/WhereSettingsLive.jsx";
import { useConfig, errorMessage } from "@/hooks/queries.js";
import { useTheme } from "@/hooks/useTheme.js";
import { ThemeGrid } from "@/components/ui/ThemeMenu.jsx";
import { useSettings } from "@/store/settingsStore.js";

const SHORTCUTS = [
  { keys: ["Enter"], label: "Send the question" },
  { keys: ["Shift", "Enter"], label: "New line in the composer" },
  { keys: ["Esc"], label: "Stop a running answer" },
  { keys: ["N"], label: "New chat (when not typing)" },
  { keys: ["B"], label: "Collapse / expand the sidebar" },
];

/** Server defaults shown read-only. `env` is the variable to edit in `.env`. */
const SERVER_DEFAULTS = [
  { label: "Embedding provider", key: ["embeddings", "provider"], env: "EMBEDDING_PROVIDER", term: "embedding" },
  { label: "Embedding model", key: ["embeddings", "model"], env: "EMBEDDING_MODEL", term: "embedding" },
  { label: "Vector dimension", key: ["embeddings", "dimensions"], env: "EMBEDDING_DIMENSION", term: "vectorSpace" },
  { label: "LLM provider", key: ["llm", "provider"], env: "LLM_PROVIDER" },
  { label: "LLM model", key: ["llm", "model"], env: "LLM_MODEL" },
  { label: "Fast model (rewrites)", key: ["llm", "fast_model"], env: "LLM_FAST_MODEL" },
  { label: "Chunk size (words)", key: ["chunking", "chunk_size_words"], env: "CHUNK_SIZE_WORDS", term: "chunk" },
  { label: "Chunk overlap (words)", key: ["chunking", "chunk_overlap_words"], env: "CHUNK_OVERLAP_WORDS", term: "chunk" },
  { label: "Context budget (tokens)", key: ["retrieval", "context_token_budget"], env: "CONTEXT_TOKEN_BUDGET", term: "contextBudget" },
  { label: "Max HTML chars", key: ["limits", "max_html_chars"], env: "MAX_HTML_CHARS" },
  { label: "Max message chars", key: ["limits", "max_message_chars"], env: "MAX_MESSAGE_CHARS" },
  { label: "Max tags", key: ["limits", "max_tags"], env: "MAX_TAGS" },
];

function Step({ step }) {
  const Icon = step.state === "pass" ? CheckCircle2 : step.state === "fail" ? XCircle : step.state === "run" ? Loader2 : CircleDashed;
  return (
    <li className="flex items-start gap-2.5 py-1.5">
      <Icon
        className={cn(
          "mt-0.5 size-4 shrink-0",
          step.state === "pass" && "text-[color:var(--ok)]",
          step.state === "fail" && "text-[color:var(--danger)]",
          step.state === "run" && "animate-spin text-muted",
        )}
        aria-hidden
      />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
          {step.label}
          {step.ms !== undefined ? <span className="font-mono text-[11px] font-normal text-muted">{duration(step.ms)}</span> : null}
        </p>
        {step.detail ? <p className="mt-0.5 text-[12px] leading-relaxed break-words text-muted">{step.detail}</p> : null}
      </div>
    </li>
  );
}

export function SettingsPage() {
  const config = useConfig();
  const navigate = useNavigate();
  const { meta } = useTheme();

  const settings = useSettings();
  const setOverride = useSettings((state) => state.setOverride);
  const clearOverrides = useSettings((state) => state.clearOverrides);

  const [includeLlm, setIncludeLlm] = useState(false);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(null);
  const queryClient = useQueryClient();
  const [steps, setSteps] = useState([]);
  const [running, setRunning] = useState(false);
  const [probe, setProbe] = useState("chunking");

  const runDiagnostics = async () => {
    setRunning(true);
    const plan = [
      {
        label: "Backend reachable",
        run: async () => {
          const health = await healthApi.check();
          // `/api/health` reports each check as `{ok: true}` (not `{status: "ok"}`),
          // so the old check compared `undefined !== "ok"` and called a healthy
          // backend "degraded". Accept both shapes.
          const isOk = (value) =>
            typeof value?.ok === "boolean" ? value.ok : String(value?.status ?? value).toLowerCase() === "ok";
          const failed = Object.entries(health.checks ?? {}).filter(([, value]) => !isOk(value));
          return {
            detail: failed.length
              ? `degraded: ${failed.map(([key, value]) => `${key}=${value?.status ?? (value?.ok === false ? "error" : value)}`).join(", ")}`
              : `ok · v${health.version} · ${health.environment} · ${Object.keys(health.checks ?? {}).length} checks`,
          };
        },
      },
      {
        label: "Configuration readable",
        run: async () => {
          const data = await healthApi.config();
          return {
            detail: `${data.embeddings.model} @ ${data.embeddings.dimensions}d · ${data.llm.model} · chunk ${data.chunking.chunk_size_words}w`,
          };
        },
      },
      {
        label: "Corpus non-empty",
        run: async () => {
          const stats = await statsApi.overview();
          if (!stats.chunks) throw new Error("the index is empty - save a page first");
          return { detail: `${stats.chunks} chunks, ${stats.chunks_embedded} embedded, ${stats.documents} documents` };
        },
      },
      {
        label: "Hybrid search returns hits",
        run: async () => {
          const data = await searchApi.hybrid({ query: probe || " ", top_k: 4, hybrid: true });
          if (!data.count) throw new Error(`no match for “${probe}” - try a word that is definitely in a saved page`);
          return { detail: `${data.count} hits via ${data.strategy} in ${Math.round(data.timing_ms.total_ms)}ms` };
        },
      },
      ...(includeLlm
        ? [
            {
              label: "Model answers (costs tokens)",
              run: async () => {
                const answer = await chatApi.ask({ message: `In one sentence, what is in my knowledge base about "${probe}"?`, include_sources: true });
                return { detail: `${answer.answer.slice(0, 180)}${answer.sources.length ? ` · ${answer.sources.length} citations` : " · no citations"}` };
              },
            },
          ]
        : []),
    ];

    const results = plan.map((step) => ({ ...step, state: "idle" }));
    setSteps(results);
    for (let index = 0; index < results.length; index += 1) {
      setSteps((previous) => previous.map((item, position) => (position === index ? { ...item, state: "run" } : item)));
      const startedAt = performance.now();
      try {
        const outcome = await plan[index].run();
        setSteps((previous) =>
          previous.map((item, position) =>
            position === index ? { ...item, state: "pass", detail: outcome?.detail, ms: performance.now() - startedAt } : item,
          ),
        );
      } catch (error) {
        setSteps((previous) =>
          previous.map((item, position) =>
            position === index ? { ...item, state: "fail", detail: errorMessage(error), ms: performance.now() - startedAt } : item,
          ),
        );
        break; // stop at the first failure - the later steps depend on it
      }
    }
    setRunning(false);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header
        title="Settings"
        subtitle="Interface preferences for this browser, retrieval overrides for your questions, and the server's own defaults"
        actions={
          <Button size="md" variant="secondary" onClick={() => navigate("/chat")} icon={<ChevronRight className="size-4" />}>
            Back to chat
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto mb-4 w-full max-w-[1500px]">
          <WhereSettingsLive />
        </div>
        {/* Two columns on a wide screen. The old single column was capped at
            `max-w-4xl` (896px) inside a 1340px canvas, so a third of the page was
            empty on each side and the content ran ~4000px tall. Related cards now
            sit side by side, and `items-start` keeps a short card from being
            stretched by its taller neighbour. */}
        <div className="mx-auto grid w-full max-w-[1500px] items-start gap-4 xl:grid-cols-2">
          {/* ------------------------------------------------ Interface column */}
          <div className="flex min-w-0 flex-col gap-4">
            <Card>
              <CardHeader
                title="Interface"
                subtitle="Stored in this browser only (localStorage). Nothing here touches the server."
              />
              <CardBody className="space-y-4">
                <div>
                  <div className="mb-2 flex flex-wrap items-baseline justify-between gap-1">
                    <p className="text-[13px] font-semibold">Theme</p>
                    <p className="text-[11.5px] text-muted">Applied before first paint, so there is no flash on load.</p>
                  </div>
                  <ThemeGrid />
                </div>

                <div>
                  <div className="mb-2 flex flex-wrap items-baseline justify-between gap-1">
                    <p className="text-[13px] font-semibold">Language</p>
                    <p className="text-[11.5px] text-muted">Shell chrome (navigation, search, banners). Arabic flips the layout right-to-left.</p>
                  </div>
                  <Segmented
                    aria-label="Language"
                    value={settings.locale ?? "en"}
                    onValueChange={settings.setLocale}
                    items={[
                      { value: "en", label: "English" },
                      { value: "ar", label: "العربية" },
                    ]}
                  />
                </div>

                <div className="grid gap-x-4 gap-y-3 border-t border-line pt-3 sm:grid-cols-2">
                  <Switch
                    label="Adaptive routing"
                    description="Let the AI decide: answer directly, search your saved pages, or ask back."
                    checked={settings.adaptiveRouting}
                    onCheckedChange={settings.setAdaptiveRouting}
                  />
                  <Switch
                    label="Stream answers"
                    description="Token-by-token via SSE. Off = one request, simpler errors."
                    checked={settings.streaming}
                    onCheckedChange={settings.setStreaming}
                  />
                  <Switch
                    label="Retrieval detail"
                    description="Show strategy, rewritten query and per-stage timings under answers."
                    checked={settings.showRetrievalDebug}
                    onCheckedChange={settings.setShowRetrievalDebug}
                  />
                  <Switch
                    label="Citation rail"
                    description="Keep sources beside the answer on wide screens."
                    checked={settings.showSourceRail}
                    onCheckedChange={settings.setShowSourceRail}
                  />
                </div>

                <div className="border-t border-line pt-3">
                  <Slider
                    label="Job polling interval"
                    hint={`How often running ingest jobs are re-checked (currently ${settings.jobPollMs / 1000}s)`}
                    value={settings.jobPollMs / 1000}
                    min={1}
                    max={15}
                    step={1}
                    format={(value) => `${value}s`}
                    onValueChange={(value) => settings.setJobPollMs(value * 1000)}
                  />
                </div>

                <div className="flex items-center gap-2 border-t border-line pt-3 text-[12px] text-muted">
                  {meta.icon === "sun" ? <Sun className="size-3.5" aria-hidden /> : <Moon className="size-3.5" aria-hidden />}
                  <span>
                    Active theme: <span className="font-medium text-ink-soft">{meta.label}</span>. Also switchable from the header on
                    every page.
                  </span>
                </div>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="Retrieval & generation overrides"
                subtitle="Applied to every question you ask. Leave a value at its server default unless you are experimenting."
              />
              <CardBody className="space-y-3">
                <OverrideControls
                  config={config.data}
                  overrides={settings.overrides}
                  onChange={setOverride}
                  onReset={clearOverrides}
                  dense
                />
                <p className="rounded-lg border border-line bg-surface-2/60 px-2.5 py-2 text-[11.5px] leading-relaxed text-muted">
                  To keep a setting for one thread only, open the chat panel ("Retrieval &amp; generation") and use
                  <span className="font-medium text-ink-soft"> Pin to this conversation</span> - that writes to
                  <span className="font-mono"> PATCH /api/conversations/&#123;id&#125;</span> instead of your local defaults.
                </p>
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                title="Connection & diagnostics"
                subtitle={API_BASE ? `API base: ${API_BASE} (absolute; the backend must allow this origin in CORS_ORIGINS)` : "API base: same-origin /api, proxied by the dev server or nginx"}
                icon={<PlayCircle className="size-4" aria-hidden />}
                actions={
                  <Button size="sm" variant="secondary" onClick={runDiagnostics} loading={running} icon={<PlayCircle className="size-3.5" />}>
                    Run checks
                  </Button>
                }
              />
              <CardBody className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Probe query" hint="Used by the search and model checks below.">
                    <Input value={probe} onChange={(event) => setProbe(event.target.value)} placeholder="chunk overlap" />
                  </Field>
                  <div className="grid content-end">
                    <Switch
                      label="Include a model call"
                      description="Spends tokens on a real answer; leave off for a free connectivity check."
                      checked={includeLlm}
                      onCheckedChange={setIncludeLlm}
                    />
                  </div>
                </div>

                {steps.length ? (
                  <ul className="divide-y divide-[color:var(--line)] rounded-xl border border-line bg-surface-2/40 px-3 py-1">
                    {steps.map((step) => (
                      <Step key={step.label} step={step} />
                    ))}
                  </ul>
                ) : (
                  <p className="rounded-lg border border-line bg-surface-2/40 px-3 py-2.5 text-[12px] text-muted">
                    No checks run yet. "Run checks" verifies the backend, config, corpus and retrieval in order and stops at the
                    first failure.
                  </p>
                )}
              </CardBody>
            </Card>

            <Card>
              <CardHeader title="Keyboard" subtitle="Shortcuts are ignored while a field has focus, so typing is never hijacked." />
              <CardBody>
                <ul className="grid gap-2 sm:grid-cols-2">
                  {SHORTCUTS.map(({ keys, label }) => (
                    <li key={label} className="flex items-center gap-2 text-[12.5px] text-ink-soft">
                      <span className="flex gap-1">
                        {keys.map((key) => (
                          <Kbd key={key}>{key}</Kbd>
                        ))}
                      </span>
                      <span>{label}</span>
                    </li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          </div>

          {/* ------------------------------------------------ Backend column */}
          <div className="flex min-w-0 flex-col gap-4">
            {/* Provider choice comes before the model picker: it decides whether the
                values below even belong to Gemini or to a local model, and it is the
                only server setting the UI can change without editing files. */}
            <ProviderMatrix />

            <Card>
              <CardHeader
                title="Server defaults"
                subtitle="Read-only: these come from the backend's environment (.env). Changes need a restart, and re-embedding if the dimension or chunking changes."
                actions={
                  <a
                    href={`${API_BASE || "/api"}/docs`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[12px] text-[color:var(--brand)] hover:underline"
                    title="Open the backend's OpenAPI docs"
                  >
                    API docs <ExternalLink className="size-3" aria-hidden />
                  </a>
                }
              />
              <CardBody>
                {config.isLoading ? (
                  <SkeletonRows rows={3} />
                ) : config.isError ? (
                  <ErrorState
                    title="Could not load server defaults"
                    error={errorMessage(config.error)}
                    onRetry={() => config.refetch()}
                  />
                ) : (
                  <>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3">
                      {SERVER_DEFAULTS.map(({ label, key, env, term }) => {
                        const value = key.reduce((node, part) => node?.[part], config.data);
                        return (
                          <div key={label} className="min-w-0" title={`.env: ${env}`}>
                            <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">
                              {term ? <Term term={term}>{label}</Term> : label}
                            </dt>
                            <dd className="mt-0.5 truncate font-mono text-[12.5px] text-ink">
                              {value === undefined || value === null || value === "" ? "-" : String(value)}
                            </dd>
                          </div>
                        );
                      })}
                    </dl>
                    <p className="mt-3 flex items-center gap-1.5 border-t border-line pt-2.5 text-[11.5px] text-muted">
                      <Activity className="size-3.5 shrink-0" aria-hidden />
                      Hover any value to see the environment variable that sets it.
                    </p>
                  </>
                )}
              </CardBody>
            </Card>

            <EnvSecurityCard />

            <NeverSaveCard />

            <SampleDataCard />

            <WebhooksCard />

            <ApiSnippetsCard />

            <Card>
              <CardHeader
                title="Danger zone"
                subtitle="Delete-everything actions. Moving to Trash is reversible; erasing is not."
              />
              <CardBody className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="danger" size="sm" onClick={() => setConfirmDeleteAll(false)}>
                    Delete all data (to Trash)
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirmDeleteAll(true)}>
                    Erase everything permanently
                  </Button>
                </div>
                <p className="text-[12px] leading-relaxed text-muted">
                  Export a backup from the Library first if you might want this data back. Moving to Trash only
                  affects documents; erasing permanently also deletes every chat conversation.
                </p>
              </CardBody>
            </Card>
          </div>
        </div>

        <ConfirmDialog
          open={confirmDeleteAll !== null}
          onOpenChange={(value) => (value ? null : setConfirmDeleteAll(null))}
          title={confirmDeleteAll ? "Erase all data permanently?" : "Delete all data?"}
          description={
            confirmDeleteAll
              ? "Every document, chunk, and chat conversation (with its messages) will be permanently erased. This cannot be undone."
              : "Every document moves to Trash — hidden from search and Chat, restorable from the Trash view. Nothing is erased yet."
          }
          confirmLabel={confirmDeleteAll ? "Erase everything" : "Move all to Trash"}
          onConfirm={async () => {
            const permanent = confirmDeleteAll === true;
            setConfirmDeleteAll(null);
            try {
              const result = await documentsApi.deleteAll(permanent);
              const conversations = result.conversations ?? 0;
              toastSuccess(
                permanent
                  ? `Erased ${result.affected} document${result.affected === 1 ? "" : "s"} and ${conversations} conversation${conversations === 1 ? "" : "s"} permanently`
                  : `Moved ${result.affected} document${result.affected === 1 ? "" : "s"} to Trash`,
              );
              void queryClient.invalidateQueries({ queryKey: ["documents"] });
              void queryClient.invalidateQueries({ queryKey: ["conversations"] });
              void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
              void queryClient.invalidateQueries({ queryKey: queryKeys.documentSummary });
            } catch (error) {
              toastError(`Delete all failed: ${errorMessage(error)}`);
            }
          }}
        />
      </div>
    </div>
  );
}

export default SettingsPage;
