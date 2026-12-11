"""
Database retrieval: the vector arm, the keyword arm, and Reciprocal Rank Fusion.

Why hybrid, and why RRF
----------------------
Pure cosine search is great at paraphrase ("how do I spin up the app?") and bad at
exact symbols - error strings, function names, version numbers, model IDs - the
things people actually paste into a search box. Postgres full-text search is the
opposite. Fusing them fixes both failure modes, and it is the standard result in
every modern retrieval benchmark.

``RRF`` (Cormack et al.) fuses *ranks* rather than scores::

    score(d) = sum_arms  w_arm / (k + rank_arm(d))

with ``k = 60``. Rank fusion needs no score normalisation, so a 0.83 cosine
similarity and a ts_rank_cd of 0.011 can be combined without any calibration -
which is exactly why RRF survives corpus changes while weighted score blending
does not.

Everything here is parameterised SQL (vectors are bound, never interpolated), and
the only string-formatted parts are integers we computed ourselves.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import asdict, dataclass, field
from typing import Any

from sqlalchemy import text
from sqlalchemy.engine import Engine

from app.core.config import settings
from app.core.logging import get_logger, log_data
from app.db.database import get_engine
from app.services.embedding.service import vector_to_pgsql
from app.utils.text import make_snippet

logger = get_logger(__name__)

#: Documents in these states are searchable. PARTIAL is included on purpose: half
#: a page is far more useful than nothing, and the UI shows the status anyway.
SEARCHABLE_STATUSES = ("completed", "partial")

# --------------------------------------------------------------------------- #
# Result objects
# --------------------------------------------------------------------------- #


@dataclass
class RetrievedChunk:
    """One retrieved chunk with every score a caller might reason about."""

    chunk_id: str
    document_id: str
    chunk_index: int
    content: str
    heading_path: str | None
    title: str
    url: str
    block_type: str = "paragraph"
    token_estimate: int = 0
    #: cosine similarity in [-1, 1] (usually [0, 1] for embeddings)
    similarity: float = 0.0
    #: Postgres ts_rank_cd for the keyword arm (0 when not found by keyword)
    keyword_score: float = 0.0
    #: fused rank score (RRF) - what we actually sort by
    fused_score: float = 0.0
    #: 1-based position after fusion
    rank: int = 0
    #: rerank score/rationale, populated when reranking is enabled
    rerank_score: float | None = None
    how: list[str] = field(default_factory=list)
    #: ordinal used in prompt + citations ([1]..[k])
    citation: int = 0

    def snippet(self, query: str, max_chars: int = 320) -> str:
        return make_snippet(self.content, query, max_chars=max_chars)

    def as_dict(self, *, include_content: bool = False) -> dict[str, Any]:
        data = asdict(self)
        if not include_content:
            data.pop("content", None)
        return data

    @property
    def label(self) -> str:
        if self.heading_path:
            return f"{self.title} - {self.heading_path}"
        return self.title


@dataclass
class SearchTiming:
    vector_ms: float = 0.0
    keyword_ms: float = 0.0
    fuse_ms: float = 0.0
    rerank_ms: float = 0.0
    total_ms: float = 0.0

    def as_dict(self) -> dict[str, float]:
        return {k: round(v, 1) for k, v in asdict(self).items()}


# --------------------------------------------------------------------------- #
# SQL
# --------------------------------------------------------------------------- #

_SELECT_COLUMNS = """
    c.id AS chunk_id,
    c.document_id,
    c.chunk_index,
    c.content,
    c.heading_path,
    c.block_type,
    c.token_estimate,
    d.title AS title,
    d.url AS url,
    d.ingestion_status AS document_status
"""

_WHERE_BASE = """
    c.embedding IS NOT NULL
    AND d.ingestion_status = ANY(:statuses)
    AND d.deleted_at IS NULL
