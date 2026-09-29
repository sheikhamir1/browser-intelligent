/**
 * Override-mapping tests.
 *
 * The bug class these prevent: the per-question payload says `hybrid`, the stored
 * conversation says `enable_hybrid_search`. A typo or a copy-paste between the two
 * is accepted silently by Pydantic (extra keys are ignored), so the only way to
 * catch it is to assert the translation.
 */
import { describe, expect, it } from "vitest";

import {
  chatRetrievalPayload,
  conversationPatch,
  describeOverrides,
  diffFromServer,
  overridesFromConversation,
  resolveValues,
  serverDefaults,
} from "@/lib/overrides.js";

const CONFIG = {
  llm: { model: "gemini-2.5-flash", temperature: 0.2, max_tokens: 2048, top_p: 0.95 },
  retrieval: {
    top_k: 6,
    candidate_k: 25,
    hybrid_enabled: true,
    rerank_enabled: false,
    query_rewrite_enabled: true,
    min_similarity: 0.2,
    max_chunks_per_document: 2,
    context_token_budget: 12000,
  },
  chunking: { chunk_size_words: 400, chunk_overlap_words: 80 },
  embeddings: { model: "gemini-embedding-001", dimension: 768 },
};

describe("serverDefaults", () => {
  it("falls back to something sane when /api/config has not loaded yet", () => {
    const defaults = serverDefaults(undefined);
    expect(defaults.top_k).toBe(6);
    expect(defaults.hybrid).toBe(true);
    expect(defaults.model).toBeNull();
  });

  it("reads the nested config shape the backend actually returns", () => {
    expect(serverDefaults(CONFIG)).toMatchObject({ top_k: 6, min_similarity: 0.2, temperature: 0.2 });
  });
});

describe("resolveValues", () => {
  it("lets local overrides win over server defaults", () => {
    expect(resolveValues({ config: CONFIG, overrides: { top_k: 12, rerank: true } })).toMatchObject({
      top_k: 12,
      rerank: true,
      hybrid: true,
    });
  });

  it("lets the open conversation win over the local bag, using the stored spelling", () => {
    const values = resolveValues({
      config: CONFIG,
      overrides: { top_k: 12, hybrid: true },
      conversation: { retrieval_overrides: { top_k: 3, enable_hybrid_search: false }, temperature: 0.8 },
    });
    expect(values.top_k).toBe(3);
    expect(values.hybrid).toBe(false);
    expect(values.temperature).toBe(0.8);
  });
});

describe("payload translation", () => {
  it("keeps only the keys ChatRequest.retrieval accepts", () => {
    expect(
      chatRetrievalPayload({ top_k: 9, hybrid: false, temperature: 0.9, system_prompt: "nope", candidate_k: 40 }),
    ).toEqual({ top_k: 9, hybrid: false, candidate_k: 40 });
  });

  it("returns undefined for an empty bag so the field is omitted entirely", () => {
    expect(chatRetrievalPayload({})).toBeUndefined();
    expect(conversationPatch({})).toEqual({});
  });

  it("renames hybrid/rerank to the stored conversation spelling", () => {
    const patch = conversationPatch({ hybrid: false, rerank: true, top_k: 4, temperature: 0.1, system_prompt: "x" });
    expect(patch.retrieval_overrides).toEqual({ enable_hybrid_search: false, enable_reranking: true, top_k: 4 });
    expect(patch.temperature).toBe(0.1);
    expect(patch.system_prompt).toBe("x");
    // Generation-only keys must not leak into retrieval_overrides.
    expect(patch.retrieval_overrides.temperature).toBeUndefined();
  });

  it("round-trips a conversation's stored settings back into overrides", () => {
    const overrides = overridesFromConversation({
      temperature: 0.5,
      model: "gemini-2.5-pro",
      retrieval_overrides: { enable_hybrid_search: true, enable_reranking: false, top_k: 11, document_ids: ["a"] },
    });
    expect(overrides).toMatchObject({ hybrid: true, rerank: false, top_k: 11, temperature: 0.5, model: "gemini-2.5-pro" });
    // ...and back out again identically.
    expect(conversationPatch(overrides).retrieval_overrides).toMatchObject({ enable_hybrid_search: true, enable_reranking: false, top_k: 11 });
  });
});

describe("describeOverrides / diffFromServer", () => {
  it("summarises only what differs from the server", () => {
    expect(describeOverrides({ top_k: 6, rerank: true, min_similarity: 0.45 }, CONFIG)).toBe("floor 0.45 · rerank on");
    expect(describeOverrides({}, CONFIG)).toBe("");
  });

  it("lists the diff with the server value for the revert affordance", () => {
    expect(diffFromServer({ config: CONFIG, overrides: { top_k: 6, candidate_k: 60 } })).toEqual([
      { key: "candidate_k", value: 60, serverDefault: 25 },
    ]);
  });
});
