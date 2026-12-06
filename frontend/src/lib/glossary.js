/**
 * Plain-language glossary (F-USR-03): one definition per concept, written for
 * a non-technical reader. `Term` renders the dotted-underline label with this
 * text as its tooltip; keep definitions to one or two short sentences.
 */
export const GLOSSARY = {
  embedding:
    "An embedding turns text into numbers that capture its meaning, so search can find passages by idea — not just by exact words.",
  chunk:
    "A chunk is one small piece of a saved page (a section or a few paragraphs). The AI reads chunks, not whole pages.",
  vectorSpace:
    "The embedding model and size your vectors were made with. Mixing models makes old vectors meaningless — that's why switching models asks for a re-index.",
  reranker:
    "After search finds candidates, a reranker re-orders them by true relevance, so the best passage ends up first.",
  hybrid:
    "Hybrid search runs meaning-based (vector) and exact-word (keyword) search together and merges the results — the best of both.",
  keyword:
    "Keyword search matches your exact words — names, codes, error strings — the way Ctrl+F does, but across every saved page.",
  fusion:
    "Reciprocal rank fusion merges two ranked lists by position: passages both lists rank highly bubble to the top.",
  topk:
    "How many passages to fetch per search. More finds more (but slower and noisier); fewer is sharper but might miss the answer.",
  similarityFloor:
    "Passages less similar than this are treated as not relevant and dropped before ranking.",
  hyde:
    "HyDE makes the AI draft a pretend answer first, then searches using that draft — often better for vague questions.",
  corpus:
    "Your corpus is everything saved in this library — every page, note and file the AI can search.",
  reindex:
    "Re-indexing recomputes every chunk's embedding numbers. Needed after changing the embedding model or chunk size, or when vectors look stale.",
  contextBudget:
    "How much text the AI may read per question, measured in tokens. Bigger means more complete answers — and slower, costlier ones.",
};

/** Definition for a glossary key, or null when the key is unknown. */
export function glossaryTerm(key) {
  return GLOSSARY[key] ?? null;
}