"""

_TSQUERY_FUNC = "websearch_to_tsquery"


def _doc_filter(
    documents: Sequence[str] | None,
    collections: Sequence[str] | None = None,
) -> tuple[str, dict[str, Any]]:
    """
    Optional "search only inside these documents / collections" restriction.

    Two details that are easy to get wrong and both were:

    * ``ANY(:doc_ids::uuid[])`` raises ``syntax error at or near ":"`` under
      psycopg 3 - the ``::`` cast immediately after a bind name is not parsed as a
      bind parameter inside ``text()``, so it reaches the server verbatim. The
      portable spelling is ``CAST(:param AS type)``.
    * the array must be real UUIDs, not strings: ``uuid[] = text[]`` has no
      operator class, so passing strings fails at execution time rather than
      compile time.

    ``collections`` is the collection scope: the same "restrict what retrieval
    may see" idea one level up, so a question can be asked of a named slice of
    the corpus ("only my Browser-Intelligence-notes") instead of all of it. The
    membership test is a subquery on the join table rather than a JOIN, because
    a JOIN duplicates rows for a document in several selected collections and
    would corrupt the LIMIT/rank arithmetic in the arms below. A malformed id
    narrows nothing, so it is skipped and the filter stays honest.
    """
    if not documents and not collections:
        return "", {}
    import uuid as _uuid

    def _uuids(values: Sequence[str]) -> list[_uuid.UUID]:
        out: list[_uuid.UUID] = []
        for value in values or []:
            try:
                out.append(value if isinstance(value, _uuid.UUID) else _uuid.UUID(str(value)))
            except (ValueError, AttributeError, TypeError):
                continue
        return out

    doc_ids = _uuids(documents or [])
    col_ids = _uuids(collections or [])
    clauses: list[str] = []
    params: dict[str, Any] = {}
    if doc_ids:
        clauses.append("c.document_id = ANY(CAST(:doc_ids AS uuid[]))")
        params["doc_ids"] = doc_ids
    if col_ids:
        clauses.append(
            "c.document_id IN (SELECT dc.document_id FROM document_collections dc "
            "WHERE dc.collection_id = ANY(CAST(:col_ids AS uuid[])))"
        )
        params["col_ids"] = col_ids
    if not clauses:
        return "", {}
    return " AND " + " AND ".join(clauses), params


def vector_search(
    engine: Engine,
    query_vector: Sequence[float],
    *,
    k: int,
    documents: Sequence[str] | None = None,
    collections: Sequence[str] | None = None,
    statuses: Sequence[str] = SEARCHABLE_STATUSES,
) -> list[RetrievedChunk]:
    """
    Nearest neighbours by cosine distance (``<=>``), via the HNSW index.

    ``SET LOCAL hnsw.ef_search`` widens the beam for this transaction only, so we
    get high recall on the candidate pool without a global latency hit.
    """
    extra, params = _doc_filter(documents, collections)
    sql = text(
        f"""
        WITH candidates AS (
            SELECT {_SELECT_COLUMNS},
                   1 - (c.embedding <=> CAST(:query_vector AS vector)) AS similarity,
                   c.embedding <=> CAST(:query_vector AS vector) AS distance
              FROM document_chunks c
              JOIN documents d ON d.id = c.document_id
             WHERE {_WHERE_BASE}{extra}
             ORDER BY c.embedding <=> CAST(:query_vector AS vector)
             LIMIT :k
        )
        SELECT *, ROW_NUMBER() OVER (ORDER BY distance ASC) AS rank
          FROM candidates
         ORDER BY distance ASC
        """
    )
    with engine.connect() as conn:
        # Widen the HNSW beam for this transaction only. It must run inside a
        # SAVEPOINT: pgvector registers ``hnsw.ef_search`` lazily, so on a session
        # that has not loaded the library yet the SET raises - and an uncaught
        # error would leave the connection in an aborted transaction and break the
        # very query we are trying to tune.
        try:
            with conn.begin_nested():
                # SET doesn't accept bound parameters in PostgreSQL; the value is
                # an int() here, so interpolating it is safe and intentional.
                conn.execute(text(f"SET LOCAL hnsw.ef_search = {int(max(40, k * 2))}"))
        except Exception as exc:  # noqa: BLE001 - tuning is optional, search is not
            logger.debug("hnsw.ef_search not set", extra=log_data(error=str(exc)[:120]))
        rows = (
            conn.execute(
                sql,
                {
                    **params,
                    "query_vector": vector_to_pgsql(query_vector),
                    "k": int(k),
                    "statuses": list(statuses),
                },
            )
            .mappings()
            .all()
        )
    return [_row_to_chunk(row, similarity=row["similarity"]) for row in rows]


def chunks_by_ids(
    engine: Engine,
    chunk_ids: Sequence[str],
    *,
    statuses: Sequence[str] = SEARCHABLE_STATUSES,
) -> list[RetrievedChunk]:
    """
    Fetch exact chunks by id, preserving the caller's order.

    This backs the "use only these passages" path (the retrieval lab lets the
    user pick chunks). Ranking must not be allowed to drop or reorder a selection
    the user made explicitly, so this is a direct key lookup rather than a search.
    Malformed or stale ids are skipped; an empty result means nothing usable was
    selected.
    """
    if not chunk_ids:
        return []
    import uuid as _uuid

    ids: list[_uuid.UUID] = []
    for value in chunk_ids:
        try:
            ids.append(value if isinstance(value, _uuid.UUID) else _uuid.UUID(str(value)))
        except (ValueError, AttributeError, TypeError):
            continue
    if not ids:
        return []
    sql = text(
        f"""
        SELECT {_SELECT_COLUMNS}
          FROM document_chunks c
          JOIN documents d ON d.id = c.document_id
         WHERE {_WHERE_BASE}
           AND c.id = ANY(CAST(:chunk_ids AS uuid[]))
         ORDER BY array_position(CAST(:chunk_ids AS uuid[]), c.id)
        """
    )
    with engine.connect() as conn:
        rows = (
            conn.execute(sql, {"chunk_ids": ids, "statuses": list(statuses)})
            .mappings()
            .all()
        )
    return [_row_to_chunk(row) for row in rows]


def keyword_search(
    engine: Engine,
    query: str,
    *,
    k: int,
    documents: Sequence[str] | None = None,
    collections: Sequence[str] | None = None,
    statuses: Sequence[str] = SEARCHABLE_STATUSES,
) -> list[RetrievedChunk]:
    """
    Full-text arm: GIN index over the generated tsvector, ``ts_rank_cd`` scoring.

    Two stages, because natural-language questions are the common case:

    1. ``websearch_to_tsquery`` with the query verbatim - precise, and it honours
       quotes/``OR`` typed by the user. ``websearch`` (not ``plainto``) never
       errors on arbitrary input, which matters for a search box.
    2. If stage 1 found nothing, retry as ``term1 | term2 | ...`` over the salient
       content words. Postgres' implicit ``AND`` on a 12-word question almost
       always returns zero rows for real prose, and an empty keyword arm silently
       turns "hybrid" back into "vector only" - so we degrade to OR rather than
       to nothing.
    """
    cleaned = (query or "").strip()
    if not cleaned or not _has_searchable_token(cleaned):
        return []

    hits = _fts_query(
        engine, cleaned, k=k, documents=documents, collections=collections, statuses=statuses, mode="websearch"
    )
    if not hits:
        relaxed = _or_tsquery(cleaned)
        if relaxed and relaxed != cleaned:
            hits = _fts_query(
                engine,
                relaxed,
                k=k,
                documents=documents,
                collections=collections,
                statuses=statuses,
                mode="or",
            )
    return hits


def _fts_query(
    engine: Engine,
    expression: str,
    *,
    k: int,
    documents: Sequence[str] | None,
    statuses: Sequence[str],
    collections: Sequence[str] | None = None,
    mode: str = "websearch",
) -> list[RetrievedChunk]:
    """Run one tsvector search. ``mode`` picks the parser function only."""
    extra, params = _doc_filter(documents, collections)
    func = "websearch_to_tsquery" if mode == "websearch" else "to_tsquery"
    # Same :query bind used for ranking and filtering, so Postgres can satisfy the
    # predicate from the GIN index on search_vector in a single pass.
    tsquery = f"{func}('english', :query)"
    sql = text(
        f"""
        WITH candidates AS (
            SELECT {_SELECT_COLUMNS},
                   ts_rank_cd(c.search_vector, {tsquery}) AS keyword_score
              FROM document_chunks c
              JOIN documents d ON d.id = c.document_id
             WHERE c.search_vector @@ {tsquery}
               AND {_WHERE_BASE}{extra}
             ORDER BY keyword_score DESC, c.id
             LIMIT :k
        )
        SELECT *, ROW_NUMBER() OVER (ORDER BY keyword_score DESC) AS rank
          FROM candidates
         ORDER BY keyword_score DESC
        """
    )
    try:
        with engine.connect() as conn:
            rows = (
                conn.execute(sql, {**params, "query": expression, "k": int(k), "statuses": list(statuses)})
                .mappings()
                .all()
            )
    except Exception as exc:  # noqa: BLE001 - to_tsquery can reject a hand-built expression
        logger.debug("keyword search skipped", extra=log_data(mode=mode, error=str(exc)[:160]))
        return []
    return [_row_to_chunk(row, keyword_score=float(row["keyword_score"] or 0.0)) for row in rows]


#: Words that carry no retrieval signal in English (used to build the OR fallback).
_STOPWORDS = frozenset(
    {
        "a",
        "about",
        "am",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "been",
        "being",
        "but",
        "by",
        "can",
        "cannot",
        "could",
        "did",
        "do",
        "does",
        "doing",
        "for",
        "from",
        "had",
        "has",
        "have",
        "he",
        "her",
        "here",
        "him",
        "his",
        "how",
        "i",
        "if",
        "in",
        "into",
        "is",
        "it",
        "its",
        "me",
        "might",
        "may",
        "my",
        "no",
        "not",
        "of",
        "on",
        "or",
        "our",
        "out",
        "said",
        "shall",
        "she",
        "so",
        "than",
        "that",
        "the",
        "their",
        "them",
        "then",
        "there",
        "these",
        "they",
        "this",
        "those",
        "to",
        "too",
        "us",
        "was",
        "we",
        "were",
        "what",
        "when",
        "where",
        "which",
        "who",
        "whom",
        "why",
        "will",
        "with",
        "would",
        "you",
        "your",
    }
)


#: Contractions are stripped of the "'x" tail before the stopword check.
_CONTRACTION_TAIL = re.compile(r"(?:n't|'s|'re|'ve|'ll|'d|'m)$", re.I)


def _or_tsquery(query: str, *, max_terms: int = 6) -> str | None:
    """
    Build a safe ``a | b | c`` expression from a natural-language question.

    Terms are escaped for ``to_tsquery`` (which is strict about operators, unlike
    ``websearch_to_tsquery``), and only content words of 3+ characters survive, so
    "how does pgvector support hybrid search?" becomes ``pgvector | support | hybrid
    | search``.
    """
    terms: list[str] = []
    for raw in re.findall(r"[A-Za-z0-9][A-Za-z0-9'\-]{2,}", query):
        word = raw.lower().strip("'")
        if len(word) < 3 or word in _STOPWORDS or word in terms:
            continue
        # Escape tsquery operators/weight labels; keep alphanumerics and apostrophes.
        safe = re.sub(r"[^a-z0-9'\-]", "", word)
        if safe:
            terms.append(safe)
        if len(terms) >= max_terms:
            break
    if not terms:
        return None
    return " | ".join(terms)


# --------------------------------------------------------------------------- #
# fusion
# --------------------------------------------------------------------------- #


def reciprocal_rank_fusion(
    arms: dict[str, tuple[list[RetrievedChunk], float]],
    *,
    rrf_k: int | None = None,
    top_k: int | None = None,
) -> list[RetrievedChunk]:
    """
    Fuse ``{arm_name: (hits, weight)}`` into one ranked list.

    A chunk found by both arms gets credit from both, which is the whole point:
    agreement across retrieval methods is the strongest cheap relevance signal
    available.
    """
    k = rrf_k if rrf_k is not None else settings.rrf_k
    fused: dict[str, RetrievedChunk] = {}
    scores: dict[str, float] = {}

    for arm, (hits, weight) in arms.items():
        for hit in hits:
            key = str(hit.chunk_id)
            contribution = weight / (k + (hit.rank or 1))
            scores[key] = scores.get(key, 0.0) + contribution
            if key not in fused:
                fused[key] = hit
                fused[key].how = []
            fused[key].how.append(arm)
            # Keep the better of the two views of the same chunk.
            if arm == "vector" and hit.similarity > (fused[key].similarity or 0.0):
                fused[key].similarity = hit.similarity
            if arm == "keyword" and hit.keyword_score > (fused[key].keyword_score or 0.0):
                fused[key].keyword_score = hit.keyword_score

    ordered = sorted(fused.values(), key=lambda chunk: scores[str(chunk.chunk_id)], reverse=True)[
        : (top_k or len(fused))
    ]
    for index, chunk in enumerate(ordered, start=1):
        chunk.fused_score = float(scores[str(chunk.chunk_id)])
        chunk.rank = index
    return ordered


def fuse_hybrid(
    vector_hits: list[RetrievedChunk],
    keyword_hits: list[RetrievedChunk],
    *,
    keyword_weight: float = 1.0,
    vector_weight: float = 1.0,
) -> list[RetrievedChunk]:
    """Convenience wrapper: both arms at equal weight (the documented default)."""
    return reciprocal_rank_fusion(
        {"vector": (vector_hits, vector_weight), "keyword": (keyword_hits, keyword_weight)}
    )


# --------------------------------------------------------------------------- #
# post-processing
# --------------------------------------------------------------------------- #


def diversify(
    hits: list[RetrievedChunk],
    *,
    max_per_document: int | None = None,
    min_similarity: float | None = None,
    near_duplicate_threshold: float = 0.93,
    top_k: int | None = None,
) -> list[RetrievedChunk]:
    """
    Final ordering pass before the context builder.

    1. drop weak hits (cosine floor) - they add prompt tokens and invite
       hallucination;
    2. cap chunks per document, so one 40-chunk page cannot own the whole context;
    3. suppress near-duplicate chunks (boilerplate repeated across pages) using
       cheap word-shingle Jaccard, because a duplicate only wastes budget;
    4. **backfill** if 1-3 left us short of ``top_k``.

    Step 4 matters: with three saved pages and one good question you should still
    get six passages, not two. The per-document cap is a *diversity* device, not a
    quota, so when there simply are not enough distinct documents we relax the cap
    (never the duplicate check) instead of starving the prompt.
    """
    from app.utils.text import jaccard_similarity

    per_doc = max_per_document if max_per_document is not None else settings.max_chunks_per_document
    floor = settings.min_similarity if min_similarity is None else min_similarity
    limit = top_k or settings.top_k_results

    kept: list[RetrievedChunk] = []
    skipped: list[RetrievedChunk] = []
    per_document_counts: dict[str, int] = {}

    for hit in hits:
        # ``is not None`` rather than a truthiness test: a chunk with *zero* cosine
        # similarity (no shared tokens with a hashed embedding, or an unembedded row)
        # is the weakest possible candidate, and ``hit.similarity and ...`` would let
        # exactly those rows slip through the floor.
        if floor > 0 and hit.similarity is not None and hit.similarity < floor and not hit.keyword_score:
            continue
        if per_doc > 0 and per_document_counts.get(hit.document_id, 0) >= per_doc:
            skipped.append(hit)  # held back for the optional backfill pass
            continue
        duplicate_of = next(
            (
                existing
                for existing in kept
                if jaccard_similarity(existing.content, hit.content) >= near_duplicate_threshold
            ),
            None,
        )
        if duplicate_of is not None:
            # Merge the citation: the duplicate's URL is still a valid source for
            # the same text, so record it instead of spending a context slot.
            duplicate_of.how.append(f"deduped:{hit.document_id}")
            continue
        per_document_counts[hit.document_id] = per_document_counts.get(hit.document_id, 0) + 1
        kept.append(hit)
        if len(kept) >= limit:
            break

    if len(kept) < limit and skipped:
        kept.extend(skipped[: limit - len(kept)])
        kept.sort(key=lambda chunk: chunk.fused_score, reverse=True)

    for index, hit in enumerate(kept, start=1):
        hit.citation = index
    return kept


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #


def _row_to_chunk(
    row: Any, *, similarity: float | None = None, keyword_score: float | None = None
) -> RetrievedChunk:
    return RetrievedChunk(
        chunk_id=str(row["chunk_id"]),
        document_id=str(row["document_id"]),
        chunk_index=int(row["chunk_index"]),
        content=row["content"],
        heading_path=row.get("heading_path") if hasattr(row, "get") else row["heading_path"],
        title=row["title"],
        url=row["url"],
        block_type=row["block_type"] or "paragraph",
        token_estimate=int(row["token_estimate"] or 0),
        similarity=float(similarity) if similarity is not None else 0.0,
        keyword_score=float(keyword_score) if keyword_score is not None else 0.0,
        rank=int(row["rank"]) if "rank" in row else 0,
    )


def _has_searchable_token(query: str) -> bool:
    """Avoid a pointless FTS query for '???' or 'a'."""
    return bool(re.search(r"[a-z0-9À-ɏ]{3,}", query, re.I))


def describe_index(engine: Engine | None = None) -> dict[str, Any]:
    """Index + table stats for ``/api/stats`` (tells users if they need a reindex)."""
    engine = engine or get_engine()
    sql = text(
        """
        SELECT i.relname AS name,
               am.amname AS kind,
               pg_size_pretty(pg_relation_size(i.oid)) AS size
          FROM pg_index x
          JOIN pg_class i ON i.oid = x.indexrelid
          JOIN pg_am am ON am.oid = i.relam
          JOIN pg_class t ON t.oid = x.indrelid
         WHERE t.relname = 'document_chunks'
         ORDER BY i.relname
        """
    )
    try:
        with engine.connect() as conn:
            rows = conn.execute(sql).mappings().all()
        return {"indexes": [{"name": r["name"], "kind": r["kind"], "size": r["size"]} for r in rows]}
    except Exception as exc:  # pragma: no cover - diagnostics only  # noqa: BLE001 - deliberate best-effort boundary (see comment above)
        logger.debug("index stats unavailable", extra=log_data(error=str(exc)[:160]))
        return {"indexes": [], "error": str(exc)[:160]}
