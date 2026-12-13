#!/usr/bin/env bash
# Seed the knowledge base with a handful of real pages so the dashboard has
# something to show. Idempotent-ish: duplicates are detected by content hash and
# reported as `duplicate_of` rather than re-embedded.
set -uo pipefail
BASE="${BASE:-http://localhost:8003}"

ingest_url() {
  echo "-> $1"
  curl -s -m 240 -X POST "$BASE/api/ingest/url" \
    -H 'content-type: application/json' \
    -d "{\"url\":\"$1\",\"tags\":[$2]}" | python3 -c "import json,sys; d=json.load(sys.stdin); print({k:d.get(k) for k in ('document_id','job_id','status','chunk_count','created','duplicate_of')})"
}

ingest_url "https://en.wikipedia.org/wiki/Retrieval-augmented_generation" '"research,rag"'
ingest_url "https://en.wikipedia.org/wiki/Vector_database" '"research,vectors"'
ingest_url "https://docs.sqlalchemy.org/en/20/orm/queryguide/select.html" '"reference,python,sqlalchemy"'
ingest_url "https://fastapi.tiangolo.com/tutorial/cors/" '"reference,python,fastapi"'
ingest_url "https://pgvector.org/docs/latest/" '"reference,postgres"'

echo "-> paste-text note"
curl -s -m 240 -X POST "$BASE/api/ingest/text" -H 'content-type: application/json' -d '{
  "title": "Project note - RAG evaluation checklist",
  "url": "notes://rag-evaluation",
  "tags": ["notes", "evaluation"],
  "text": "Retrieval quality is measured before generation quality. Start with a fixed set of 25 questions whose answers are known to exist in the corpus, then record recall@k and mean reciprocal rank for the vector arm, the keyword arm and the fused retrieval. Compare chunk sizes at 200, 400 and 800 words; larger chunks raise recall but dilute precision because the citation snippet covers more unrelated text. Treat the min_similarity floor as a hallucination guard: with hybrid search enabled the floor should be low (0.15-0.25) because a keyword-only match is a legitimate answer, while vector-only retrieval wants 0.3 or higher. Answer faithfulness is judged by checking that every citation marker points at a chunk that contains the claim. Latency budget: embedding plus retrieval plus first token should stay under 2.5 seconds for a single-turn question, and streaming hides the rest."
}' | python3 -c "import json,sys; d=json.load(sys.stdin); print({k:d.get(k) for k in ('document_id','job_id','status','chunk_count','created')})"

echo "== summary =="
curl -s "$BASE/api/documents/stats/summary" | python3 -m json.tool
