/**
 * First-run onboarding wizard (U-UX-01).
 *
 * A fresh install used to land on an empty app with no guidance: is the
 * backend up, which brain answers questions, how does saving work, what do I
 * ask first? This four-step guide answers those in order, using the real
 * systems rather than describing them:
 *   1. connection check (the same /api/health the badge probes);
 *   2. provider pick, applied for real via the providers API (the same switch
 *      Settings offers) - chat only; embeddings stay fixed at BGE-M3@1024;
 *   3. save pages inline (POST /api/ingest/url, embedding runs in background);
 *   4. ask a first question, handed to Chat (auto-sent when pages exist,
 *      prefilled as a draft when they don't).
 *
 * Auto-opens once for an empty library until dismissed (localStorage), and can
 * be reopened any time from the Home hero ("Run setup guide").
 */
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Cloud, HardDrive, Loader2, MessageSquare, TriangleAlert } from "lucide-react";
import { toastSuccess } from "@/lib/toast.js";

import { cn } from "@/lib/format.js";
import { errorMessage, useHealth, useProviders, useSwitchProviders, useDocumentSummary } from "@/hooks/queries.js";
import { ingestApi } from "@/lib/api.js";
import { queryKeys } from "@/lib/queryClient.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Field, Input } from "@/components/ui/Forms.jsx";
import { Modal } from "@/components/ui/Overlays.jsx";
import { ONBOARDING_DISMISSED_KEY, useOnboardingStore } from "@/store/uiStore.js";

const STEPS = ["Connection", "Provider", "Save pages", "First question"];

const SAMPLE_URLS = [
  { label: "Photosynthesis", url: "https://en.wikipedia.org/wiki/Photosynthesis" },
  { label: "Immune system", url: "https://en.wikipedia.org/wiki/Immune_system" },
  { label: "Artificial intelligence", url: "https://en.wikipedia.org/wiki/Artificial_intelligence" },
];

