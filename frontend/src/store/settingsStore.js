/**
 * Client-side preference store (zustand).
 *
 * Two things live here, and only these two:
 *   1. retrieval/generation *overrides* that the user picks in Settings, kept
 *      sparse so an untouched field continues to use the server default (that is
 *      what makes the backend config the source of truth);
 *   2. interface preferences (theme is handled in lib/theme.js, not here, so it
 *      can be applied before React mounts).
 *
 * Anything a user might want back after a reload belongs here; anything that
 * belongs to a document, conversation or the server does not.
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";

/** Retrieval + generation knobs that map 1:1 onto the backend's override fields. */
export const OVERRIDE_KEYS = [
  "top_k",
  "candidate_k",
  "hybrid",
  "rerank",
  "min_similarity",
  "max_chunks_per_document",
  "rewrite_query",
  "hyde",
  "temperature",
  "max_tokens",
  "top_p",
  // Which engine answers (gemini|ollama|offline) and which model within it. Both
  // ride in the same sparse bag; `provider` is what makes the chat picker able to
  // route a question to the OTHER engine than the server default, per request.
  "provider",
  "model",
  "system_prompt",
];

/** Bounds for the Settings sliders (server schema uses the same ranges). */
export const RANGES = {
  top_k: { min: 1, max: 20, step: 1, label: "Passages used (top_k)", hint: "Chunks handed to the model per question" },
  candidate_k: { min: 5, max: 100, step: 5, label: "Candidates per arm", hint: "Recall pool before fusion" },
  min_similarity: {
    min: 0,
    max: 0.9,
    step: 0.05,
    label: "Similarity floor",
    hint: "Below this the corpus is treated as empty - raise it to fight hallucination",
  },
  max_chunks_per_document: { min: 1, max: 6, step: 1, label: "Max chunks per document", hint: "Diversity cap" },
  temperature: { min: 0, max: 1, step: 0.05, label: "Temperature", hint: "0 = deterministic, 1 = creative" },
  top_p: { min: 0.1, max: 1, step: 0.05, label: "Top-p", hint: "Nucleus sampling cut-off" },
  max_tokens: { min: 256, max: 8192, step: 256, label: "Max answer tokens", hint: "Hard cap on the generated answer" },
};

const initialState = {
  /** Sparse override map, sent as `retrieval` (subset) + persisted per conversation. */
  overrides: {},
  /** Stream tokens (off = single non-streaming request, simpler error surface). */
  streaming: true,
  /** Show per-stage retrieval timings under each answer. */
  showRetrievalDebug: true,
  /** Auto-refresh while an ingestion job is running (seconds). */
  jobPollMs: 2500,
  /** Open the citation rail next to the answer on wide screens. */
  showSourceRail: true,
  /** Open the conversation-history panel inside Chat on wide screens. */
  showHistoryPanel: true,
  /** Adaptive RAG: let the model decide whether to retrieve, answer directly, or ask back. */
  adaptiveRouting: true,
  /** UI language for the shell chrome (lib/i18n.js); persisted with the rest. */
  locale: "en",
};

export const useSettings = create(
  persist(
    (set, get) => ({
      ...initialState,

      setStreaming: (value) => set({ streaming: value }),
      setShowRetrievalDebug: (value) => set({ showRetrievalDebug: value }),
      setShowSourceRail: (value) => set({ showSourceRail: value }),
      setShowHistoryPanel: (value) => set({ showHistoryPanel: value }),
      setJobPollMs: (value) => set({ jobPollMs: value }),
      setAdaptiveRouting: (value) => set({ adaptiveRouting: value }),
      setLocale: (value) => set({ locale: value === "ar" ? "ar" : "en" }),

      /** Set one override; `null`/`undefined` removes it (back to server default). */
      setOverride(key, value) {
        if (!OVERRIDE_KEYS.includes(key)) return;
        const next = { ...get().overrides };
        if (value === null || value === undefined || value === "") delete next[key];
        else next[key] = value;
        set({ overrides: next });
      },

      /** Bulk write, used by "apply to conversation" round-trips. */
      setOverrides(patch) {
        set({ overrides: { ...get().overrides, ...patch } });
      },

      clearOverrides() {
        set({ overrides: {} });
      },

      /**
       * Drop only the engine pin (`provider` + `model`), keeping retrieval knobs.
       *
       * This is what makes "the server default moved" win over a pin made
       * earlier: the pin survived a provider switch, kept the chat bar showing
       * the OLD engine, and silently overrode the new default on every
       * question. A deliberate pin is still a pin - this only runs when the
       * server's own arm changes, and the caller says so in a toast.
       */
      resetProviderPin() {
        const next = { ...get().overrides };
        delete next.provider;
        delete next.model;
        set({ overrides: next });
      },

      /** Just the retrieval subset, which is what ChatRequest.retrieval accepts. */
      retrievalPayload() {
        const { overrides } = get();
        const retrievalKeys = [
          "top_k",
          "candidate_k",
          "hybrid",
          "rerank",
          "min_similarity",
          "max_chunks_per_document",
          "rewrite_query",
        ];
        const out = {};
        for (const key of retrievalKeys) if (overrides[key] !== undefined) out[key] = overrides[key];
        // Adaptive routing is a retrieval-time behaviour, not a generation knob, but
        // it rides in the same per-request payload so the Settings toggle takes effect
        // without a backend restart.
        out.adaptive_routing = get().adaptiveRouting;
        return Object.keys(out).length ? out : undefined;
      },
    }),
    {
      name: "browser-intelligence:settings",
      version: 2,
      // Only user preferences, never transient UI state.
      partialize: (state) => ({
        overrides: state.overrides,
        streaming: state.streaming,
        showRetrievalDebug: state.showRetrievalDebug,
        showSourceRail: state.showSourceRail,
        showHistoryPanel: state.showHistoryPanel,
        jobPollMs: state.jobPollMs,
        adaptiveRouting: state.adaptiveRouting,
      }),
    },
  ),
);
