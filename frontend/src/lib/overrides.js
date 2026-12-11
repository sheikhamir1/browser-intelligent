/**
 * Mapping between three places the same knobs live:
 *
 *   1. the backend defaults exposed by `GET /api/config` (source of truth),
 *   2. the local override bag in `store/settingsStore.js` (sparse - only what the
 *      user actually changed),
 *   3. the two API surfaces that accept them:
 *        - `ChatRequest.retrieval` (per question): top_k, candidate_k, hybrid,
 *          rerank, min_similarity, max_chunks_per_document, rewrite_query
 *        - `ConversationUpdate` (per thread): model, temperature, max_tokens,
 *          top_p, system_prompt, retrieval_overrides - where the retrieval keys
 *          are spelled `enable_hybrid_search` / `enable_reranking`.
 *
 * The key-name difference is exactly the kind of thing that silently no-ops, so
 * the translation is centralised and unit-tested rather than repeated at call
 * sites.
 */

/** Retrieval keys accepted by `ChatRequest.retrieval`. */
export const CHAT_RETRIEVAL_KEYS = [
  "top_k",
  "candidate_k",
  "hybrid",
  "rerank",
  "min_similarity",
  "max_chunks_per_document",
  "rewrite_query",
  "hyde",
];

/** Generation keys that only exist on the conversation object. */
export const CONVERSATION_GENERATION_KEYS = ["model", "temperature", "max_tokens", "top_p", "system_prompt"];

/** `retrieval` -> `retrieval_overrides` spelling difference (backend schema). */
const RETRIEVAL_TO_OVERRIDE = {
  hybrid: "enable_hybrid_search",
  rerank: "enable_reranking",
  hyde: "enable_query_expansion",
  top_k: "top_k",
  candidate_k: "candidate_k",
  min_similarity: "min_similarity",
  max_chunks_per_document: "max_chunks_per_document",
};

/** Server defaults for every knob we expose, flattened from `/api/config`. */
export function serverDefaults(config) {
  const retrieval = config?.retrieval ?? {};
  const llm = config?.llm ?? {};
  return {
    top_k: retrieval.top_k ?? 6,
    candidate_k: retrieval.candidate_k ?? 25,
    hybrid: retrieval.hybrid_enabled ?? true,
    rerank: retrieval.rerank_enabled ?? false,
    rewrite_query: retrieval.query_rewrite_enabled ?? true,
    hyde: retrieval.query_expansion_enabled ?? false,
    min_similarity: retrieval.min_similarity ?? 0.2,
    max_chunks_per_document: retrieval.max_chunks_per_document ?? 2,
    context_token_budget: retrieval.context_token_budget ?? 12000,
    model: llm.model ?? null,
    fast_model: llm.fast_model ?? null,
    temperature: llm.temperature ?? 0.2,
    max_tokens: llm.max_tokens ?? 2048,
    top_p: llm.top_p ?? 0.95,
    // Not in /api/config; kept so the UI has a value to show before the first
    // conversation is loaded. The backend applies its own prompt when null.
    system_prompt: null,
  };
}

/** Effective values = server defaults <- local overrides <- open thread's own overrides. */
export function resolveValues({ config, overrides = {}, conversation }) {
  const base = serverDefaults(config);
  const threadRetrieval = conversation?.retrieval_overrides ?? {};
  const merged = { ...base, ...overrides };
  // Thread overrides win over the local bag but only for the keys they set, and
  // they use the *stored* spelling, so translate before merging.
  if (threadRetrieval.enable_hybrid_search !== undefined) merged.hybrid = threadRetrieval.enable_hybrid_search;
  if (threadRetrieval.enable_reranking !== undefined) merged.rerank = threadRetrieval.enable_reranking;
  for (const key of ["top_k", "candidate_k", "min_similarity", "max_chunks_per_document"]) {
    if (threadRetrieval[key] !== undefined) merged[key] = threadRetrieval[key];
  }
  for (const key of CONVERSATION_GENERATION_KEYS) {
    if (conversation?.[key] !== undefined && conversation?.[key] !== null) merged[key] = conversation[key];
  }
  return merged;
}

/** Which keys differ from the server default (drives "2 overrides active" chips). */
export function diffFromServer({ config, overrides = {} }) {
  const base = serverDefaults(config);
  return Object.entries(overrides)
    .filter(([key, value]) => value !== undefined && base[key] !== value)
    .map(([key, value]) => ({ key, value, serverDefault: base[key] }));
}

/** Body fragment for `ChatRequest.retrieval` (only the keys it accepts). */
export function chatRetrievalPayload(overrides = {}) {
  const out = {};
  for (const key of CHAT_RETRIEVAL_KEYS) if (overrides[key] !== undefined) out[key] = overrides[key];
  return Object.keys(out).length ? out : undefined;
}

/** `ConversationUpdate.retrieval_overrides` fragment (stored spelling). */
export function conversationRetrievalOverrides(overrides = {}) {
  const out = {};
  for (const [localKey, storedKey] of Object.entries(RETRIEVAL_TO_OVERRIDE)) {
    if (overrides[localKey] !== undefined) out[storedKey] = overrides[localKey];
  }
  return Object.keys(out).length ? out : undefined;
}

/** PATCH body that pins the current knobs to the open conversation. */
export function conversationPatch(overrides = {}) {
  const body = {};
  for (const key of CONVERSATION_GENERATION_KEYS) if (overrides[key] !== undefined) body[key] = overrides[key];
  const retrieval = conversationRetrievalOverrides(overrides);
  if (retrieval) body.retrieval_overrides = retrieval;
  return body;
}

/**
 * Read a thread's stored settings back into the local override bag, so opening an
 * old conversation shows what it was actually configured with.
 */
export function overridesFromConversation(conversation) {
  if (!conversation) return {};
  const out = {};
  const stored = conversation.retrieval_overrides ?? {};
  if (stored.enable_hybrid_search !== undefined) out.hybrid = stored.enable_hybrid_search;
  if (stored.enable_reranking !== undefined) out.rerank = stored.enable_reranking;
  for (const key of ["top_k", "candidate_k", "min_similarity", "max_chunks_per_document"]) {
    if (stored[key] !== undefined) out[key] = stored[key];
  }
  if (stored.document_ids) out.document_ids = stored.document_ids;
  if (stored.collection_ids) out.collection_ids = stored.collection_ids;
  for (const key of CONVERSATION_GENERATION_KEYS) {
    if (conversation[key] !== undefined && conversation[key] !== null) out[key] = conversation[key];
  }
  return out;
}

/** One-line summary for the composer chip, e.g. "top_k 8 · rerank on". */
export function describeOverrides(overrides = {}, config) {
  const base = serverDefaults(config);
  const parts = [];
  const order = ["top_k", "candidate_k", "min_similarity", "max_chunks_per_document", "hybrid", "rerank", "rewrite_query", "hyde", "temperature", "max_tokens", "top_p"];
  for (const key of order) {
    const value = overrides[key];
    if (value === undefined || value === base[key]) continue;
    if (typeof value === "boolean") parts.push(`${key} ${value ? "on" : "off"}`);
    else if (key === "min_similarity") parts.push(`floor ${Number(value).toFixed(2)}`);
    else parts.push(`${key} ${value}`);
  }
  return parts.join(" · ");
}
