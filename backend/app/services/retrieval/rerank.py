"""
Optional LLM listwise reranking.

Bi/cross-encoders are the usual choice, but they need a local model (hundreds of
MB, GPU or slow CPU) which fights the "runs anywhere, zero setup" goal. A single
Gemini call over compact candidate excerpts gets most of the benefit: the model
sees the question next to every passage at once and can compare them, which is
precisely the ranking signal a bi-encoder embedding cannot express.

It is therefore **opt-in** (``ENABLE_RERANKING=true``): it costs one extra model
call (~0.4-1.5 s) and its output is advisory - any parse or provider error falls
back to the fusion order instead of failing the request.
"""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from pathlib import Path

from app.core.config import settings
from app.core.logging import get_logger, log_data
from app.services.providers.llm import get_chat_model, supports_extras
from app.services.retrieval.search import RetrievedChunk
from app.utils.text import truncate

logger = get_logger(__name__)

_EXCERPT_CHARS = 420

#: Lazy-loaded cross-encoder model (None until first use).
_CROSS_ENCODER = None
_CROSS_ENCODER_PATH = None

RERANK_SYSTEM = """You are a strict retrieval relevance judge for a personal knowledge base.
Rank the candidate passages by how well they help ANSWER the question.

Rules:
- Judge usefulness for answering, not topical similarity.
- A passage that states a fact, number, step, or definition the answer needs is highly relevant.
- A passage that merely shares words with the question but says nothing useful is NOT relevant.
- Rate 0-10. Use the full range; 0 means "irrelevant, would mislead if used".
Return JSON only."""

RERANK_TEMPLATE = """Question:
{question}

Candidates (id: excerpt):
{candidates}

Return JSON exactly of this shape:
{{"ranking": [{{"id": <int>, "score": <0-10 number>, "reason": "<=12 words"}}]}}
Include every candidate id exactly once."""

_JSON_BLOCK = re.compile(r"\{.*\}", re.S)


def _cross_encoder_device() -> str | None:
    """Resolve ``RERANKER_DEVICE`` to a concrete torch device name.

    ``auto`` picks CUDA when a CUDA-enabled torch build is installed and a GPU is
    visible; with the default CPU-only torch wheel it resolves to CPU. An explicit
    ``cuda`` request that cannot be honoured falls back to CPU with a warning, so a
    misconfigured deployment degrades instead of failing every search.
    """
    requested = (settings.reranker_device or "auto").strip().lower()
    if requested == "cpu":
        return "cpu"
    try:
        import torch

        cuda_available = torch.cuda.is_available()
    except Exception:
        return None
    if requested == "auto":
        return "cuda" if cuda_available else "cpu"
    if requested == "cuda" and not cuda_available:
        logger.warning(
            "reranker cuda requested but unavailable; falling back to cpu",
            extra=log_data(device=requested),
        )
        return "cpu"
    return requested if requested in {"cuda", "cpu"} else None


def _load_cross_encoder():
    """Lazy-load the local cross-encoder reranker from ``RERANKER_MODEL_PATH``."""
    global _CROSS_ENCODER, _CROSS_ENCODER_PATH
    path = settings.reranker_model_path
    if not path:
        return None
    if _CROSS_ENCODER is not None and _CROSS_ENCODER_PATH == path:
        return _CROSS_ENCODER
    try:
        from sentence_transformers import CrossEncoder

        model_path = Path(path)
        if not model_path.exists():
            logger.warning(
                "reranker model path not found",
                extra=log_data(path=str(model_path)),
            )
            return None
        device = _cross_encoder_device()
        if device:
            _CROSS_ENCODER = CrossEncoder(str(model_path), device=device)
        else:
            _CROSS_ENCODER = CrossEncoder(str(model_path))
        _CROSS_ENCODER_PATH = path
        logger.info(
            "local reranker loaded",
            extra=log_data(path=str(model_path), device=device or "default"),
        )
        return _CROSS_ENCODER
    except Exception as exc:  # noqa: BLE001 - optional arm
        logger.warning(
            "reranker model load failed; falling back to LLM reranking",
            extra=log_data(error=str(exc)[:200]),
        )
        return None


def rerank_with_cross_encoder(
    question: str, hits: Sequence[RetrievedChunk], *, top_n: int | None = None
) -> list[RetrievedChunk]:
    """
    Re-order ``hits`` using a local cross-encoder reranker.

    Scores each (question, passage) pair directly — more accurate than
    bi-encoder similarity alone, especially for multi-word queries and
    non-English passages (bge-m3 embeddings + cross-encoder reranking is a
    strong multilingual combination for Hindi, Urdu, Arabic, Chinese, etc.).
    """
    if len(hits) < 2:
        return list(hits)

    model = _load_cross_encoder()
    if model is None:
        return list(hits)

    # Batch size comes from the cross-encoder model's own setting, so scoring is
    # paced for that model rather than scoring every pair in one opaque call.
    batch = max(1, settings.rerank_cross_encoder_batch)
    candidates = list(hits)[:batch]
    pairs = [
        (
            question,
            truncate(
                hit.retrieval_text if hasattr(hit, "retrieval_text") else hit.content, 512
            ),
        )
        for hit in candidates
    ]
    try:
        scores = model.predict(pairs, batch_size=batch, show_progress_bar=False)
    except Exception as exc:  # noqa: BLE001 - advisory step
        logger.warning("cross-encoder rerank failed", extra=log_data(error=str(exc)[:200]))
        return list(hits)

    scored = list(zip(candidates, scores, strict=False))
    scored.sort(key=lambda item: item[1], reverse=True)
    ranked = [item[0] for item in scored]
    for position, hit in enumerate(ranked, start=1):
        hit.rerank_score = float(scored[position - 1][1])
        hit.rank = position
        hit.citation = position

    tail = list(hits)[len(candidates) :]
    output = ranked + tail
    return output[:top_n] if top_n else output


