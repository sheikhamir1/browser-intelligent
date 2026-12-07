/**
 * Provider + model controls for the chat composer - TWO dropdowns, in chat.
 *
 * The flow is deliberately two steps, exactly as requested:
 *   1. pick the **provider** (the engines the backend is configured with),
 *   2. the **model** dropdown then lists ONLY that provider's configured models.
 * The model list is never free-text: every option comes from `GET /api/providers/models`
 * (`chat.arms[].options`), which is built from the backend env (`GEMINI_LLM_MODELS`,
 * `OLLAMA_LLM_MODELS`, ...). So the user chooses *what the backend offers* and cannot
 * invent a model name.
 *
 * A "Server default" provider option follows the backend's configured arm (the current
 * behavior). Picking a specific engine - or a model under it - routes THIS question to
 * that engine via the `provider` + `model` request fields (see useChatStream), so
 * switching when one engine is down is a two-click change in the composer, not a trip
 * into Settings.
 *
 * Two correctness rules this component now owns, both reported as "the bar shows an
 * engine that is not the one answering":
 *   1. **A pin is always visible as a pin.** The engine/model override persists in
 *      localStorage, so without a marker it looks identical to the server default -
 *      and it keeps overriding the default after the default has moved. When a pin is
 *      active the label says so and "Use server default" clears it in one click.
 *   2. **A dead pin heals itself.** A pin whose engine is no longer offered (or whose
 *      model is not in that engine's list) is dropped on sight: an override the
 *      backend cannot honour is stale data, not intent, and leaving it makes the bar
 *      lie until someone notices.
 */
import { useEffect } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Select } from "@/components/ui/Forms.jsx";
import { useConfig, useModelCatalog } from "@/hooks/queries.js";
import { useSettings } from "@/store/settingsStore.js";

const PROVIDER_LABEL = {
  gemini: "Gemini",
  nvidia: "NVIDIA",
  openai: "OpenAI-compatible",
  ollama: "Ollama",
  offline: "Offline",
};
const label = (provider) => PROVIDER_LABEL[provider] ?? provider ?? "";

const selectClass = "h-7 w-[9.5rem] text-[12px]";

export function ProviderModelControls({ className }) {
  const catalog = useModelCatalog({ probe: true });
  const config = useConfig();
  const provider = useSettings((state) => state.overrides.provider ?? "");
  const model = useSettings((state) => state.overrides.model ?? "");
  const setOverride = useSettings((state) => state.setOverride);
  const resetProviderPin = useSettings((state) => state.resetProviderPin);

  const arms = catalog.data?.chat?.arms ?? [];
  // Which engine's models to show: the explicit choice, else the configured arm.
  const activeArm = config.data?.llm?.provider ?? catalog.data?.chat?.provider ?? "";
  const effective = provider || activeArm;
  const arm = arms.find((a) => a.provider === effective);
  const options = arm?.options ?? [];
  const hasOptions = options.length > 0;

  // A pin the backend cannot honour is stale, not intent: an engine that is no
  // longer offered, or a model that engine does not list, is dropped on sight so
  // the bar can never keep naming a dead engine.
  //
  // Only judge once the catalog that defines valid engines/models is actually
  // here: an empty `arms` means "still loading", not "this engine is gone".
  // Treating a loading catalog as dead dropped a *valid* pin on the first render,
  // before the catalog arrived - the opposite of the intent, and invisible in the
  // tests that pre-seeded the catalog. A pin is reset only when we can prove it
  // dead: the engine is known and absent, or the engine's model list is known and
  // does not contain it.
  const engineDead = Boolean(provider) && arms.length > 0 && !arms.some((a) => a.provider === provider);
  const modelDead = Boolean(model) && hasOptions && !options.some((o) => o.id === model);
  const pinIsStale = engineDead || modelDead;
  useEffect(() => {
    if (pinIsStale) resetProviderPin();
  }, [pinIsStale, resetProviderPin]);

  const defaultModelLabel = arm?.current
    ? `${arm.current} (default)`
    : arm?.provider === "offline"
      ? "extractive (no model)"
      : "no models configured";

  const pinned = Boolean(provider || model);

  const onProviderChange = (value) => {
    // "" = follow the server's configured arm. Selecting an engine makes it explicit
    // and resets the model to that engine's own default (so a stale model from the
    // previous engine never leaks into a different one).
    if (!value) {
      setOverride("provider", null);
      setOverride("model", null);
    } else {
      setOverride("provider", value);
      setOverride("model", null);
    }
  };

  const onModelChange = (value) => {
    if (!value) {
      setOverride("model", null); // back to the engine's configured default
      return;
    }
    // A model picked while on "Server default" also pins the engine explicitly, so
    // the provider dropdown reflects what is actually being used.
    if (!provider && effective) setOverride("provider", effective);
    setOverride("model", value);
  };

  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)}>
      <span className="text-[11px] whitespace-nowrap text-muted">Answering with</span>

      <Select
        aria-label="Answering provider"
        value={provider}
        onChange={(event) => onProviderChange(event.target.value)}
        className={selectClass}
      >
        <option value="">Server default{activeArm ? ` (${label(activeArm)})` : ""}</option>
        {arms.map((a) => (
          <option key={a.provider} value={a.provider}>
            {label(a.provider)}
            {a.available === false ? " - unavailable" : a.active ? " - default" : ""}
          </option>
        ))}
      </Select>

      <Select
        aria-label="Model"
        value={model}
        onChange={(event) => onModelChange(event.target.value)}
        disabled={!hasOptions}
        title={hasOptions ? `Models available for ${label(effective)}` : "This engine exposes no selectable models"}
        className={cn("h-7 min-w-[10.5rem] max-w-[17rem] text-[12px]", hasOptions && "font-mono")}
      >
        <option value="">{defaultModelLabel}</option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.id}
            {option.installed === false ? " (not installed)" : ""}
          </option>
        ))}
      </Select>

      {pinned ? (
        <>
          <span
            className="inline-flex items-center gap-1 rounded-md border border-line bg-surface-2 px-1.5 py-0.5 text-[10.5px] whitespace-nowrap text-muted"
            title="This browser is answering with a specific engine instead of the server default"
          >
            override
          </span>
          <button
            type="button"
            onClick={resetProviderPin}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] whitespace-nowrap text-[color:var(--accent)] hover:underline"
            title="Answer with the server default again"
          >
            <RotateCcw className="size-3 shrink-0" aria-hidden />
            Use server default
          </button>
        </>
      ) : null}

      {arm?.available === false ? (
        <span
          className="inline-flex items-center gap-1 text-[11px] whitespace-nowrap text-[color:var(--warn)]"
          title={arm.unavailable_reason || "unavailable"}
        >
          <TriangleAlert className="size-3 shrink-0" aria-hidden />
          {arm.unavailable_reason}
        </span>
      ) : null}
    </div>
  );
}

export default ProviderModelControls;