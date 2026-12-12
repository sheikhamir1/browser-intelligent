# Supported models reference

Which models are allowed into each of the app's three model slots — and which
popular models are **not**, however good they look elsewhere. Read this as gates,
not as a shopping list: ✅ DO means “passes every gate for this deployment”,
❌ DON'T means “looks tempting, breaks something here.” The live version of the
data is `GET /api/providers/models` (Settings → Models); this file is the
static, copy-pasteable form (U-DOC-05).

## Fixed architecture (this deployment)

- **Vector space in this deployment is `ollama:bge-m3@1024d` (per `.env.example`).** The pgvector
  column is 1024-wide (`EMBEDDING_DIMENSION=1024` in this repo's `.env.example`),
  built around **BGE-M3** (1024-d, multilingual, 8k context). Treat **1024 as fixed**:
  an embedding model is a DO only if it emits exactly 1024 numbers in this deployment
  (natively, or by truncation set to 1024). Anything else is a DON'T — it does not
  “switch the dimension,” it breaks the column. (Code default is `nomic-embed-text` @768d;
  the `.env.example` pin is what makes it 1024d/BGE-M3.)
- **Chat and embedding are independent arms.** `LLM_PROVIDER` and
  `EMBEDDING_PROVIDER` are separate switches; all four hosted/local combinations
  are legal. Only the chat arm can be overridden per question
  (`ChatRequest.provider` / `ChatRequest.model`); embedding and reranker are
  process-level (.env + restart).
- **Only implemented providers exist.** Chat: `gemini`, `nvidia`, `openai`, `ollama`,
  `offline`. Embedding: `gemini`, `ollama`, `local` (hashed fallback). A great model behind
  a provider with no code arm (Anthropic, Cohere, Voyage…) is a DON'T here,
  however free its tier is.
- **Names are provider-shaped.** Ollama = `name:tag`, pulled locally first.
  Gemini = plain name, no `:` or `/`. Cross-shaped names are dropped, not fixed.

## Copy-paste prompt

> I run a local-first RAG app (Postgres + pgvector) whose vector space is fixed
> to **BGE-M3 at 1024 dimensions** (`EMBEDDING_DIMENSION=1024`). It has three
> model slots. For each slot, classify every candidate model as ✅ DO or ❌ DON'T
> with a one-line reason, separately for **local** and **remote/free-tier** models:
>
> 1. **Chat/LLM** — provider must be Ollama (pulled `name:tag` instruct model) or
>    Gemini (plain API name). Must be a text chat/instruct model with enough
>    context for retrieved passages. Embedding, image, TTS, or live-audio models
>    are automatic DON'Ts, as are models from providers with no code arm.
> 2. **Embedding** — provider must be Ollama or Gemini, and the model must emit
>    **exactly 1024 dimensions in this deployment** (native 1024, or MRL
>    truncation explicitly set to 1024). Any other width (768, 384, 1536 native
>    without truncation…) is an automatic DON'T. Remember BGE-M3 is the incumbent.
> 3. **Reranker** — either a **local cross-encoder HuggingFace folder**
>    (`config.json` + weights + tokenizer, via `RERANKER_MODEL_PATH`), or the
>    **chat model as an LLM judge** (listwise, when no local folder is set).
>    Hosted rerank APIs and bi-encoder embedding models used as rerankers are
>    automatic DON'Ts. A ~1B judge that cannot follow the JSON ranking format
>    is a DON'T for the judge role.
>
> Never suggest changing the 1024 dimension to fit a model. If a model fails a
> gate, say which gate and stop.

## 1 · Chat / LLM

Gate: implemented provider (`ollama` pulled instruct model, or Gemini text
model), text in/out, context comfortably above the retrieved context, name in
provider shape.

✅ **DO — local (Ollama, `ollama pull` first)**
- `llama3.2:1b` — tiny/fast; fine for quick answers and background chores.
- `llama3.2:3b` — still laptop-friendly, noticeably better answers.
- `llama3.1:8b` — the default-quality local option; enough GPU/CPU headroom needed.
- `qwen2.5:7b` — strong local instruct model, good multilingual manners.

✅ **DO — remote/free-tier (Gemini API; add the name to `GEMINI_LLM_MODELS`)**
- `gemini-3.1-flash-lite` — the capacity fallback when the 3.5 family is 503ing (`GEMINI_FAST_MODEL` default remains `gemini-3.5-flash-lite`).
- `gemini-3.5-flash-lite` — fastest, most cost-effective 3.5 model; high-throughput pick.
- `gemini-2.5-flash-lite` — budget 2.5 still served via API; cheap and quick.
- `gemini-3.8-flash` — stronger stable Flash when answers matter more than speed.

❌ **DON'T**
- `bge-m3` (or any embedding model) as chat — it only returns vectors, writes no answers.
- Image/TTS/Live Gemini models (`*-image`, `*-tts`, `*-live`) — wrong modality for text chat.
- `gemini-2.0-flash` / `gemini-2.0-flash-lite` — shut down.
- `gemini-2.5-flash`, `gemini-2.5-pro` — still offered in `GEMINI_LLM_MODELS`; prefer the 3.5 family for new pins.
- Any Ollama name not actually pulled, or a 32B+ pulled model on an 8 GB GPU — it will not load/run acceptably.
- OpenAI/Claude/etc. model names — no provider arm exists in this codebase.
- `offline` considered a “model” — it is the extractive fallback arm, not a generative LLM.

## 2 · Embedding

Gate: implemented provider (`ollama` or `gemini`) **and exactly 1024 output
dimensions in this deployment** for both documents and queries. This is the
tightest gate in the system — width is destiny.

✅ **DO — local (Ollama)**
- `bge-m3` — **the incumbent**: native 1024-d, multilingual (100+ languages), 8k context.
- `mxbai-embed-large` — native 1024-d, English-strong general embedder.
- Any other **pulled** Ollama model emitting exactly 1024 dimensions works even
  if it is not in the UI's starter list — pull the tag first; the width gate still applies.

✅ **DO — remote/free-tier (Gemini only — the only implemented remote arm)**
- `gemini-embedding-001` — flexible output (128–3072); this deployment sets `output_dimensionality=1024` (`EMBEDDING_DIMENSION=1024`), while the code default dimension is 768. Free tier via AI Studio (rate-limited). Incumbent alternative to BGE-M3 only after a full re-embed.
- `gemini-embedding-2` @ **1024** — same flexible sizing; note it uses task instructions in the prompt instead of `task_type`, and its space is incompatible with 001 (full re-embed either way).

❌ **DON'T**
- `nomic-embed-text` (768), `snowflake-arctic-embed-m-v2.0` (768), `text-embedding-004` (768) — excellent models, wrong width for this 1024 column.
- `all-minilm` (384), `bge-small` (384) — too small; also wrong width.
- `gemini-embedding-001` at its default 3072 (or at 768) — right model, wrong setting: DO only pinned to 1024.
- `text-embedding-3-small/large`, Voyage/Cohere embeddings — right idea, no provider arm in this codebase.
- Mixing models (documents with one, queries with another) — vectors from different models are incomparable even at the same width.
- `local` hashed embeddings presented as semantic search — keyless fallback for tests/demos; lexical only.

## 3 · Reranker

Gate: **either** a local cross-encoder HuggingFace folder (`config.json` +
weights + tokenizer) selected by `RERANKER_MODEL_PATH` (+ `RERANKER_DEVICE`),
**or** the chat model as an LLM listwise judge when no folder is set. Nothing
else exists in this codebase.

✅ **DO — local cross-encoder folders (download the folder, point the path at it)**
- `reranker_models/ms-marco-MiniLM-L12-v2` (local copy of `cross-encoder/ms-marco-MiniLM-L-12-v2`) — the offered local option; reranking itself is opt-in (`ENABLE_RERANKING`, off in code by default; `.env.example` turns it on).
- `cross-encoder/ms-marco-MiniLM-L-6-v2` — smaller/faster sibling for weaker hardware.
- `BAAI/bge-reranker-base` — stronger general reranker; heavier download + slower scoring.
- `BAAI/bge-reranker-v2-m3` — multilingual reranker, matches BGE-M3's language coverage.

✅ **DO — remote/free-tier LLM judges (only with `RERANKER_MODEL_PATH` empty)**
- `gemini-3.1-flash-lite` as judge — fast enough for listwise ranking (capacity fallback family).
- `gemini-3.5-flash-lite` as judge — cheapest/fastest judge option.
- `gemini-2.5-flash-lite` as judge — budget judge while it remains served.
- `gemini-3.8-flash` as judge — best judgment quality when rerank precision matters most.
- (Local judges also work: `llama3.1:8b` / `qwen2.5:7b` with no folder set — bigger instruct models follow the JSON ranking format reliably.)

❌ **DON'T**
- `bge-m3` as the reranker — it is a bi-encoder embedder; it never sees query+passage together, which is the entire point of a cross-encoder.
- Hosted rerank APIs by name (Cohere Rerank, Voyage rerank, Jina rerank…) — no provider arm; a name is not a folder.
- `llama3.2:1b` as the LLM judge — too small to follow the ranking JSON reliably (observed returning no usable scores); keep 1B for fast chat/background work only.
- A bare weights file or repo page URL — the path must contain config + tokenizer + weights; anything partial fails to load and reranking silently stands down.
- Setting a folder path **and** expecting LLM judging — the folder wins whenever `RERANKER_MODEL_PATH` is set.

## The one-line version

Chat: any pulled Ollama instruct model or plain-named Gemini text model ✅ ·
Embedding: Ollama/Gemini only, exactly **1024-d** (BGE-M3 is the standard in this deployment; code default is 768d/nomic-embed-text) ✅ ·
Reranker: local cross-encoder folder, or the chat model as judge ✅ ·
Everything else, however popular: ❌.