async def rerank_with_llm(
    question: str, hits: Sequence[RetrievedChunk], *, top_n: int | None = None
) -> list[RetrievedChunk]:
    """
    Re-order ``hits`` by model-judged relevance.

    Returns the input order unchanged when: the chat arm is the keyless extractive
    model (no generative judgement available - a local Ollama model DOES rerank),
    fewer than 2 hits, or the response cannot be parsed. Keeping the ordering
    identical instead of a bad parse is deliberate: a misread score list would be
    worse retrieval than no reranking at all.
    """
    if len(hits) < 2 or not supports_extras():
        return list(hits)

    candidates = list(hits)[: max(1, settings.rerank_llm_candidates)]
    lines = [
        f"{index}: {truncate(hit.retrieval_text if hasattr(hit, 'retrieval_text') else hit.content, _EXCERPT_CHARS)}"
        for index, hit in enumerate(candidates, start=1)
    ]
    prompt = RERANK_TEMPLATE.format(question=question, candidates="\n".join(lines))

    try:
        model = get_chat_model(temperature=0.0, max_tokens=1024, fast=True)
        result = await model.ainvoke([("system", RERANK_SYSTEM), ("human", prompt)])
        scores = _parse_scores(_message_content(result), len(candidates))
    except Exception as exc:  # noqa: BLE001 - advisory step
        logger.warning("rerank call failed", extra=log_data(error=str(exc)[:200]))
        return list(hits)

    if not scores:
        logger.debug("rerank produced no usable scores")
        return list(hits)

    ranked: list[RetrievedChunk] = []
    for index, hit in enumerate(candidates, start=1):
        score = scores.get(index)
        if score is None:
            # Unranked candidates keep their relative position at the end.
            ranked.append(hit)
            continue
        hit.rerank_score = float(score)
        ranked.append(hit)
    ranked.sort(
        key=lambda chunk: chunk.rerank_score if chunk.rerank_score is not None else -1.0, reverse=True
    )
    for position, hit in enumerate(ranked, start=1):
        hit.rank = position
        hit.citation = position

    tail = list(hits)[len(candidates) :]
    output = ranked + tail
    return output[:top_n] if top_n else output


def _parse_scores(raw: str, expected: int) -> dict[int, float]:
    """
    Tolerant JSON extraction.

    Models sometimes wrap output in ``` fences or add prose, so we grab the first
    balanced ``{...}`` block, and fall back to a ``id: score`` line scan.
    """
    if not raw:
        return {}
    text_block = raw.strip()
    try:
        payload = json.loads(text_block)
    except json.JSONDecodeError:
        match = _JSON_BLOCK.search(text_block)
        if not match:
            return _parse_lines(text_block, expected)
        try:
            payload = json.loads(match.group(0))
        except json.JSONDecodeError:
            return _parse_lines(text_block, expected)

    ranking = payload.get("ranking") if isinstance(payload, dict) else None
    if not isinstance(ranking, list):
        return {}
    scores: dict[int, float] = {}
    for item in ranking:
        if not isinstance(item, dict):
            continue
        try:
            index = int(item.get("id"))
            score = float(item.get("score", 0))
        except (TypeError, ValueError):
            continue
        if 1 <= index <= expected:
            scores[index] = score
    return scores


def _parse_lines(text_block: str, expected: int) -> dict[int, float]:
    scores: dict[int, float] = {}
    for match in re.finditer(r"(?m)^\s*(\d{1,2})\s*[:=]\s*(\d{1,2}(?:\.\d+)?)", text_block):
        index, score = int(match.group(1)), float(match.group(2))
        if 1 <= index <= expected and 0 <= score <= 10:
            scores[index] = score
    return scores


def _message_content(message: object) -> str:
    content = getattr(message, "content", message)
    if isinstance(content, list):
        return " ".join(
            part if isinstance(part, str) else str(part.get("text", ""))
            for part in content
            if isinstance(part, (str, dict))
        )
    return str(content or "")


def rerank_batch_size() -> int:
    """
    The batch the active reranker uses, chosen per its model.

    A local cross-encoder scores ``RERANK_CROSS_ENCODER_BATCH`` (query, passage)
    pairs per predict call; LLM listwise reranking packs
    ``RERANK_LLM_CANDIDATES`` candidates into one prompt. Surfaced by the providers
    API so the batch in force for the configured reranker is observable.
    """
    if settings.reranker_model_path:
        return max(1, settings.rerank_cross_encoder_batch)
    return max(1, settings.rerank_llm_candidates)
