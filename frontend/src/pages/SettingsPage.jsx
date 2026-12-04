/**
 * Settings.
 *
 * Split by *who owns the value*, which is the distinction that matters when
 * something does not take effect:
 *   - Interface: this browser only (localStorage).
 *   - Retrieval/generation overrides: this browser, sent with each question, and
 *     pinnable to a conversation from the chat panel.
 *   - Server defaults (chunking, providers, limits, dimension): `.env` on the
 *     backend - shown here read-only with the variable name, because "where do I
 *     change chunk size?" otherwise becomes a code hunt.
 *
 * The diagnostics runner is deliberately ordered cheapest-first and stops at the
 * first failure with the message from the API, so a broken setup reads as one
 * clear line instead of five red badges.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { CheckCircle2, ChevronRight, CircleDashed, ExternalLink, Loader2, PlayCircle, Sun, Moon, XCircle } from "lucide-react";

import { API_BASE, chatApi, healthApi, searchApi, statsApi } from "@/lib/api.js";
import { cn, duration } from "@/lib/format.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Card, CardBody, CardHeader } from "@/components/ui/Surfaces.jsx";
import { Field, Input, Slider, Switch } from "@/components/ui/Forms.jsx";
import { Kbd } from "@/components/ui/Forms.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { OverrideControls } from "@/components/settings/OverrideControls.jsx";
import { ModelPicker } from "@/components/settings/ModelPicker.jsx";
import { ProviderMatrix } from "@/components/settings/ProviderMatrix.jsx";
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

function Step({ step }) {
  const Icon = step.state === "pass" ? CheckCircle2 : step.state === "fail" ? XCircle : step.state === "run" ? Loader2 : CircleDashed;
  return (
    <li className="flex items-start gap-2.5 py-1.5">
      <Icon className={cn("mt-0.5 size-4 shrink-0", step.state === "pass" && "text-[color:var(--ok)]", step.state === "fail" && "text-[color:var(--danger)]", step.state === "run" && "animate-spin text-muted")} aria-hidden />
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
          const failed = Object.entries(health.checks ?? {}).filter(([, value]) => String(value?.status ?? value).toLowerCase() !== "ok");
          return {
            detail: failed.length
              ? `degraded: ${failed.map(([key, value]) => `${key}=${value?.status ?? value}`).join(", ")}`
              : `ok · v${health.version} · ${health.environment}`,
          };
        },
      },
      {
        label: "Configuration readable",
        run: async () => {
          const data = await healthApi.config();
          return {
            detail: `${data.embeddings.model} @ ${data.embeddings.dimension}d · ${data.llm.model} · chunk ${data.chunking.chunk_size_words}w`,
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
        <div className="mx-auto w-full max-w-4xl space-y-4">
          <Card>
            <CardHeader
              title="Interface"
              subtitle="Stored in this browser only (localStorage). Nothing here touches the server."
            />
            <CardBody className="space-y-4">
              <div>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-1">
                  <p className="text-[13px] font-semibold">Theme</p>
                  <p className="text-[11.5px] text-muted">
                    Stored in this browser and applied before first paint, so there is no flash on load.
                  </p>
                </div>
                <ThemeGrid />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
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

              <div className="grid gap-4 rounded-xl border border-line bg-surface-2/40 p-3 sm:grid-cols-2 lg:grid-cols-4">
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

              <div className="flex items-center gap-2 text-[12px] text-muted">
                {meta.icon === "sun" ? <Sun className="size-3.5" aria-hidden /> : <Moon className="size-3.5" aria-hidden />}
                <span>
                  Active theme: <span className="font-medium text-ink-soft">{meta.label}</span>. Also switchable from the
                  header on every page.
                </span>
              </div>
            </CardBody>
          </Card>

          <Card>
            <CardHeader
              title="Retrieval & generation overrides"
              subtitle="Applied to every question you ask. Leave a value at its server default unless you are experimenting."
              actions={Object.keys(settings.overrides).length ? <Badge tone="brand">{Object.keys(settings.overrides).length} active</Badge> : null}
            />
            <CardBody className="space-y-3">
              <OverrideControls config={config.data} overrides={settings.overrides} onChange={setOverride} onReset={clearOverrides} />
              <p className="rounded-lg border border-line bg-surface-2/60 px-2.5 py-2 text-[11.5px] leading-relaxed text-muted">
                To keep a setting for one thread only, open the chat panel (“Retrieval &amp; generation”) and use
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
                    description="Spends tokens on a real Gemini answer; leave off for a free connectivity check."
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
                <p className="text-[12px] text-muted">No checks run yet in this session.</p>
              )}
            </CardBody>
          </Card>

          {/* Provider choice comes first: it decides whether the values below even
              belong to Gemini or to a local model, and it is the only server setting
              the UI can change without editing files. */}
          <ProviderMatrix />

          {/* The model picker: per-request chat model, plus the honest picture of
              the embedding and reranker options the backend offers. */}
          <ModelPicker />

          <Card>
            <CardHeader
              title="Server defaults"
              subtitle="Read-only: these come from the backend's environment (.env). Changes need a restart, and re-embedding if the dimension or chunking changes."
            />
            <CardBody>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3">
                {[
                  ["Embedding provider", config.data?.embeddings?.provider, "EMBEDDING_PROVIDER"],
                  ["Embedding model", config.data?.embeddings?.model, "EMBEDDING_MODEL"],
                  ["Vector dimension", config.data?.embeddings?.dimension, "EMBEDDING_DIMENSION"],
                  ["LLM provider", config.data?.llm?.provider, "LLM_PROVIDER"],
                  ["LLM model", config.data?.llm?.model, "GEMINI_LLM_MODEL"],
                  ["Fast model (rewrites)", config.data?.llm?.fast_model, "GEMINI_FAST_MODEL"],
                  ["Chunk size (words)", config.data?.chunking?.chunk_size_words, "CHUNK_SIZE_WORDS"],
                  ["Chunk overlap (words)", config.data?.chunking?.chunk_overlap_words, "CHUNK_OVERLAP_WORDS"],
                  ["Context budget (tokens)", config.data?.retrieval?.context_token_budget, "CONTEXT_TOKEN_BUDGET"],
                  ["RRF k", config.data?.retrieval?.rrf_k ?? 60, "RRF_K"],
                  ["Max HTML chars", config.data?.limits?.max_html_chars, "MAX_HTML_CHARS"],
                  ["API docs", "/docs", "ENABLE_API_DOCS"],
                ].map(([label, value, env]) => (
                  <div key={label} className="min-w-0" title={`.env: ${env}`}>
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">{label}</dt>
                    <dd className="mt-0.5 truncate font-mono text-[12.5px] text-ink">
                      {value === undefined || value === null ? "-" : String(value)}
                      {label === "API docs" ? (
                        <a href="/docs" target="_blank" rel="noreferrer" className="ms-1 inline-flex align-middle text-[color:var(--brand)]">
                          <ExternalLink className="size-3" />
                        </a>
                      ) : null}
                    </dd>
                  </div>
                ))}
              </dl>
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
      </div>
    </div>
  );
}

export default SettingsPage;