function isDismissed() {
  try {
    return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function rememberDismissed() {
  try {
    localStorage.setItem(ONBOARDING_DISMISSED_KEY, "1");
  } catch {
    // Storage unavailable (private mode): the guide simply reappears next load.
  }
}

function HealthRow({ label, check, loading }) {
  const ok = check?.ok === true;
  return (
    <li className="flex items-center gap-2.5 rounded-lg border border-line bg-surface-2 px-3 py-2">
      <span className={cn("size-2 shrink-0 rounded-full", loading ? "bg-[color:var(--warn)]" : ok ? "bg-accent" : "bg-[color:var(--danger)]")} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-ink">{label}</span>
        <span className="block truncate text-[11.5px] text-muted">
          {loading ? "Checking…" : check ? (check.detail || check.model || (ok ? "OK" : "Not reachable")) : "Not checked yet"}
        </span>
      </span>
      {!loading && check ? <Badge tone={ok ? "ok" : "danger"}>{ok ? "ready" : "issue"}</Badge> : null}
    </li>
  );
}

export function OnboardingWizard() {
  const open = useOnboardingStore((state) => state.open);
  const setOpen = useOnboardingStore((state) => state.setOpen);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const health = useHealth();
  const providers = useProviders();
  const switchProviders = useSwitchProviders();
  const summary = useDocumentSummary();

  const [step, setStep] = useState(0);
  const [choice, setChoice] = useState(null);
  const [url, setUrl] = useState("");
  const [savedCount, setSavedCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [question, setQuestion] = useState("What is this page about? Summarize the key points.");
  const autoOpened = useRef(false);

  // Auto-open once for an empty, never-dismissed install.
  useEffect(() => {
    if (autoOpened.current || open) return;
    if (summary.data && summary.data.documents === 0 && !isDismissed()) {
      autoOpened.current = true;
      setOpen(true);
    }
  }, [summary.data, open, setOpen]);

  // Pre-select the currently applied chat provider once known.
  useEffect(() => {
    if (choice || !providers.data) return;
    const current = providers.data?.chat?.provider;
    setChoice(current === "gemini" ? "gemini" : "ollama");
  }, [providers.data, choice]);

  const dismiss = () => {
    rememberDismissed();
    setOpen(false);
  };

  const currentProvider = providers.data?.chat?.provider;
  const currentModel = providers.data?.chat?.model;

  const applyAndContinue = async () => {
    if (!choice || choice === currentProvider) {
      setStep(2);
      return;
    }
    try {
      await switchProviders.mutateAsync({ patch: { llm_provider: choice }, requireReady: true });
      setStep(2);
    } catch {
      // The mutation already toasted the backend's refusal (with the fix);
      // stay on this step so the user can pick the other card or continue.
    }
  };

  const saveUrl = async () => {
    const value = url.trim();
    if (!/^https?:\/\/\S+$/i.test(value)) {
      setSaveError("Paste a full http(s) URL first.");
      return;
    }
    setSaving(true);
    setSaveError("");
    try {
      await ingestApi.url({ url: value });
      setSavedCount((count) => count + 1);
      setUrl("");
      toastSuccess("Saved - embedding runs in the background.");
      void queryClient.invalidateQueries({ queryKey: queryKeys.documentSummary });
      void queryClient.invalidateQueries({ queryKey: ["documents"] });
    } catch (error) {
      setSaveError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const askFirstQuestion = () => {
    const hasPages = savedCount > 0 || (summary.data?.documents ?? 0) > 0;
    dismiss();
    navigate("/chat", {
      state: hasPages ? { question: question.trim() } : { draft: question },
    });
  };

  const checks = health.data?.checks ?? {};
  const providerCards = [
    {
      value: "ollama",
      icon: HardDrive,
      title: "Local (Ollama)",
      badge: "private · offline",
      body: "Answers are written by a model on this machine. Nothing leaves the box; quality depends on the pulled model.",
      meta: currentProvider === "ollama" && currentModel ? `Current: ${currentModel}` : null,
    },
    {
      value: "gemini",
      icon: Cloud,
      title: "Gemini (cloud)",
      badge: "needs API key",
      body: "Answers come from Google's Gemini API. Usually faster and stronger; needs a Google API key in .env.",
      meta: currentProvider === "gemini" && currentModel ? `Current: ${currentModel}` : null,
    },
  ];

  const bodies = [
    // Step 1 - connection
    <div key="connection" className="space-y-3">
      <p className="text-[13px] leading-relaxed text-muted">
        Welcome! This guide checks your setup, picks how answers are made, saves your first pages, and asks a first
        question. Everything runs on your machine.
      </p>
      {health.error ? (
        <p className="flex items-start gap-1.5 rounded-lg border border-[color:color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color:var(--danger-soft)] px-3 py-2 text-[12.5px] text-ink-soft">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-[color:var(--danger)]" aria-hidden />
          Backend unreachable. Start the API (see STARTUP.md), then reopen this guide. You can still look around with
          Continue.
        </p>
      ) : null}
      <ul className="space-y-1.5">
        <HealthRow label="Database (Postgres + pgvector)" check={checks.database} loading={health.isLoading} />
        <HealthRow label="Embeddings (BGE-M3)" check={checks.embeddings} loading={health.isLoading} />
        <HealthRow label="Chat model" check={checks.llm} loading={health.isLoading} />
      </ul>
    </div>,
    // Step 2 - provider
    <div key="provider" className="space-y-3">
      <p className="text-[13px] leading-relaxed text-muted">
        The <strong className="text-ink-soft">chat model</strong> writes answers. Embeddings (BGE-M3 @ 1024-d) stay
        fixed either way — this choice only changes who writes. Applied immediately to this running app; make it
        permanent in <code className="font-mono text-[12px]">.env</code> later if you like it.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {providerCards.map((card) => {
          const Icon = card.icon;
          const selected = choice === card.value;
          return (
            <button
              key={card.value}
              type="button"
              aria-pressed={selected}
              onClick={() => setChoice(card.value)}
              className={cn(
                "rounded-xl border px-3 py-2.5 text-left transition-colors",
                selected ? "border-[color:var(--brand)] bg-[color:color-mix(in_oklab,var(--brand)_10%,transparent)]" : "border-line bg-surface-2 hover:border-line-strong",
              )}
            >
              <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
                <Icon className="size-4 text-muted" aria-hidden /> {card.title}
              </span>
              <span className="mt-1 block text-[11.5px] leading-relaxed text-muted">{card.body}</span>
              <span className="mt-1.5 flex items-center gap-1.5">
                <Badge tone={selected ? "brand" : "neutral"}>{card.badge}</Badge>
                {card.meta ? <span className="truncate font-mono text-[11px] text-muted">{card.meta}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
      {choice === "gemini" && currentProvider !== "gemini" ? (
        <p className="text-[12px] leading-relaxed text-muted">
          Gemini needs <code className="font-mono text-[12px]">GOOGLE_API_KEY</code> in .env. If it is missing, the
          switch will be refused and this guide will stay here - pick Local instead.
        </p>
      ) : null}
    </div>,
    // Step 3 - save pages
    <div key="save" className="space-y-3">
      <p className="text-[13px] leading-relaxed text-muted">
        Saving a page turns its text into searchable numbers (<strong className="text-ink-soft">embeddings</strong>,
        BGE-M3) so questions can find passages by meaning. Embedding runs in the background — the first save can
        take a moment while the model loads. Three pages is a good start.
      </p>
      <Field label="Page URL" htmlFor="onboarding-url">
        <Input
          id="onboarding-url"
          value={url}
          onChange={(event) => {
            setUrl(event.target.value);
            setSaveError("");
          }}
          placeholder="https://example.com/article"
          inputMode="url"
        />
      </Field>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-muted">try:</span>
        {SAMPLE_URLS.map((sample) => (
          <button
            key={sample.url}
            type="button"
            onClick={() => setUrl(sample.url)}
            className="rounded-md border border-line px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:text-ink"
          >
            {sample.label}
          </button>
        ))}
        <span className="ms-auto inline-flex items-center gap-1 text-[12px] text-muted">
          <Check className="size-3.5 text-[color:var(--brand)]" aria-hidden /> {savedCount} of 3 saved in setup
        </span>
      </div>
      {saveError ? <p className="text-[12.5px] text-[color:var(--danger)]">{saveError}</p> : null}
      <Button variant="secondary" size="sm" onClick={() => void saveUrl()} disabled={saving || !url.trim()} loading={saving}>
        Save page
      </Button>
    </div>,
    // Step 4 - first question
    <div key="question" className="space-y-3">
      <p className="text-[13px] leading-relaxed text-muted">
        {savedCount > 0 || (summary.data?.documents ?? 0) > 0
          ? "Your pages are saved. Ask the question below and Chat will answer with citations to the exact passages."
          : "No pages saved yet — the question below will wait as a draft in Chat until your first page exists. Save one any time with “New page”."}
      </p>
      <Field label="Your first question" htmlFor="onboarding-question">
        <Input
          id="onboarding-question"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="What is this page about?"
        />
      </Field>
      <p className="text-[12px] leading-relaxed text-muted">
        Prefer to explore first? Finish now — the sidebar (or Ctrl+K search) is all you need, and this guide can be
        reopened from the Home page anytime.
      </p>
    </div>,
  ];

  const footer = (
    <div className="flex w-full items-center gap-2">
      <button type="button" onClick={dismiss} className="text-[12.5px] text-muted transition-colors hover:text-ink">
        Skip setup
      </button>
      <span className="ms-auto flex items-center gap-2">
        {step > 0 ? (
          <Button variant="ghost" size="sm" onClick={() => setStep((value) => Math.max(0, value - 1))}>
            Back
          </Button>
        ) : null}
        {step === 0 ? (
          <Button variant="primary" size="sm" onClick={() => setStep(1)}>
            Continue
          </Button>
        ) : step === 1 ? (
          <Button variant="primary" size="sm" onClick={() => void applyAndContinue()} loading={switchProviders.isPending} disabled={!choice}>
            {choice && choice !== currentProvider ? "Apply & continue" : "Continue"}
          </Button>
        ) : step === 2 ? (
          <Button variant="primary" size="sm" onClick={() => setStep(3)}>
            Continue
          </Button>
        ) : (
          <>
            <Button variant="ghost" size="sm" onClick={dismiss}>
              Finish
            </Button>
            <Button variant="primary" size="sm" icon={<MessageSquare className="size-3.5" aria-hidden />} onClick={askFirstQuestion}>
              Ask in Chat
            </Button>
          </>
        )}
      </span>
    </div>
  );

  return (
    <Modal
      open={open}
      onOpenChange={(value) => (value ? setOpen(true) : dismiss())}
      title="Set up Browser Intelligence"
      description={`Step ${step + 1} of 4 · ${STEPS[step]}`}
      footer={footer}
      size="md"
    >
      <div className="space-y-4 px-4 py-4">
        <div className="flex items-center gap-1.5" aria-hidden>
          {STEPS.map((label, index) => (
            <span key={label} className={cn("h-1.5 flex-1 rounded-full", index <= step ? "bg-accent" : "bg-surface-3")} />
          ))}
        </div>
        <h3 className="text-[16px] font-semibold tracking-tight text-ink">{STEPS[step]}</h3>
        {bodies[step]}
        {saving ? (
          <p className="flex items-center gap-1.5 text-[12px] text-muted">
            <Loader2 className="size-3.5 animate-spin" aria-hidden /> Saving and embedding…
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

export default OnboardingWizard;
